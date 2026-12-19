// Clean-room service tests (Realm 20, E14): the order and the guarantees, over fake ports with an injected clock.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  CLEAN_ROOM_ISOLATION,
  verifyCleanRoomReceipt,
  type CleanRoomIsolation,
  type CleanRoomReceipt,
} from "../../src/core/clean-room-receipt.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import {
  runCleanRoom,
  type CleanRoomPorts,
  type CleanRoomRequest,
} from "../../src/session/clean-room.js";

type CleanRoomExecOutcome = Awaited<ReturnType<CleanRoomPorts["exec"]>>;

const STAGE_DIGEST = "d".repeat(64);
const STAGE_COMMIT = "e".repeat(40);

interface Behaviour {
  reserveError?: Error;
  stageError?: Error;
  openError?: Error;
  // What the open port answers: the isolation its applied policy proved. Defaults to the required one.
  openIsolation?: CleanRoomIsolation;
  exec?: () => Promise<CleanRoomExecOutcome>;
  closeError?: Error;
  disposeError?: Error;
  auditBeginError?: Error;
}

interface Fake {
  readonly ports: CleanRoomPorts;
  readonly log: string[];
  readonly isolations: CleanRoomIsolation[];
  readonly behaviour: Behaviour;
}

function fake(behaviour: Behaviour = {}): Fake {
  const log: string[] = [];
  const isolations: CleanRoomIsolation[] = [];
  let wall = Date.parse("2026-12-19T10:00:00.000Z");
  let mono = 0;
  const ports: CleanRoomPorts = {
    now: () => {
      wall += 500;
      return new Date(wall);
    },
    monotonicMs: () => {
      mono += 250;
      return mono;
    },
    newRoomId: () => "c000000000aa",
    auditBegin: () => {
      log.push("auditBegin");
      if (behaviour.auditBeginError !== undefined) {
        throw behaviour.auditBeginError;
      }
    },
    auditEnd: (outcome, receipt) => {
      log.push(`auditEnd:${outcome}:${receipt === undefined ? "no-receipt" : "receipt"}`);
    },
    reserve: (roomId) => {
      log.push(`reserve:${roomId}`);
      if (behaviour.reserveError !== undefined) {
        throw behaviour.reserveError;
      }
    },
    release: (roomId) => {
      log.push(`release:${roomId}`);
    },
    stage: (roomId, source) => {
      log.push(`stage:${roomId}:${source.kind}`);
      return behaviour.stageError === undefined
        ? Promise.resolve({ dir: "/stage/room", digest: STAGE_DIGEST, ...(source.kind === "ref" ? { commit: STAGE_COMMIT } : {}) })
        : Promise.reject(behaviour.stageError);
    },
    dispose: () => {
      log.push("dispose");
      return behaviour.disposeError === undefined ? Promise.resolve() : Promise.reject(behaviour.disposeError);
    },
    open: (roomId, _staged, isolation) => {
      log.push(`open:${roomId}`);
      isolations.push(isolation);
      return behaviour.openError === undefined ? Promise.resolve(behaviour.openIsolation ?? isolation) : Promise.reject(behaviour.openError);
    },
    exec: (roomId, argv) => {
      log.push(`exec:${roomId}:${argv.join(" ")}`);
      return (behaviour.exec ?? (() => Promise.resolve({ exitCode: 0, stdout: "ok\n", stderr: "", truncated: false })))();
    },
    close: (roomId) => {
      log.push(`close:${roomId}`);
      return behaviour.closeError === undefined ? Promise.resolve() : Promise.reject(behaviour.closeError);
    },
  };
  return { ports, log, isolations, behaviour };
}

const REQUEST: CleanRoomRequest = {
  workspaceSessionId: "pc12306457de6",
  source: { kind: "checkpoint", id: "cp-1" },
  argv: ["npm", "test"],
};

function codeOf(code: ErrorCode): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

const TORN_DOWN = ["close:c000000000aa", "dispose"];

