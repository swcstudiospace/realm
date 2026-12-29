import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditFileOf, readAuditFence } from "../../src/audit/fence.js";
import { appendAudit } from "../../src/audit/log.js";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { RealmError } from "../../src/core/errors.js";
import { isDaemonOp, startDaemonDataplane, type DaemonDataplane, type DaemonDataplaneDeps } from "../../src/daemon/dataplane-ops.js";
import type { ForkHost } from "../../src/daemon/dataplane-forks.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import { bindRoot } from "../../src/fs/root.js";
import { createLogger, type Logger } from "../../src/observe/logger.js";
import { snapshotRecorded } from "../../src/session/checkpoint-lineage.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { workspaceEntryOf } from "../../src/session/workspace-registry.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";

interface Frame {
  readonly feature: string;
  readonly key?: string;
  readonly action?: string;
  readonly input?: Record<string, unknown>;
  readonly state?: string;
  readonly key_prefix?: string;
  readonly kind: "note" | "session.end";
  readonly summary: string;
  readonly session_id: string;
  readonly payload: Record<string, unknown>;
}

// A loopback substrate MCP server answering from the in-memory fake.
async function bridge(t: TestContext, fake: FakeDataplane): Promise<string> {
  async function answer(name: string, args: Frame): Promise<unknown> {
    if (name === "events_emit") {
      await fake.client.emit(args.session_id, args.kind, args.summary, args.payload);
      return { ok: true };
    }
    if (name === "dataplane_get") {
      if (args.key !== undefined) {
        const record = await fake.client.get(args.feature, args.key);
        return record === undefined ? { ok: false } : { ok: true, record };
      }
      const filter = { ...(args.state === undefined ? {} : { state: args.state }), ...(args.key_prefix === undefined ? {} : { keyPrefix: args.key_prefix }) };
      return { ok: true, records: await fake.client.list(args.feature, filter) };
    }
    return args.action === "create" ? fake.client.create(args.feature, args.input ?? {}) : fake.client.act(args.feature, args.key ?? "", args.action ?? "", args.input);
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: { name: string; arguments: Frame } };
      const reply = body.method === "tools/call" ? answer(body.params.name, body.params.arguments).then((value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })) : Promise.resolve({});
      void reply.then((result) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
}

function tempBase(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-ops-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(base, "state"));
  return base;
}

function capturing(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line: string) => {
        lines.push(line);
        return true;
      },
    },
    level: "warn",
    now: () => new Date(0),
  });
  return { logger, lines };
}

const idleHost: ForkHost = { entry: () => undefined, up: () => Promise.resolve(), down: () => Promise.resolve() };

function deps(base: string, url: string, logger: Logger, extra: Partial<DaemonDataplaneDeps> = {}): DaemonDataplaneDeps {
  return {
    substrate: { url, dataplane: true },
    stateDir: join(base, "state"),
    credentialAllow: [],
    logger,
    now: () => new Date(0),
    sessions: () => [],
    host: idleHost,
    intervalMs: 0,
    ...extra,
  };
}

function started(t: TestContext, options: DaemonDataplaneDeps): DaemonDataplane {
  const plane = startDaemonDataplane(options);
  assert.ok(plane);
  t.after(() => {
    plane.stop();
  });
  return plane;
}

const refusing = fakeDataplane({
  create: (_feature, input) => ({ key: "k", state: "open", data: input }),
  act: () => undefined,
});

void test("nothing is started unless the operator opted in", () => {
  const { logger } = capturing();
  assert.equal(startDaemonDataplane(deps("/unused", "http://127.0.0.1:1/mcp", logger, { substrate: undefined })), undefined);
  assert.equal(startDaemonDataplane(deps("/unused", "http://127.0.0.1:1/mcp", logger, { substrate: { url: "http://127.0.0.1:1/mcp" } })), undefined);
  assert.equal(isDaemonOp("fork"), true);
  assert.equal(isDaemonOp("toString"), false);
  assert.equal(isDaemonOp(7), false);
});

void test("a pass declares capacity and, per session, fences a damaged chain, resumes compensations and asks for budget", async (t) => {
  const base = tempBase(t);
  const stateDir = join(base, "state");
  appendAudit(stateDir, { sessionId: "s1", tool: "read", outcome: "ok" });
  appendFileSync(auditFileOf(stateDir, "s1"), `${JSON.stringify({ seq: 9, prev: "f".repeat(64), tool: "read" })}\n`);
  const fake = fakeDataplane({
    create: (feature, input) => ({ key: feature === "CF-REALM-10" ? "s1:0" : "case", state: feature === "CF-REALM-10" ? "open" : "detected", data: input }),
    act: (record) => ({ ...record, state: "adjudicating" }),
  });
  const gate = createBudgetGate({ budgets: { diskMb: 10, softRatio: 0.8 }, reporter: { report: () => {}, forecast: () => {} } });
  gate.observeDisk(11 * 1024 * 1024);
  let resumed = 0;
  const handle = {
    budgets: gate,
    dataplane: {
      resumeCompensations: () => {
        resumed += 1;
        return Promise.resolve();
      },
    },
  };
  const sessions = [
    { sessionId: "s1", pinned: { realPath: "/work/p" }, handle },
    { sessionId: "s2", pinned: { realPath: "/work/q" }, handle: {} },
  ] as unknown as SessionEntry[];
  const { logger, lines } = capturing();
  const plane = started(t, deps(base, await bridge(t, fake), logger, { sessions: () => sessions }));
  // A second tick while one runs joins it.
  const first = plane.tick();
  assert.equal(plane.tick(), first);
  await first;

  assert.equal(fake.emitted.filter((event) => event.payload["action"] === "realm.host.capacity").length, 2);
  assert.equal(readAuditFence(stateDir, "s1")?.recordKey, "case");
  assert.equal(resumed, 1);
  assert.equal(fake.records.get("s1:0")?.data["currentLimit"], 10);
  assert.equal(lines.some((line) => line.includes("_failed")), false);
});

