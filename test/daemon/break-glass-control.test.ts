// The break-glass control methods (Realm 20, E20): the frames the handlers accept, and the owner-only approval: a frame that
// carries a capability token is refused before anything else is read, and no capability maps to the method.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileFor, requiredCapability } from "../../src/capability/admit.js";
import { TOKEN_CAPABILITIES } from "../../src/capability/token.js";
import { validate, type Policy } from "../../src/contract/validate.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { BreakGlass } from "../../src/daemon/break-glass.js";
import { breakGlassSessionOf, runBreakGlass, runBreakGlassApprove } from "../../src/daemon/break-glass-control.js";
import { CONTROL_METHODS, CONTROL_TIMEOUT_MS, parseControlSelection } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { HOST_IDS } from "../../src/host/types.js";

const SELECTION = { workspaceRoot: "/srv/project", sessionId: "p0123456789ab" };
const SESSION = SELECTION.sessionId;
const ID = "bg-0123456789ab";

interface Call {
  readonly method: string;
  readonly args: readonly unknown[];
}

function fake(): { readonly calls: Call[]; readonly service: Pick<BreakGlass, "request" | "revoke" | "list" | "status" | "approve"> } {
  const calls: Call[] = [];
  const record = { id: ID };
  const service = {
    request: (...args: readonly unknown[]) => {
      calls.push({ method: "request", args });
      return record;
    },
    approve: (...args: readonly unknown[]) => {
      calls.push({ method: "approve", args });
      return record;
    },
    revoke: (...args: readonly unknown[]) => {
      calls.push({ method: "revoke", args });
      return record;
    },
    list: (...args: readonly unknown[]) => {
      calls.push({ method: "list", args });
      return [];
    },
    status: (...args: readonly unknown[]) => {
      calls.push({ method: "status", args });
      return { enabled: true };
    },
  };
  return { calls, service: service as unknown as Pick<BreakGlass, "request" | "revoke" | "list" | "status" | "approve"> };
}

void test("E20: break-glass and break-glass-approve are control methods with their own bounds, and the channel passes the selection through", () => {
  assert.ok(CONTROL_METHODS.includes("break-glass"));
  assert.ok(CONTROL_METHODS.includes("break-glass-approve"));
  assert.equal(CONTROL_TIMEOUT_MS["break-glass"], 5_000);
  assert.equal(CONTROL_TIMEOUT_MS["break-glass-approve"], 5_000);
  assert.deepEqual(parseControlSelection("break-glass", { selection: SELECTION, op: "list" }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("break-glass-approve", { selection: SELECTION, requestId: ID }), { selection: SELECTION });
  assert.throws(() => parseControlSelection("break-glass", { op: "list" }), (error: unknown) => error instanceof Error && "code" in error && error.code === "SCHEMA_INVALID");
});

void test("E20: the handler reads each operation's own members, and the service answers under the request id", () => {
  const { calls, service } = fake();
  const requested = runBreakGlass(1, service, SESSION, { selection: SELECTION, op: "request", grant: "registry.npmjs.org:443", reason: "lockfile", ttlSeconds: 300 });
  assert.deepEqual(requested, { id: 1, result: { id: ID } });
  assert.deepEqual(runBreakGlass(2, service, SESSION, { selection: SELECTION, op: "list" }), { id: 2, result: { records: [] } });
  assert.deepEqual(runBreakGlass(3, service, SESSION, { selection: SELECTION, op: "status" }), { id: 3, result: { enabled: true } });
  assert.deepEqual(runBreakGlass(4, service, SESSION, { selection: SELECTION, op: "revoke", requestId: ID }), { id: 4, result: { id: ID } });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["request", "list", "status", "revoke"],
  );
  assert.deepEqual(calls[0]?.args, [SESSION, { grant: "registry.npmjs.org:443", reason: "lockfile", ttlSeconds: 300 }]);
  assert.deepEqual(calls[3]?.args, [SESSION, ID]);
});

void test("E20: a frame with a missing, extra or unknown member is SCHEMA_INVALID and reaches no service", () => {
  const { calls, service } = fake();
  const frames: readonly unknown[] = [
    undefined,
    "request",
    { selection: SELECTION },
    { selection: SELECTION, op: "grant" },
    { selection: SELECTION, op: "request", grant: "registry.npmjs.org:443", reason: "r" },
    { selection: SELECTION, op: "request", grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 60, extra: 1 },
    { selection: SELECTION, op: "request", grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 60, token: "t" },
    { selection: SELECTION, op: "list", token: "t" },
    { selection: SELECTION, op: "status", extra: 1 },
    { selection: SELECTION, op: "revoke" },
    { selection: SELECTION, op: "revoke", requestId: "../etc" },
  ];
  for (const frame of frames) {
    assert.deepEqual(runBreakGlass(9, service, SESSION, frame), { id: 9, error: { code: "SCHEMA_INVALID" } }, JSON.stringify(frame));
  }
  assert.deepEqual(calls, []);
});