void test("E14: the command runs, the room is torn down, and the receipt verifies and names the run", async () => {
  const f = fake({ exec: () => Promise.resolve({ exitCode: 0, stdout: "all green\n", stderr: "warn\n", truncated: false }) });
  const receipt: CleanRoomReceipt = await runCleanRoom(f.ports, REQUEST);
  assert.deepEqual(f.log, [
    "auditBegin",
    "reserve:c000000000aa",
    "stage:c000000000aa:checkpoint",
    "open:c000000000aa",
    "exec:c000000000aa:npm test",
    "close:c000000000aa",
    "dispose",
    "auditEnd:ok:receipt",
  ]);
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  assert.equal(receipt.outcome, "exited");
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.workspaceSessionId, REQUEST.workspaceSessionId);
  assert.equal(receipt.roomId, "c000000000aa");
  assert.deepEqual(receipt.source, { kind: "checkpoint", id: "cp-1", digest: STAGE_DIGEST });
  assert.match(receipt.outputDigest, /^[0-9a-f]{64}$/);
  // Both streams are in the digest: the same stdout with another stderr is another digest, and the same output the same.
  const again = await runCleanRoom(fake({ exec: () => Promise.resolve({ exitCode: 0, stdout: "all green\n", stderr: "warn\n", truncated: false }) }).ports, REQUEST);
  const otherStderr = await runCleanRoom(fake({ exec: () => Promise.resolve({ exitCode: 0, stdout: "all green\n", stderr: "other\n", truncated: false }) }).ports, REQUEST);
  assert.equal(again.outputDigest, receipt.outputDigest);
  assert.notEqual(otherStderr.outputDigest, receipt.outputDigest);
  assert.equal(receipt.outputBytes, Buffer.byteLength("all green\nwarn\n"));
  assert.equal(receipt.tornDown, true);
  assert.ok(receipt.durationMs > 0);
});

void test("E14: the room is always opened under egress denied, no git credentials and no host secrets", async () => {
  const f = fake();
  await runCleanRoom(f.ports, REQUEST);
  assert.deepEqual(f.isolations, [CLEAN_ROOM_ISOLATION]);
  assert.deepEqual(f.isolations[0], { egress: "denied", gitCredentials: "off", hostSecrets: "none" });
});

void test("E14: a git ref source is carried to the receipt with the digest the stage reported", async () => {
  const f = fake();
  const receipt = await runCleanRoom(f.ports, { ...REQUEST, source: { kind: "ref", ref: "release/1.0" } });
  assert.deepEqual(receipt.source, { kind: "ref", ref: "release/1.0", commit: STAGE_COMMIT, digest: STAGE_DIGEST });
  assert.ok(f.log.includes("stage:c000000000aa:ref"));
});

void test("FF-K-2: a room whose open answers a weaker isolation ends before the command runs, is torn down and issues no receipt", async () => {
  const weaker: CleanRoomIsolation = { egress: "denied", gitCredentials: "off", hostSecrets: "none" };
  const f = fake({ openIsolation: { ...weaker, egress: "allowed" } as unknown as CleanRoomIsolation });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("POLICY_DENIED"));
  assert.ok(!f.log.some((line) => line.startsWith("exec:")), "no command ran in a room that was not isolated");
  assert.ok(f.log.includes("close:c000000000aa"));
  assert.equal(f.log.at(-1), "auditEnd:POLICY_DENIED:no-receipt");
});

void test("FF-K-4: a gate request refuses a checkpoint source before anything is audited, reserved or built, and accepts a ref", async () => {
  const refused = fake();
  await assert.rejects(runCleanRoom(refused.ports, { ...REQUEST, gate: true }), codeOf("POLICY_DENIED"));
  assert.deepEqual(refused.log, []);
  const accepted = fake();
  const receipt = await runCleanRoom(accepted.ports, { ...REQUEST, source: { kind: "ref", ref: "main" }, gate: true });
  assert.equal(receipt.gate, true);
  assert.equal(receipt.source.kind, "ref");
  assert.equal((await runCleanRoom(fake().ports, REQUEST)).gate, false);
});

void test("FF-K-4: a builder that passed where the clean room failed is a recorded mismatch, and agreement is a recorded match", async () => {
  const contaminated = fake({ exec: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "cannot find ./generated.js\n", truncated: false }) });
  const bad = await runCleanRoom(contaminated.ports, { ...REQUEST, builder: { exitCode: 0 } });
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.comparison?.matches, false);
  assert.equal(bad.comparison?.exitCodeMatches, false);
  const good = await runCleanRoom(fake().ports, { ...REQUEST, builder: { exitCode: 0 } });
  assert.equal(good.comparison?.matches, true);
  const digest = (await runCleanRoom(fake().ports, REQUEST)).outputDigest;
  assert.equal((await runCleanRoom(fake().ports, { ...REQUEST, builder: { exitCode: 0, outputDigest: digest } })).comparison?.matches, true);
  assert.equal((await runCleanRoom(fake().ports, { ...REQUEST, builder: { exitCode: 0, outputDigest: "f".repeat(64) } })).comparison?.outputDigestMatches, false);
  assert.equal((await runCleanRoom(fake().ports, REQUEST)).comparison, null);
});

