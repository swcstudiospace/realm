// The directory-grant control methods (Realm for AI Surfaces): list and status ride the
// read method; add and revoke ride the admin method, which has no capability mapping and
// refuses a frame carrying a token before anything else is read. Frames are checked to
// their exact key sets.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirectoryGrant } from "../../src/contract/validate.js";
import type { ControlSelection } from "../../src/daemon/channel.js";
import { directoryGrantsSessionOf, runDirectoryGrants, runDirectoryGrantsAdmin } from "../../src/daemon/directory-grants-control.js";
import type { DirectoryGrants, GrantLifetimeInput } from "../../src/daemon/directory-grants.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";

function callAt(f: { readonly calls: AddCall[] }, index: number): AddCall {
  const entry = f.calls[index];
  assert.ok(entry !== undefined);
  return entry;
}

interface AddCall {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly input: { readonly path: unknown; readonly scope?: unknown; readonly lifetime?: GrantLifetimeInput; readonly reason: unknown };
}

const OWNER_KEY = "owner-key";

function fixture(t: TestContext): {
  readonly selection: ControlSelection;
  readonly workspace: string;
  readonly other: string;
  readonly calls: AddCall[];
  readonly service: Pick<DirectoryGrants, "add" | "revoke" | "list" | "status" | "isOwnerKey">;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-grants-control-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "ws");
  const other = join(base, "other");
  mkdirSync(workspace);
  mkdirSync(other);
  const calls: AddCall[] = [];
  const record: DirectoryGrant = {
    id: "dg-0123456789ab",
    sessionId: sessionIdOfWorkspace(workspace),
    path: other,
    dev: 1,
    ino: 2,
    scope: "read-only",
    lifetime: { kind: "session" },
    grantorUid: 1000,
    reason: "r",
    createdAt: 1,
    state: "active",
  };
  return {
    selection: { workspaceRoot: workspace, sessionId: sessionIdOfWorkspace(workspace) },
    workspace,
    other,
    calls,
    service: {
      isOwnerKey: (presented) => presented === OWNER_KEY,
      add: (sessionId, workspaceRoot, input) => {
        calls.push({ sessionId, workspaceRoot, input });
        return record;
      },
      revoke: () => ({ ...record, state: "revoked", revokedAt: 2, revokedByUid: 1000 }),
      list: () => [record],
      status: () => ({ maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 86_400, active: 1, finished: 0 }),
    },
  };
}

void test("the selection must name the session its workspace derives, exactly as every selection does", (t) => {
  const f = fixture(t);
  assert.equal(directoryGrantsSessionOf(f.selection).sessionId, f.selection.sessionId);
  assert.throws(
    () => directoryGrantsSessionOf({ workspaceRoot: f.workspace, sessionId: "pffffffffffff" }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "SCHEMA_INVALID",
  );
});

void test("list and status answer over the read method with exact key sets", (t) => {
  const f = fixture(t);
  const target = directoryGrantsSessionOf(f.selection);
  const listed = runDirectoryGrants(1, f.service, target.sessionId, { selection: f.selection, op: "list" });
  assert.equal(listed.error, undefined);
  assert.equal((listed.result as { records: unknown[] }).records.length, 1);
  const status = runDirectoryGrants(2, f.service, target.sessionId, { selection: f.selection, op: "status" });
  assert.equal((status.result as { active: number }).active, 1);
  const widened = runDirectoryGrants(3, f.service, target.sessionId, { selection: f.selection, op: "list", path: f.other });
  assert.equal(widened.error?.code, "SCHEMA_INVALID", "an extra member refuses the frame");
  const addOverRead = runDirectoryGrants(4, f.service, target.sessionId, { selection: f.selection, op: "add", path: f.other, reason: "r" });
  assert.equal(addOverRead.error?.code, "SCHEMA_INVALID", "the read method never grants");
});

void test("add over the admin method passes the canonical workspace and the parsed lifetime to the service", (t) => {
  const f = fixture(t);
  const target = directoryGrantsSessionOf(f.selection);
  const reply = runDirectoryGrantsAdmin(1, f.service, target, {
    selection: f.selection,
    op: "add",
    ownerKey: OWNER_KEY,
    path: f.other,
    reason: "cross-repo",
    scope: "read-write",
    ttlSeconds: 600,
  });
  assert.equal(reply.error, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(callAt(f, 0).workspaceRoot, f.workspace);
  assert.deepEqual(callAt(f, 0).input, { path: f.other, reason: "cross-repo", scope: "read-write", lifetime: { kind: "ttl", ttlSeconds: 600 } });
  const standing = runDirectoryGrantsAdmin(2, f.service, target, { selection: f.selection, op: "add", ownerKey: OWNER_KEY, path: f.other, reason: "r", standing: true });
  assert.equal(standing.error, undefined);
  assert.deepEqual(callAt(f, 1).input.lifetime, { kind: "standing" });
  const both = runDirectoryGrantsAdmin(3, f.service, target, { selection: f.selection, op: "add", ownerKey: OWNER_KEY, path: f.other, reason: "r", standing: true, ttlSeconds: 5 });
  assert.equal(both.error?.code, "SCHEMA_INVALID", "standing and a TTL are two lifetimes, never one grant");
});

void test("a token-carrying admin frame is refused POLICY_DENIED before anything else is read", (t) => {
  const f = fixture(t);
  const target = directoryGrantsSessionOf(f.selection);
  const reply = runDirectoryGrantsAdmin(1, f.service, target, {
    selection: f.selection,
    op: "add",
    path: f.other,
    reason: "r",
    token: "rcap1.payload.mac",
  });
  assert.equal(reply.error?.code, "POLICY_DENIED");
  assert.equal(f.calls.length, 0, "the service is never reached");
  const garbage = runDirectoryGrantsAdmin(2, f.service, target, { token: "x" });
  assert.equal(garbage.error?.code, "POLICY_DENIED", "even a malformed frame is refused for its token first");
});

void test("revoke over the admin method requires the exact frame and a grant id", (t) => {
  const f = fixture(t);
  const target = directoryGrantsSessionOf(f.selection);
  const reply = runDirectoryGrantsAdmin(1, f.service, target, { selection: f.selection, op: "revoke", ownerKey: OWNER_KEY, grantId: "dg-0123456789ab" });
  assert.equal(reply.error, undefined);
  assert.equal((reply.result as DirectoryGrant).state, "revoked");
  const badId = runDirectoryGrantsAdmin(2, f.service, target, { selection: f.selection, op: "revoke", ownerKey: OWNER_KEY, grantId: "bg-0123456789ab" });
  assert.equal(badId.error?.code, "SCHEMA_INVALID");
});

void test("an admin frame without the owner key is refused POLICY_DENIED and reaches no service call", (t) => {
  const f = fixture(t);
  const target = directoryGrantsSessionOf(f.selection);
  for (const extra of [{}, { ownerKey: "guess" }]) {
    const reply = runDirectoryGrantsAdmin(1, f.service, target, { selection: f.selection, op: "add", path: f.other, reason: "r", ...extra });
    assert.equal(reply.error?.code, "POLICY_DENIED");
  }
  assert.equal(f.calls.length, 0);
});
