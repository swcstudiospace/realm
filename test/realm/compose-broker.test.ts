// The composition of the generic broker (Realm 20, E9): the registry compiled from the policy (the legacy gitCredentials key
// and brokers), the relay that serves it while the session is active, and the handle's read-only view of it. No sandbox or
// process is started: the relay is a recording stand-in, and the session never leaves its pre-active state, so every request
// is decided up to the session-state check and refused there.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createRealmHandle, type CreateRealmHandleOptions } from "../../src/realm/compose.js";
import { FakeExecutionService } from "../support/fake-execution.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-12-19T09:30:00.000Z";
const NPM = { id: "npm", kind: "file-token", tokenFile: "/host/tokens/npm", hosts: ["registry.npmjs.org"], paths: ["/@acme/"] };

interface Fixture {
  readonly base: string;
  readonly ws: string;
  readonly stateDir: string;
}

function makeDirs(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-compose-broker-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  return { base, ws, stateDir: join(base, "state") };
}

interface Relay {
  readonly spawned: number;
  readonly killed: number;
  readonly answers: string[];
  emit(line: string): void;
}

function recordingRelay(): { readonly relay: Relay; readonly startRelay: NonNullable<NonNullable<CreateRealmHandleOptions["gitBroker"]>["startRelay"]> } {
  const state = { spawned: 0, killed: 0 };
  const answers: string[] = [];
  let listener: ((line: string) => void) | undefined;
  const relay: Relay = {
    get spawned() {
      return state.spawned;
    },
    get killed() {
      return state.killed;
    },
    answers,
    emit: (line) => {
      listener?.(line);
    },
  };
  return {
    relay,
    startRelay: () => {
      state.spawned += 1;
      return {
        onLine: (next) => {
          listener = next;
        },
        write: (line) => {
          answers.push(line);
        },
        onExit: () => undefined,
        kill: () => {
          state.killed += 1;
        },
      };
    },
  };
}

function options(fixture: Fixture, policy: Record<string, unknown>, startRelay: NonNullable<NonNullable<CreateRealmHandleOptions["gitBroker"]>["startRelay"]>): CreateRealmHandleOptions {
  const policyPath = join(fixture.base, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ mode: "advisory", workspaceRoots: [fixture.ws], ...policy }));
  return {
    runtimeInput: { image: IMAGE, stateDir: fixture.stateDir, workspaceRoot: fixture.ws },
    policyPath,
    sessionId: "sess-compose-broker",
    exec: new FakeExecutionService(),
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    gitBroker: { startRelay },
  };
}

function transition(handle: ReturnType<typeof createRealmHandle>, from: "connecting" | "active", to: "active" | "error"): void {
  handle.controller.events.publish({ type: "state.transition", sessionId: "sess-compose-broker", from, to, reason: "test", at: CLOCK_ISO });
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

void test("a policy that declares nothing builds no broker and starts no relay", (t) => {
  const { relay, startRelay } = recordingRelay();
  const handle = createRealmHandle(options(makeDirs(t), {}, startRelay));
  assert.equal(handle.broker, undefined);
  transition(handle, "connecting", "active");
  assert.equal(relay.spawned, 0);
});

void test("a brokers entry alone builds the broker and runs the relay while the session is active, and the legacy key joins the same registry", async (t) => {
  const { relay, startRelay } = recordingRelay();
  const handle = createRealmHandle(
    options(makeDirs(t), { gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["acme/widgets"] }, brokers: [NPM] }, startRelay),
  );
  assert.deepEqual(
    handle.broker?.describe().capabilities.map((capability) => [capability.id, capability.kind, capability.source]),
    [
      ["git", "git-credential", "git-helper"],
      ["npm", "file-token", "file-token"],
    ],
  );
  assert.equal(relay.spawned, 0, "no relay before the session is active");
  transition(handle, "connecting", "active");
  assert.equal(relay.spawned, 1);
  transition(handle, "active", "error");
  assert.equal(relay.killed, 1);
  await handle.close();
});

void test("a capability frame from the relay is decided by the registry: a declared capability reaches its state check, an undeclared one is refused unattributed, and no answer carries a credential", async (t) => {
  const { relay, startRelay } = recordingRelay();
  const handle = createRealmHandle(options(makeDirs(t), { brokers: [NPM] }, startRelay));
  transition(handle, "connecting", "active");
  relay.emit(JSON.stringify({ id: 1, capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" }));
  relay.emit(JSON.stringify({ id: 2, capability: "pypi", host: "pypi.org", path: "/simple" }));
  relay.emit(JSON.stringify({ id: 3, host: "github.com", path: "acme/widgets" }));
  await settle();
  const answers = relay.answers.map((line) => JSON.parse(line) as { readonly id: number; readonly ok: boolean });
  answers.sort((a, b) => a.id - b.id);
  assert.deepEqual(answers, [
    { id: 1, ok: false },
    { id: 2, ok: false },
    { id: 3, ok: false },
  ]);
  const status = handle.broker?.describe();
  assert.deepEqual(
    status?.capabilities.map((capability) => [capability.id, capability.granted, capability.refused, capability.lastOutcome]),
    [["npm", 0, 1, "REALM_NOT_ACTIVE"]],
    "the session is not active, so the declared capability is refused at the state check",
  );
  assert.equal(status.unattributedRefused, 2, "the undeclared capability and the request that names none (git is not declared)");
  await handle.close();
});

void test("an invalid registry is refused at policy load with SCHEMA_INVALID, before any handle exists", (t) => {
  const { startRelay } = recordingRelay();
  for (const brokers of [[NPM, NPM], [{ ...NPM, id: "git" }], [{ id: "npm", kind: "file-token", hosts: [], paths: [] }]]) {
    assert.throws(
      () => createRealmHandle(options(makeDirs(t), { brokers }, startRelay)),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      JSON.stringify(brokers),
    );
  }
});
