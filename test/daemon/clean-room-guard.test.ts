// The admission of verify-clean calls (Realm 20, E14; FF-K-3): the call is gated as an exec under capability tokens and limited
// per caller. The capability gate is a fake that records what it is asked; the real gate's own verdicts are tested elsewhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CapabilityGate, CapabilityVerdict } from "../../src/capability/gate.js";
import { RealmError } from "../../src/core/errors.js";
import { createCleanRoomGuard } from "../../src/daemon/clean-room-guard.js";

interface Checked {
  readonly tool: unknown;
  readonly token: unknown;
  readonly sessionId: string;
}

function gateOf(verdicts: (input: Checked) => CapabilityVerdict): { readonly gate: CapabilityGate; readonly checked: Checked[] } {
  const checked: Checked[] = [];
  const gate: CapabilityGate = {
    attach: () => {
      throw new RealmError("POLICY_DENIED");
    },
    check: (input) => {
      checked.push(input);
      return verdicts(input);
    },
    close: () => undefined,
  };
  return { gate, checked };
}

const ALLOWED: CapabilityVerdict = { ok: true, principal: { host: "claude", kid: "k1" } };

function denied(error: unknown): boolean {
  return error instanceof RealmError && error.code === "POLICY_DENIED";
}

function never(): Promise<string> {
  return new Promise<string>(() => undefined);
}

void test("FF-K-3: under capability tokens the call is checked as the exec tool with the frame's argv and token, and a refusal never starts the room", async () => {
  const { gate, checked } = gateOf(({ token }) => (token === "good" ? ALLOWED : { ok: false, tool: "exec" }));
  const guard = createCleanRoomGuard(gate);
  let started = 0;
  const work = (): Promise<string> => {
    started += 1;
    return Promise.resolve("receipt");
  };
  assert.equal(await guard.run("psession1", { argv: ["npm", "test"], token: "good" }, work), "receipt");
  assert.deepEqual(checked[0], { tool: { exec: { argv: ["npm", "test"] } }, token: "good", sessionId: "psession1" });
  await assert.rejects(guard.run("psession1", { argv: ["npm", "test"], token: "bad" }, work), denied);
  await assert.rejects(guard.run("psession1", { argv: ["npm", "test"] }, work), denied);
  assert.equal(started, 1, "a call without a valid token never reaches the room");
});

void test("FF-K-3: a caller is limited to its in-flight rooms, the slot is released when a room settles, and other callers are unaffected", async () => {
  const { gate } = gateOf(({ token }) => ({ ok: true, principal: { host: token === "other" ? "cursor" : "claude", kid: "k1" } }));
  const guard = createCleanRoomGuard(gate, 2);
  const settle: Array<(value: string) => void> = [];
  const held = (): Promise<string> =>
    new Promise<string>((resolve) => {
      settle.push(resolve);
    });
  const first = guard.run("p1", { argv: ["a"], token: "mine" }, held);
  const second = guard.run("p1", { argv: ["a"], token: "mine" }, held);
  await assert.rejects(guard.run("p1", { argv: ["a"], token: "mine" }, never), denied);
  assert.equal(await guard.run("p1", { argv: ["a"], token: "other" }, () => Promise.resolve("other caller")), "other caller");
  settle[0]?.("one");
  assert.equal(await first, "one");
  assert.equal(await guard.run("p1", { argv: ["a"], token: "mine" }, () => Promise.resolve("again")), "again", "a settled room frees its slot");
  settle[1]?.("two");
  assert.equal(await second, "two");
});

void test("FF-K-3: a room that fails frees its slot, and with tokens off the bound session is the caller", async () => {
  const guard = createCleanRoomGuard(undefined, 1);
  await assert.rejects(guard.run("p1", {}, () => Promise.reject(new RealmError("CLEANUP_FAILED"))), (error: unknown) => error instanceof RealmError && error.code === "CLEANUP_FAILED");
  let release: (value: string) => void = () => undefined;
  const running = guard.run("p1", {}, () => new Promise<string>((resolve) => { release = resolve; }));
  await assert.rejects(guard.run("p1", {}, never), denied);
  assert.equal(await guard.run("p2", {}, () => Promise.resolve("other session")), "other session");
  release("done");
  assert.equal(await running, "done");
});
