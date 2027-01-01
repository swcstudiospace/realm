// realm gateway (Phase 124, FAB-15..17): `realm gateway serve --config <file>` starts the public MCP
// gateway listener from a validated configuration file. The command reads no environment; the file path,
// clock and every seam (authority, audit, daemon clients, signals) arrive as arguments. Startup errors are
// catalogue refusals that carry no token, receipt or config value; the config content is never printed.
// The listener blocks until SIGINT, SIGTERM or SIGHUP, then closes cleanly.

import { readFileSync } from "node:fs";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { makeRealmError } from "../core/errors.js";
import { connectDaemon, selectionOf } from "../daemon/client.js";
import { loadGatewayConfig, type GatewayConfig } from "../gateway/config.js";
import type { GatewayReceiptAuthority } from "../gateway/receipts.js";
import { createGatewayServer, type GatewayClientFactory, type GatewayDaemonClient, type GatewayListening, type GatewayServer } from "../gateway/server.js";
import { flagsOf } from "./flags.js";
import { refusalResult } from "./outcome.js";
import { receiptAuthorityOver } from "./receipt-authority.js";
import type { CliResult } from "./main.js";

const GATEWAY_USAGE = "Usage: realm gateway serve --config <absolute path>";

export interface GatewayCliSignals {
  readonly once: (signal: "SIGTERM" | "SIGINT" | "SIGHUP", handler: () => void) => () => void;
}

// The seams the command reads. CliDeps satisfies the optional members, so main.ts passes its own deps through.
export interface GatewayCliDeps {
  readonly now?: () => Date;
  readonly nowMs?: () => number;
  // Reads the gateway config file (default readFileSync). Test seam.
  readonly readFile?: (path: string) => string;
  // The signer/instance/register seam (default receiptAuthorityOver over the config's stateDir).
  readonly authority?: GatewayReceiptAuthority;
  // The audit writer (default appendAudit into the config's stateDir). Test seam.
  readonly audit?: (entry: AuditEntryInput) => void;
  // Daemon client factory per workspace (default connectDaemon over the configured socket). Test seam.
  readonly createClient?: GatewayClientFactory;
  // Signal seam (default the process). A test can fire a handler to end serve deterministically.
  readonly signals?: GatewayCliSignals;
  // Called once the listener is bound, with its host, actual port and path. Test seam.
  readonly onListening?: (listening: GatewayListening) => void;
}

function parseConfigPath(argv: readonly string[]): string | undefined {
  // Accept either the full command line or the words after `gateway`, so both runGatewayCli(argv) and a
  // main.ts dispatch that hands over parsed.words work.
  const words = argv[0] === "gateway" ? argv.slice(1) : argv;
  if (words[0] !== "serve") {
    return undefined;
  }
  const flags = flagsOf(words.slice(1), ["--config"]);
  if (flags === undefined) {
    return undefined;
  }
  const configPath = flags.get("--config");
  if (configPath === undefined || !configPath.startsWith("/") || configPath.length <= 1 || configPath.split("/").includes("..")) {
    return undefined;
  }
  return configPath;
}

// The production daemon client factory: the existing daemon client seam per workspace selection. No host
// attach is made here; a capability-enforcing daemon requires the gateway to attach as a labelled host, which
// the orchestration wiring supplies (or replaces through the injected factory).
function defaultCreateClient(workspace: string, socketPath: string): GatewayDaemonClient {
  const client = connectDaemon(socketPath, selectionOf(workspace));
  return {
    status: () => client.status(),
    call: (tool, context) => client.call(tool, context),
    close: () => {
      client.close();
    },
  };
}

function defaultSignals(): GatewayCliSignals {
  return {
    once: (signal, handler) => {
      process.once(signal, handler);
      return () => {
        process.removeListener(signal, handler);
      };
    },
  };
}

// Blocks until one of the termination signals arrives, then releases every listener it armed.
function waitForShutdown(signals: GatewayCliSignals): Promise<void> {
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  return new Promise<void>((resolve) => {
    const releases: Array<() => void> = [];
    let done = false;
    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      for (const release of releases) {
        release();
      }
      resolve();
    };
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      releases.push(signals.once(signal, finish));
    }
  });
}

export async function runGatewayCli(argv: readonly string[], deps: GatewayCliDeps): Promise<CliResult> {
  const configPath = parseConfigPath(argv);
  if (configPath === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${GATEWAY_USAGE}\n` };
  }
  let content: string;
  try {
    content = (deps.readFile ?? ((path) => readFileSync(path, "utf8")))(configPath);
  } catch {
    return refusalResult("gateway", makeRealmError("SCHEMA_INVALID"));
  }
  let config: GatewayConfig;
  try {
    config = loadGatewayConfig(content);
  } catch (error: unknown) {
    return refusalResult("gateway", error);
  }
  const stateDir = config.stateDir;
  if (stateDir === undefined) {
    return refusalResult("gateway", makeRealmError("SCHEMA_INVALID"));
  }
  const now = deps.now ?? ((): Date => new Date());
  const nowMs = deps.nowMs ?? ((): number => Date.now());
  const authority = deps.authority ?? receiptAuthorityOver(stateDir, now);
  const audit = deps.audit ?? ((entry: AuditEntryInput): void => {
    appendAudit(stateDir, entry);
  });
  const createClient = deps.createClient ?? defaultCreateClient;
  let server: GatewayServer;
  try {
    server = await createGatewayServer({ config, authority, audit, createClient, now, nowMs });
  } catch (error: unknown) {
    return refusalResult("gateway", error);
  }
  deps.onListening?.(server.listening);
  await waitForShutdown(deps.signals ?? defaultSignals());
  await server.close();
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ stopped: true, host: server.listening.host, port: server.listening.port })}\n`,
    stderr: "",
  };
}