void test("a step that fails is logged by name and the rest of the pass still runs", async (t) => {
  const base = tempBase(t);
  const sessions = [
    { sessionId: "s1", pinned: { realPath: "/work/p" }, handle: { dataplane: { resumeCompensations: () => Promise.reject(new Error("down")) } } },
  ] as unknown as SessionEntry[];
  const { logger, lines } = capturing();
  // Nothing listens on port 1: substrate cannot be reached.
  const plane = started(t, deps(base, "http://127.0.0.1:1/mcp", logger, { sessions: () => sessions }));
  await plane.tick();
  assert.ok(lines.some((line) => line.includes("dataplane.capacity_failed")));
  assert.ok(lines.some((line) => line.includes("dataplane.compensation_failed")));
});

void test("the timer runs passes by itself until stopped", async (t) => {
  const base = tempBase(t);
  const fake = fakeDataplane({ create: (_feature, input) => ({ key: "k", state: "open", data: input }), act: () => undefined });
  const emit = fake.client.emit.bind(fake.client);
  let resolve: (value: boolean) => void = () => {};
  const declared = new Promise<boolean>((done) => {
    resolve = done;
  });
  const watched: FakeDataplane = {
    ...fake,
    client: {
      ...fake.client,
      emit: async (...args) => {
        await emit(...args);
        resolve(true);
      },
    },
  };
  const { logger } = capturing();
  const plane = started(t, deps(base, await bridge(t, watched), logger, { intervalMs: 10 }));
  assert.equal(await declared, true);
  plane.stop();
  await plane.tick();
});

void test("a fork, finish or export frame with missing, stray or ill-typed members is SCHEMA_INVALID", async (t) => {
  const { logger } = capturing();
  const plane = started(t, deps(tempBase(t), await bridge(t, refusing), logger));
  const entry = { sessionId: "s1" } as unknown as SessionEntry;
  const fork = { op: "fork", checkpointId: "c", raceKey: "r", workers: ["w"], judge: "j" };
  const frames: unknown[] = [
    null,
    { op: 1 },
    { op: "merge" },
    { op: "finish" },
    { op: "finish", argv: ["x"], extra: true },
    { op: "finish", argv: [] },
    { op: "finish", argv: "x" },
    { op: "finish", argv: [""] },
    { ...fork, workers: Array.from({ length: 9 }, () => "w") },
    { ...fork, checkpointId: "x".repeat(4097) },
    { ...fork, timeoutSeconds: 0 },
    { ...fork, timeoutSeconds: "5" },
    { op: "export", path: "a", destination: "/b", retentionSeconds: 1.5 },
    { op: "export", path: "a" },
  ];
  for (const frame of frames) {
    await assert.rejects(plane.control(entry, frame), (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID", JSON.stringify(frame));
  }
});

void test("control runs a fork, its verification and an export for the calling session", async (t) => {
  const base = tempBase(t);
  const stateDir = join(base, "state");
  const origin = join(base, "project");
  mkdirSync(origin);
  writeFileSync(join(origin, "a.txt"), "origin");
  const pinned = bindRoot(origin);
  const sessionId = sessionIdOfWorkspace(pinned.realPath);
  await snapshotRecorded({ entry: workspaceEntryOf(pinned, sessionId), stateRoot: stateDir, sandboxRunning: () => false, checkpointId: "c1" });
  const states: Record<string, string> = { claim: "scanning", release: "released" };
  const fake = fakeDataplane({
    create: (feature, input) => ({ key: feature === "CF-REALM-11" ? "race" : "artefact", state: feature === "CF-REALM-11" ? "forking" : "quarantined", data: input }),
    act: (record, action) => ({ ...record, state: states[action] ?? record.state }),
  });
  const sandbox = { handle: { dispatcher: { call: () => Promise.resolve({ outcome: "done", tool: "exec", value: { exitCode: 0 } }) } } } as unknown as SessionEntry;
  const { logger } = capturing();
  const plane = started(t, deps(base, await bridge(t, fake), logger, { host: { ...idleHost, entry: () => sandbox } }));
  const entry = { sessionId, pinned } as unknown as SessionEntry;

  const forked = await plane.control(entry, { op: "fork", checkpointId: "c1", raceKey: "r", workers: ["w1"], judge: "j", timeoutSeconds: 60 });
  assert.ok("forks" in forked);
  assert.equal(fake.records.get("race")?.data["timeoutSeconds"], 60);
  const fork = forked.forks[0];
  assert.ok(fork);
  assert.equal(fork.bound, true);
  const finished = await plane.control({ ...entry, sessionId: fork.sessionId }, { op: "finish", argv: ["make", "test"] });
  assert.deepEqual(finished, { race: "race", passed: true });

  const destination = join(base, "out", "a.txt");
  const exported = await plane.control(entry, { op: "export", path: "a.txt", destination, retentionSeconds: 30 });
  assert.ok("delivered" in exported);
  assert.equal(exported.delivered, true);
  assert.equal(readFileSync(destination, "utf8"), "origin");
  assert.equal(fake.records.get("artefact")?.data["retentionSeconds"], 30);
});