void test("E20: a service refusal becomes the reply's catalogue code", () => {
  const refusing = {
    request: () => {
      throw makeRealmError("POLICY_DENIED");
    },
  } as unknown as Pick<BreakGlass, "request" | "revoke" | "list" | "status">;
  assert.deepEqual(
    runBreakGlass(5, refusing, SESSION, { selection: SELECTION, op: "request", grant: "github.com:22", reason: "r", ttlSeconds: 60 }),
    { id: 5, error: { code: "POLICY_DENIED" } },
  );
});

void test("E20: approve takes the request id and an optional lifetime", () => {
  const { calls, service } = fake();
  assert.deepEqual(runBreakGlassApprove(1, service, SESSION, { selection: SELECTION, requestId: ID }), { id: 1, result: { id: ID } });
  assert.deepEqual(runBreakGlassApprove(2, service, SESSION, { selection: SELECTION, requestId: ID, ttlSeconds: 120 }), { id: 2, result: { id: ID } });
  assert.deepEqual(calls.map((call) => call.args), [[SESSION, ID, undefined], [SESSION, ID, 120]]);
  for (const frame of [
    undefined,
    { selection: SELECTION },
    { selection: SELECTION, requestId: "nope" },
    { selection: SELECTION, requestId: ID, ttlSeconds: 0 },
    { selection: SELECTION, requestId: ID, ttlSeconds: "60" },
    { selection: SELECTION, requestId: ID, extra: true },
  ]) {
    assert.deepEqual(runBreakGlassApprove(3, service, SESSION, frame), { id: 3, error: { code: "SCHEMA_INVALID" } }, JSON.stringify(frame));
  }
  assert.equal(calls.length, 2, "a malformed frame reaches no service");
});

void test("E20: an approve frame that carries a capability token is refused with POLICY_DENIED before anything else is read", () => {
  const { calls, service } = fake();
  for (const frame of [
    { selection: SELECTION, requestId: ID, token: "rcap1.payload.mac" },
    { selection: SELECTION, requestId: ID, ttlSeconds: 60, token: "rcap1.payload.mac" },
    { selection: SELECTION, token: "" },
    { token: undefined },
    { selection: SELECTION, requestId: "not-an-id", token: "t", extra: 1 },
  ]) {
    assert.deepEqual(runBreakGlassApprove(7, service, SESSION, frame), { id: 7, error: { code: "POLICY_DENIED" } }, JSON.stringify(frame));
  }
  assert.deepEqual(calls, [], "no token lets an approval through");
});

void test("E20: no capability maps to the approve method, so no host profile and no tool can reach it", () => {
  for (const name of ["break-glass-approve", "break-glass", "break_glass_approve", "approve", "breakGlass"]) {
    assert.equal(requiredCapability({ [name]: { requestId: ID } }), "unmapped", name);
    assert.equal(validate("tools", { [name]: { requestId: ID } }).ok, false, `${name} is not a dispatcher tool`);
  }
  // The nine token capabilities are the whole of what a host token can carry; none is about approval or break-glass.
  assert.ok(TOKEN_CAPABILITIES.every((capability) => !/approve|break/i.test(capability)));
  const literal = validate("policy", {});
  assert.ok(literal.ok);
  const policy: Policy = literal.value;
  for (const host of HOST_IDS) {
    assert.ok(profileFor(policy, host).every((capability) => TOKEN_CAPABILITIES.includes(capability)));
  }
});

void test("E20: a break-glass request names its session by an existing workspace with the id that path derives, with no policy root needed", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-session-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const selection = selectionOf(dir);
  assert.equal(breakGlassSessionOf(selection), selection.sessionId);
  assert.throws(() => breakGlassSessionOf({ ...selection, sessionId: "pffffffffffff" }), (error: unknown) => error instanceof Error && "code" in error && error.code === "SCHEMA_INVALID");
  assert.throws(
    () => breakGlassSessionOf({ workspaceRoot: join(dir, "missing"), sessionId: selection.sessionId }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "POLICY_DENIED",
  );
});
