// The pre-flight receipt as an event (Realm 20, E19): a successful issuance is reported to the events fabric, a failed one is not,
// and a spool that cannot take the event never fails the issuance.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPreflightCommand, type PreflightDeps } from "../../src/cli/preflight.js";
import { isBindingReceipt } from "../../src/core/binding-receipt.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import { eventsDirOf, readSpool } from "../../src/events/spool.js";
import { TEST_AUTHORITY_SOURCE } from "../support/receipt-keys.js";

type EmitInput = Parameters<EventEmitter["emit"]>[0];

const WORKSPACE = "/srv/project";
const SESSION = "pc12306457de6";
const T0 = new Date("2026-12-18T00:00:00.000Z");

function deps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    socketPath: "/tmp/realm-test.sock",
    send: () => Promise.reject(new Error("the control socket must not be dialed behind injected seams")),
    timeoutMs: undefined,
    env: {},
    now: () => T0,
    statusOf: () => Promise.resolve({ state: "active", sessionId: SESSION }),
    brokerLive: () => Promise.resolve(true),
    authority: TEST_AUTHORITY_SOURCE,
    realpathOf: (path) => path,
    audit: () => undefined,
    ...overrides,
  };
}

function recorder(): { readonly emitter: EventEmitter; readonly emitted: EmitInput[] } {
  const emitted: EmitInput[] = [];
  const emitter: EventEmitter = {
    emit: (input) => {
      emitted.push(input);
    },
    emitDraft: () => undefined,
    attachBus: () => () => undefined,
  };
  return { emitter, emitted };
}

void test("a pass reports one realm.binding.receipt.issued with the receipt's digests and window, and no workspace path", async () => {
  const { emitter, emitted } = recorder();
  const result = await runPreflightCommand(["--workspace", WORKSPACE], deps({ events: emitter }));
  assert.equal(result.exitCode, 0, result.stderr);
  const receipt: unknown = JSON.parse(result.stdout);
  assert.ok(isBindingReceipt(receipt));
  assert.equal(emitted.length, 1);
  const event = emitted[0];
  assert.ok(event !== undefined);
  assert.equal(event.name, "realm.binding.receipt.issued");
  assert.equal(event.sessionId, SESSION);
  assert.deepEqual(event.payload, {
    digest: receipt.digest,
    checksDigest: receipt.checksDigest,
    host: "muse-ssh",
    issuedAt: receipt.issuedAt,
    expiresAt: receipt.expiresAt,
    ttlSeconds: receipt.ttlSeconds,
  });
  assert.equal(JSON.stringify(event).includes(WORKSPACE), false, "the workspace path is not part of the event");
});

void test("a failed evaluation issues no receipt and reports no event", async () => {
  const { emitter, emitted } = recorder();
  const result = await runPreflightCommand(["--workspace", WORKSPACE], deps({ events: emitter, brokerLive: () => Promise.resolve(false) }));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(emitted, []);
});

void test("with a state directory the issuance lands in the events spool of that directory", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-preflight-events-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const result = await runPreflightCommand(["--workspace", WORKSPACE], deps({ stateDir }));
  assert.equal(result.exitCode, 0, result.stderr);
  const reading = readSpool(eventsDirOf(stateDir));
  assert.equal(reading.events.length, 1);
  const envelope = reading.events[0];
  assert.ok(envelope !== undefined);
  assert.equal(envelope.name, "realm.binding.receipt.issued");
  assert.equal(envelope.sessionId, SESSION);
  assert.equal(envelope.seq, 1);
});

void test("a spool that cannot take the event never fails the issuance", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-preflight-events-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  // A regular file where the events directory belongs: every delivery fails.
  writeFileSync(eventsDirOf(stateDir), "not a directory");
  const result = await runPreflightCommand(["--workspace", WORKSPACE], deps({ stateDir }));
  assert.equal(result.exitCode, 0, result.stderr);
  const receipt: unknown = JSON.parse(result.stdout);
  assert.ok(isBindingReceipt(receipt));
});
