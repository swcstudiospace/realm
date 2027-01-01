import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { runGatewayCli } from "../../src/cli/gateway.js";
import { TEST_AUTHORITY_SOURCE } from "../support/receipt-keys.js";

const WS_A = "/srv/projects/alpha";
const TOKEN_A = "realm-gateway-token-alpha-9f2a";
const CONFIG_PATH = "/etc/realm/gateway.json";

function configText(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    host: "127.0.0.1",
    port: 0,
    path: "/mcp",
    stateDir: "/srv/realm/state",
    bots: [{ botId: "bot-a", token: TOKEN_A, workspaces: [WS_A] }],
    workspaces: { [WS_A]: "/run/realm/alpha.sock" },
    ...extra,
  });
}

const authority = {
  signer: () => TEST_AUTHORITY_SOURCE.signer(),
  instanceOf: (sessionId: string) => TEST_AUTHORITY_SOURCE.instanceOf(sessionId),
};

void test("FAB-15: gateway serve rejects a malformed command line with usage and reads no file", async () => {
  let readCalls = 0;
  const deps = {
    readFile: (_path: string): string => {
      readCalls += 1;
      return configText();
    },
  };
  for (const argv of [
    [],
    ["serve"],
    ["serve", "--config"],
    ["serve", "--config", "relative/path.json"],
    ["serve", "--config", "/etc/realm/../gateway.json"],
    ["serve", "--config", CONFIG_PATH, "--config", CONFIG_PATH],
    ["serve", "--config", CONFIG_PATH, "--bogus", "x"],
    ["teleport", "--config", CONFIG_PATH],
  ]) {
    const result = await runGatewayCli(argv, deps);
    assert.equal(result.exitCode, 2, argv.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm gateway serve --config <absolute path>\n$/);
  }
  assert.equal(readCalls, 0);
});

void test("FAB-15/17: gateway serve refuses an unreadable, malformed, unknown-key or state-less config without echoing content", async () => {
  const unreadable = await runGatewayCli(["serve", "--config", CONFIG_PATH], {
    readFile: () => {
      throw new Error(`secret config content ${TOKEN_A}`);
    },
  });
  assert.equal(unreadable.exitCode, 1);
  assert.equal(unreadable.stdout, "SCHEMA_INVALID\n");
  assert.equal(unreadable.stderr.includes(TOKEN_A), false);
  assert.equal(unreadable.stderr.includes("secret config content"), false);

  const malformed = await runGatewayCli(["serve", "--config", CONFIG_PATH], {
    readFile: () => `{not json ${TOKEN_A}`,
  });
  assert.equal(malformed.exitCode, 1);
  assert.equal(malformed.stdout, "SCHEMA_INVALID\n");
  assert.equal(malformed.stderr.includes(TOKEN_A), false);

  const unknownKey = await runGatewayCli(["serve", "--config", CONFIG_PATH], {
    readFile: () => configText({ unexpected: true }),
  });
  assert.equal(unknownKey.exitCode, 1);
  assert.equal(unknownKey.stdout, "SCHEMA_INVALID\n");

  const noStateDir = await runGatewayCli(["serve", "--config", CONFIG_PATH], {
    readFile: () => {
      const parsed = JSON.parse(configText()) as Record<string, unknown>;
      delete parsed["stateDir"];
      return JSON.stringify(parsed);
    },
  });
  assert.equal(noStateDir.exitCode, 1);
  assert.equal(noStateDir.stdout, "SCHEMA_INVALID\n");
});

void test("FAB-15: gateway serve starts the configured listener and stops cleanly on a signal", async () => {
  const audits: AuditEntryInput[] = [];
  let captured: { readonly host: string; readonly port: number; readonly path: string } | undefined;
  const result = await runGatewayCli(["gateway", "serve", "--config", CONFIG_PATH], {
    readFile: (path: string) => {
      assert.equal(path, CONFIG_PATH);
      return configText();
    },
    authority,
    audit: (entry: AuditEntryInput) => {
      audits.push(entry);
    },
    onListening: (listening: { readonly host: string; readonly port: number; readonly path: string }) => {
      captured = listening;
    },
    signals: {
      once: (_signal: "SIGTERM" | "SIGINT" | "SIGHUP", handler: () => void) => {
        setImmediate(handler);
        return () => undefined;
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.ok(captured !== undefined);
  assert.equal(captured.host, "127.0.0.1");
  assert.equal(captured.path, "/mcp");
  assert.ok(captured.port > 0);
  const stopped: unknown = JSON.parse(result.stdout);
  assert.equal(typeof stopped, "object");
  assert.notEqual(stopped, null);
  assert.equal((stopped as Record<string, unknown>)["stopped"], true);
  assert.equal((stopped as Record<string, unknown>)["port"], captured.port);
  assert.equal(audits.length, 0, "serving alone issues no credential and records no refusal");
});