void test("E14: a failing command is a receipt with its exit code, and the room is torn down", async () => {
  const f = fake({ exec: () => Promise.resolve({ exitCode: 3, stdout: "", stderr: "boom\n", truncated: true }) });
  const receipt = await runCleanRoom(f.ports, REQUEST);
  assert.equal(receipt.outcome, "exited");
  assert.equal(receipt.exitCode, 3);
  assert.equal(receipt.outputTruncated, true);
  assert.deepEqual(f.log.slice(-3, -1), TORN_DOWN);
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
});

void test("E14: a command that outlives its bound is a timeout receipt, and the room is torn down under it", async () => {
  const f = fake({ exec: () => new Promise<CleanRoomExecOutcome>(() => undefined) });
  const receipt = await runCleanRoom(f.ports, { ...REQUEST, timeoutMs: 20 });
  assert.equal(receipt.outcome, "timeout");
  assert.equal(receipt.exitCode, null);
  assert.equal(receipt.outputBytes, 0);
  assert.deepEqual(f.log.slice(-3, -1), TORN_DOWN);
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
});

void test("E14: a timeout reported by the exec path itself is the same timeout receipt", async () => {
  const f = fake({ exec: () => Promise.reject(new RealmError("TOOL_TIMEOUT")) });
  const receipt = await runCleanRoom(f.ports, REQUEST);
  assert.equal(receipt.outcome, "timeout");
});

void test("E14: a refused exec fails the call with its code and no receipt, and the room is still torn down", async () => {
  const f = fake({ exec: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")) });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("REALM_NOT_ACTIVE"));
  assert.deepEqual(f.log.slice(-3, -1), TORN_DOWN);
  assert.equal(f.log.at(-1), "auditEnd:REALM_NOT_ACTIVE:no-receipt");
});

void test("E14: a room that fails to open is still torn down, and no command ran", async () => {
  const f = fake({ openError: new RealmError("OPENSHELL_START_FAILED") });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("OPENSHELL_START_FAILED"));
  assert.ok(f.log.includes("close:c000000000aa"), "the sandbox may exist as soon as open starts");
  assert.ok(f.log.includes("dispose"));
  assert.ok(!f.log.some((line) => line.startsWith("exec:")));
});

void test("E14: a failed stage frees the reservation, opens nothing and has nothing to dispose", async () => {
  const f = fake({ stageError: new RealmError("SCHEMA_INVALID") });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("SCHEMA_INVALID"));
  assert.deepEqual(f.log, ["auditBegin", "reserve:c000000000aa", "stage:c000000000aa:checkpoint", "release:c000000000aa", "auditEnd:SCHEMA_INVALID:no-receipt"]);
});

void test("E14: a full cap refuses the room with the capacity error before anything is staged or opened", async () => {
  const f = fake({ reserveError: new RealmError("POLICY_DENIED") });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("POLICY_DENIED"));
  assert.deepEqual(f.log, ["auditBegin", "reserve:c000000000aa", "auditEnd:POLICY_DENIED:no-receipt"]);
});

void test("E14: a teardown that cannot be proven fails the call with CLEANUP_FAILED and issues no receipt, even after a good run", async () => {
  const closing = fake({ closeError: new RealmError("OPENSHELL_START_FAILED") });
  await assert.rejects(runCleanRoom(closing.ports, REQUEST), codeOf("CLEANUP_FAILED"));
  assert.ok(closing.log.includes("dispose"), "the copy is still removed when the sandbox teardown failed");
  assert.equal(closing.log.at(-1), "auditEnd:CLEANUP_FAILED:no-receipt");

  const disposing = fake({ disposeError: new Error("busy") });
  await assert.rejects(runCleanRoom(disposing.ports, REQUEST), codeOf("CLEANUP_FAILED"));
  assert.ok(disposing.log.includes("close:c000000000aa"));
});

