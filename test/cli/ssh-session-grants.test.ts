// realm ssh-session with directory grants (Realm for AI Surfaces): the session reads the
// workspace's active grants after attach, re-pins each one (a swapped directory refuses
// the session before any spawn), folds them into the confinement input, and records them
// on the admission line. An unreadable grant store proceeds ungranted and says so on the
// line — it never widens and never blocks a session that asked for nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSshSession, type SpawnConfinedRequest, type SshSessionOptions } from "../../src/cli/ssh-session.js";
import { brokerSocketPathFor } from "../../src/cli/ssh-broker.js";
import type { DirectoryGrant } from "../../src/contract/validate.js";
import { makeRealmError } from "../../src/core/errors.js";
import { selectionOf } from "../../src/daemon/client.js";
import { buildConfinementRules, type ConfinementInput } from "../../src/host/confinement/landlock-rules.js";
import { FakeDaemon } from "../support/fake-host-daemon.js";

interface Fixture {
  readonly base: string;
  readonly workspace: string;
  readonly other: string;
  readonly stateDir: string;
  readonly home: string;
  readonly launcherPath: string;
  readonly socketPath: string;
  readonly sessionId: string;
}

function fixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-ssh-grants-")));
  const workspace = join(base, "ws");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  const home = join(base, "home");
  for (const dir of [workspace, other, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // The broker root under HOME is refused when HOME is group- or world-writable, which a umask of 002 would make it.
  mkdirSync(home, { mode: 0o700 });
  const launcherPath = join(base, "landlock-launch");
  writeFileSync(launcherPath, "#!/bin/sh\n");
  chmodSync(launcherPath, 0o755);
  return {
    base,
    workspace: realpathSync(workspace),
    other: realpathSync(other),
    stateDir,
    home,
    launcherPath,
    socketPath: join(stateDir, "run", "control.sock"),
    sessionId: selectionOf(realpathSync(workspace)).sessionId,
  };
}

function grantFor(fx: Fixture, path: string, scope: DirectoryGrant["scope"], id = "dg-0123456789ab"): DirectoryGrant {
  const pinned = statSync(path);
  return {
    id,
    sessionId: fx.sessionId,
    path,
    dev: pinned.dev,
    ino: pinned.ino,
    scope,
    lifetime: { kind: "session", expiresAt: Date.now() + 3_600_000 },
    grantorUid: 1000,
    reason: "cross-repo work",
    createdAt: 1,
    state: "active",
  };
}

interface Run {
  readonly exitCode: number;
  readonly stderr: string;
  readonly spawns: SpawnConfinedRequest[];
  readonly inputs: ConfinementInput[];
  readonly audit: string;
}

async function run(fx: Fixture, grants: SshSessionOptions["directoryGrants"], protectedRoots: readonly string[] = []): Promise<Run> {
  const spawns: SpawnConfinedRequest[] = [];
  const inputs: ConfinementInput[] = [];
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath, protectedRoots },
    {
      attach: () => ({ client: new FakeDaemon({ root: fx.workspace }), refusal: null }),
      spawnConfined: (request) => {
        spawns.push(request);
        return Promise.resolve(0);
      },
      buildRules: (input) => {
        inputs.push(input);
        return buildConfinementRules(input);
      },
      resolveAgent: (agent: string): string => (agent.startsWith("/") ? agent : `/fake-bin/${agent}`),
      startBroker: () => Promise.resolve({ socketPath: brokerSocketPathFor(fx.sessionId), close: () => Promise.resolve() }),
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
      ...(grants === undefined ? {} : { directoryGrants: grants }),
    },
  );
  const auditPath = join(fx.stateDir, "audit", `${fx.sessionId}.jsonl`);
  return { exitCode: result.exitCode, stderr: result.stderr, spawns, inputs, audit: existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "" };
}

void test("an active grant folds into the confinement input at its scope and is recorded on the admission line", async () => {
  const fx = fixture();
  const grant = grantFor(fx, fx.other, "read-only");
  const result = await run(fx, () => [grant]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.spawns.length, 1);
  assert.deepEqual(result.inputs[0]?.additionalDirs, [{ path: fx.other, scope: "read-only" }]);
  assert.match(result.audit, /"grants":\[\{"id":"dg-0123456789ab"/);
  assert.ok(result.audit.includes(`"path":"${fx.other}"`), "the admission line records the granted path in the clear");
  assert.match(result.audit, /"scope":"read-only","lifetime":"session"/);
});

void test("a stored grant over a configured secret root refuses the session before any spawn", async () => {
  const fx = fixture();
  const result = await run(fx, () => [grantFor(fx, fx.other, "read-only")], [fx.other]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(result.spawns.length, 0);
});

void test("a swapped directory behind a grant record refuses the session before any spawn", async () => {
  const fx = fixture();
  const grant = { ...grantFor(fx, fx.other, "read-write"), ino: grantFor(fx, fx.other, "read-write").ino + 1 };
  const result = await run(fx, () => [grant]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(result.spawns.length, 0, "the session never launches against a directory that is not the granted one");
});

void test("an unreadable grant store proceeds ungranted, records grantsUnreadable, and widens nothing", async () => {
  const fx = fixture();
  const result = await run(fx, () => {
    throw makeRealmError("SCHEMA_INVALID");
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.spawns.length, 1);
  assert.deepEqual(result.inputs[0]?.additionalDirs, []);
  assert.equal(result.audit.includes('"grants":[{'), false, "no grant is recorded as folded in");
  assert.match(result.audit, /"grantsUnreadable":true/);
});

void test("a grant inside the workspace is deduped on the admission line and adds no confinement input", async () => {
  const fx = fixture();
  const inside = join(fx.workspace, "sub");
  mkdirSync(inside);
  const grant = grantFor(fx, inside, "read-write", "dg-fedcba987654");
  const result = await run(fx, () => [grant]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.inputs[0]?.additionalDirs, []);
  assert.match(result.audit, /"grantsDeduped":\["dg-fedcba987654"\]/);
});

void test("a grant over a protected path makes the rules unavailable and the session does not launch", async () => {
  const fx = fixture();
  const grant = grantFor(fx, fx.stateDir, "read-write", "dg-999999999999");
  const result = await run(fx, () => [grant]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(result.spawns.length, 0);
});

void test("a grant over the real directory of a symlinked protected path refuses the session", async () => {
  const fx = fixture();
  mkdirSync(join(fx.home, ".local"));
  symlinkSync(fx.other, join(fx.home, ".local", "bin"));
  const grant = grantFor(fx, fx.other, "read-write");
  const result = await run(fx, () => [grant]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(result.spawns.length, 0);
});
