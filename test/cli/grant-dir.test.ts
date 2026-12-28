// realm grant-dir (Realm for AI Surfaces): the words it accepts, the control frames it
// sends (add and revoke ride the admin method; list and status the read method), the
// interactive-terminal rule on the widening acts, and how a refusal is reported.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGrantDirCommand } from "../../src/cli/grant-dir.js";
import { ensureGrantOwnerKey, readGrantOwnerKey } from "../../src/session/directory-grant-store.js";
import type { ControlReply, ControlRequest } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";

const ID = "dg-0123456789ab";

interface Sent {
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

function sentAt(s: Scratch, index: number): Sent {
  const entry = s.sent[index];
  assert.ok(entry !== undefined);
  return entry;
}

interface Scratch {
  readonly dir: string;
  readonly other: string;
  readonly deps: Parameters<typeof runGrantDirCommand>[1];
  readonly sent: Sent[];
}

function scratch(t: TestContext, reply?: (request: ControlRequest) => Promise<ControlReply>): Scratch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-grant-dir-")));
  const other = realpathSync(mkdtempSync(join(tmpdir(), "realm-grant-dir-other-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  });
  ensureGrantOwnerKey(dir);
  const sent: Sent[] = [];
  return {
    dir,
    other,
    sent,
    deps: {
      socketPath: join(dir, "control.sock"),
      stateDir: dir,
      send: (_socketPath, request, timeoutMs) => {
        sent.push({ request, timeoutMs });
        return (reply ?? ((req: ControlRequest) => Promise.resolve({ id: req.id, result: { id: ID } })))(request);
      },
      timeoutMs: undefined,
      cwd: dir,
      stdinIsTty: () => true,
    },
  };
}

void test("add sends the grant over the admin method with the defaults the design names, and prints the record", async (t) => {
  const s = scratch(t);
  const result = await runGrantDirCommand(["add", "--workspace", s.dir, "--path", s.other, "--reason", "cross-repo work"], s.deps);
  assert.equal(result.exitCode, 0);
  assert.equal(s.sent.length, 1);
  assert.equal(sentAt(s, 0).request.method, "directory-grants-admin");
  assert.deepEqual(sentAt(s, 0).request.params, {
    selection: selectionOf(s.dir),
    op: "add",
    path: s.other,
    reason: "cross-repo work",
    ownerKey: readGrantOwnerKey(s.dir),
  });
  assert.equal(sentAt(s, 0).timeoutMs, 5_000);
  assert.deepEqual(JSON.parse(result.stdout), { id: ID });
});

void test("add carries an explicit scope and exactly one lifetime", async (t) => {
  const s = scratch(t);
  await runGrantDirCommand(["add", "--path", s.other, "--reason", "r", "--scope", "read-write", "--ttl", "600"], s.deps);
  assert.deepEqual((sentAt(s, 0).request.params as Record<string, unknown>)["ttlSeconds"], 600);
  assert.deepEqual((sentAt(s, 0).request.params as Record<string, unknown>)["scope"], "read-write");
  await runGrantDirCommand(["add", "--path", s.other, "--reason", "r", "--standing"], s.deps);
  assert.deepEqual((sentAt(s, 1).request.params as Record<string, unknown>)["standing"], true);
  const both = await runGrantDirCommand(["add", "--path", s.other, "--reason", "r", "--standing", "--ttl", "5"], s.deps);
  assert.equal(both.exitCode, 2, "standing and a TTL together are a usage error");
  assert.equal(s.sent.length, 2);
});

void test("--standing is a flag only where a flag stands, so a reason of that text is kept", async (t) => {
  const s = scratch(t);
  await runGrantDirCommand(["add", "--reason", "--standing", "--path", s.other], s.deps);
  await runGrantDirCommand(["add", "--standing", "--reason", "--standing", "--path", s.other], s.deps);
  assert.deepEqual(
    s.sent.map((entry) => entry.request.params as Record<string, unknown>).map((params) => [params["reason"], params["path"], params["standing"]]),
    [
      ["--standing", s.other, undefined],
      ["--standing", s.other, true],
    ],
  );
  const twice = await runGrantDirCommand(["add", "--standing", "--path", s.other, "--reason", "r", "--standing"], s.deps);
  assert.equal(twice.exitCode, 2);
});

void test("list and status ride the read method; revoke rides the admin method and prints the consequence", async (t) => {
  const s = scratch(t);
  await runGrantDirCommand(["list"], s.deps);
  await runGrantDirCommand(["status"], s.deps);
  const revoked = await runGrantDirCommand(["revoke", ID], s.deps);
  assert.deepEqual(
    s.sent.map((entry) => entry.request.method),
    ["directory-grants", "directory-grants", "directory-grants-admin"],
  );
  assert.equal(revoked.exitCode, 0);
  assert.match(revoked.stdout, /tool router stops resolving this grant's prefix at once/);
  assert.match(revoked.stdout, /keeps it until it exits or is next built/);
});

void test("add and revoke are refused with POLICY_DENIED and a clear hint, and send nothing, unless stdin is a terminal", async (t) => {
  const s = scratch(t);
  const piped = { ...s.deps, stdinIsTty: () => false };
  const added = await runGrantDirCommand(["add", "--path", s.other, "--reason", "r"], piped);
  assert.equal(added.exitCode, 1);
  assert.match(added.stderr, /^realm grant-dir: POLICY_DENIED \(granting needs an interactive terminal/);
  const revoked = await runGrantDirCommand(["revoke", ID], piped);
  assert.equal(revoked.exitCode, 1);
  assert.equal(s.sent.length, 0);
  // Reads are not widening acts: they run without a terminal.
  assert.equal((await runGrantDirCommand(["list"], piped)).exitCode, 0);
  assert.equal((await runGrantDirCommand(["status"], piped)).exitCode, 0);
  assert.equal(s.sent.length, 2);
});

void test("words it does not understand are a usage error that contacts no daemon", async (t) => {
  const s = scratch(t);
  const cases: readonly (readonly string[])[] = [
    [],
    ["grant"],
    ["add"],
    ["add", "--path", s.other],
    ["add", "--reason", "r"],
    ["add", "--path", s.other, "--reason", "r", "--scope", "write"],
    ["add", "--path", s.other, "--reason", "r", "--ttl", "0"],
    ["add", "--path", s.other, "--reason", "r", "--ttl", "soon"],
    ["add", "--path", s.other, "--reason", "r", "--token", "t"],
    ["add", "--path", s.other, "--path", s.other, "--reason", "r"],
    ["revoke"],
    ["revoke", "bg-0123456789ab"],
    ["revoke", ID, "--ttl", "5"],
    ["list", "extra"],
  ];
  for (const words of cases) {
    const result = await runGrantDirCommand(words, s.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.match(result.stderr, /^Usage: realm grant-dir /);
  }
  assert.deepEqual(s.sent, []);
});

void test("a daemon refusal prints its catalogue code and exits 1, and an absent daemon is REALM_NOT_ACTIVE", async (t) => {
  const refused = scratch(t, (request) => Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } }));
  assert.deepEqual(await runGrantDirCommand(["add", "--path", refused.other, "--reason", "r"], refused.deps), {
    exitCode: 1,
    stdout: "",
    stderr: "realm grant-dir: POLICY_DENIED\n",
  });
  const absent = scratch(t, () => Promise.reject(Object.assign(new Error("connect ENOENT"), { code: "ENOENT" })));
  assert.deepEqual(await runGrantDirCommand(["list"], absent.deps), { exitCode: 1, stdout: "", stderr: "realm grant-dir: REALM_NOT_ACTIVE\n" });
});