void test("E14: a teardown failure after a failed run still reports CLEANUP_FAILED and names the run's failure as its cause", async () => {
  const f = fake({ exec: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")), closeError: new Error("gone") });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), (error: unknown) => error instanceof RealmError && error.code === "CLEANUP_FAILED" && error.causeCode === "REALM_NOT_ACTIVE");
});

void test("E14: an audit admission that cannot be written stops the call before any room exists", async () => {
  const f = fake({ auditBeginError: new RealmError("AUDIT_WRITE_FAILED") });
  await assert.rejects(runCleanRoom(f.ports, REQUEST), codeOf("AUDIT_WRITE_FAILED"));
  assert.deepEqual(f.log, ["auditBegin"]);
});

void test("E14: a request that is not a verifiable one is refused before anything is audited, reserved or built", async () => {
  const bad: readonly CleanRoomRequest[] = [
    { ...REQUEST, argv: [] },
    { ...REQUEST, argv: [""] },
    { ...REQUEST, argv: ["a\0b"] },
    { ...REQUEST, argv: Array.from({ length: 65 }, () => "x") },
    { ...REQUEST, argv: ["x".repeat(5000)] },
    { ...REQUEST, timeoutMs: 0 },
    { ...REQUEST, timeoutMs: 30_001 },
    { ...REQUEST, timeoutMs: 1.5 },
    { ...REQUEST, source: { kind: "ref", ref: "--upload-pack=evil" } },
    { ...REQUEST, source: { kind: "checkpoint", id: "../x" } },
    { ...REQUEST, builder: { exitCode: 1.5 } },
    { ...REQUEST, builder: { exitCode: 0, outputDigest: "not-a-digest" } },
  ];
  for (const request of bad) {
    const f = fake();
    await assert.rejects(runCleanRoom(f.ports, request), codeOf("SCHEMA_INVALID"), JSON.stringify(request).slice(0, 80));
    assert.deepEqual(f.log, []);
  }
});

void test("E14: two rooms started together are independent: each is reserved, run and torn down on its own id", async () => {
  let counter = 0;
  const a = fake();
  const b = fake();
  const ids = ["c0000000000a", "c0000000000b"];
  const withId = (f: Fake): CleanRoomPorts => ({ ...f.ports, newRoomId: () => ids[counter++] ?? "c0000000000z" });
  await Promise.all([runCleanRoom(withId(a), REQUEST), runCleanRoom(withId(b), REQUEST)]);
  assert.ok(a.log.some((line) => line.startsWith("close:c0000000000")));
  assert.ok(b.log.some((line) => line.startsWith("close:c0000000000")));
  assert.notEqual(
    a.log.find((line) => line.startsWith("reserve:")),
    b.log.find((line) => line.startsWith("reserve:")),
  );
});

void test("FF-K-6: a stage that finishes after its bound fails the call with TOOL_TIMEOUT, and its late copy is still disposed", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fake();
  let finish: (staged: { readonly dir: string; readonly digest: string }) => void = () => undefined;
  const late = new Promise<{ readonly dir: string; readonly digest: string }>((resolve) => {
    finish = resolve;
  });
  const ports: CleanRoomPorts = { ...f.ports, stage: () => late };
  const call = runCleanRoom(ports, REQUEST);
  const refused = assert.rejects(call, codeOf("TOOL_TIMEOUT"));
  t.mock.timers.tick(120_000);
  await refused;
  assert.equal(f.log.includes("dispose"), false, "nothing was staged when the call failed");
  assert.equal(f.log.includes("release:c000000000aa"), true, "the slot was released: no sandbox was opened");
  finish({ dir: "/stage/late", digest: STAGE_DIGEST });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(f.log.filter((line) => line === "dispose").length, 1, "the late copy was removed when the stage settled");
});

void test("FF-K-6: a late copy that cannot be removed is reported through the port, not lost", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fake({ disposeError: new RealmError("CLEANUP_FAILED") });
  let finish: (staged: { readonly dir: string; readonly digest: string }) => void = () => undefined;
  const late = new Promise<{ readonly dir: string; readonly digest: string }>((resolve) => {
    finish = resolve;
  });
  const reported: string[] = [];
  const ports: CleanRoomPorts = {
    ...f.ports,
    stage: () => late,
    lateDisposeFailed: (roomId) => {
      reported.push(roomId);
    },
  };
  const refused = assert.rejects(runCleanRoom(ports, REQUEST), codeOf("TOOL_TIMEOUT"));
  t.mock.timers.tick(120_000);
  await refused;
  finish({ dir: "/stage/late", digest: STAGE_DIGEST });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(reported.length, 1);
  assert.equal(reported[0], "c000000000aa");
});
