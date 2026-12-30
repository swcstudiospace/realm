// The loop-crew service (Realm 20, E13) over a real state directory, real workspaces, the real checkpoint library, the real lease
// store and the real lineage graph. The seams are the clock, the member resolution and sandbox state, the events sink, and the
// checkpoint operations a failure is injected through. Nothing here starts a container: the proof is hermetic.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CrewsPolicy, LeasePolicy } from "../../src/contract/validate.js";
import { issueHandoffReceipt, MAX_CREW_HANDOFFS, verifyHandoffReceipt } from "../../src/core/crew-contract.js";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { LeaseGrant } from "../../src/core/lease-contract.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import { bindRoot } from "../../src/fs/root.js";
import { nullLogger } from "../../src/observe/logger.js";
import { restoreRecorded, takeBoundarySnapshot } from "../../src/session/checkpoint-lineage.js";
import { createCrewService, type CrewMemberRef, type CrewService, type CrewServiceOptions, type CrewView, type HandoffOutcome } from "../../src/session/crew.js";
import { CrewStore } from "../../src/session/crew-store.js";
import { LeaseStore } from "../../src/session/lease.js";
import { LineageStore } from "../../src/session/lineage.js";
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { workspaceEntryOf } from "../../src/session/workspace-registry.js";
import { sha256Hex } from "../../src/fs/atomic-write.js";

const LEASE_POLICY: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };
const CREWS: CrewsPolicy = { enabled: true, maxMembers: 3 };
const START = Date.parse("2026-12-01T00:00:00.000Z");

type Emitted = Parameters<EventEmitter["emit"]>[0];

interface World {
  readonly base: string;
  readonly state: string;
  // The canonical workspace roots, one per member slot.
  readonly roots: readonly string[];
  readonly sessions: readonly string[];
  now: number;
  readonly running: Set<string>;
  readonly events: Emitted[];
  readonly locked: (readonly string[])[];
  leases(): LeaseStore;
  service(extra?: Partial<CrewServiceOptions>): CrewService;
}

// A world of `slots` workspaces under one scratch directory, with the state directory beside them (never inside one).
function world(t: TestContext, slots = 3): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const state = join(base, "state");
  mkdirSync(state, { mode: 0o700 });
  const roots: string[] = [];
  for (let index = 0; index < slots; index += 1) {
    const dir = join(base, `ws${String(index)}`);
    mkdirSync(dir);
    roots.push(dir);
  }
  const counters = { crew: 0, hnd: 0 };
  const w: World = {
    base,
    state,
    roots,
    sessions: roots.map((root) => sessionIdOfWorkspace(root)),
    now: START,
    running: new Set<string>(),
    events: [],
    locked: [],
    leases: () => new LeaseStore(state, () => new Date(w.now)),
    service: (extra = {}) =>
      createCrewService({
        stateRoot: state,
        policy: CREWS,
        leasePolicy: LEASE_POLICY,
        clock: () => new Date(w.now),
        logger: nullLogger,
        ports: {
          resolve: (workspaceRoot): CrewMemberRef => {
            const pinned = bindRoot(workspaceRoot);
            const sessionId = sessionIdOfWorkspace(pinned.realPath);
            return { sessionId, workspaceRoot: pinned.realPath, entry: workspaceEntryOf(pinned, sessionId) };
          },
          isRunning: (sessionId) => w.running.has(sessionId),
          admit: () => undefined,
          withSessions: (sessionIds, work) => {
            w.locked.push([...sessionIds]);
            return work();
          },
        },
        events: { emit: (event) => { w.events.push(event); } },
        newId: (prefix) => {
          counters[prefix] += 1;
          return `${prefix}-a1b2c3d4e5${counters[prefix].toString(16).padStart(2, "0")}`;
        },
        ...extra,
      }),
  };
  return w;
}

function sessionOf(w: World, slot: number): string {
  const id = w.sessions[slot];
  assert.ok(id !== undefined);
  return id;
}

function members(w: World, slots: readonly number[]): { readonly role: string; readonly workspaceRoot: string }[] {
  const roles = ["plan", "build", "review", "ship"];
  return slots.map((slot) => ({ role: roles[slot] ?? `r${String(slot)}`, workspaceRoot: w.roots[slot] ?? "" }));
}

// The error code (and cause) a rejected or thrown operation carries; undefined when it succeeded.
async function failureOf(work: () => unknown): Promise<{ readonly code: ErrorCode; readonly causeCode: ErrorCode | undefined } | undefined> {
  try {
    await work();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, `a typed catalogue error, got ${String(error)}`);
    return { code: error.code, causeCode: error.causeCode };
  }
  return undefined;
}

function codeOnly(failure: { readonly code: ErrorCode } | undefined): ErrorCode | undefined {
  return failure?.code;
}

function put(dir: string, relative: string, content: string | Buffer, mode?: number): void {
  const target = join(dir, relative);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content);
  if (mode !== undefined) {
    chmodSync(target, mode);
  }
}

// A tree's content identity: every path with its type, mode and a digest of its bytes (or its link target).
function treeOf(root: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(root, prefix)).sort()) {
    const relative = prefix === "" ? name : `${prefix}/${name}`;
    const full = join(root, relative);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      out[relative] = `link:${readlinkSync(full)}`;
    } else if (info.isDirectory()) {
      out[relative] = `dir:${(info.mode & 0o777).toString(8)}`;
      Object.assign(out, treeOf(root, relative));
    } else {
      out[relative] = `file:${(info.mode & 0o777).toString(8)}:${sha256Hex(readFileSync(full))}`;
    }
  }
  return out;
}

function populatePlan(dir: string): void {
  put(dir, "src/main.ts", "export const answer = 42;\n");
  put(dir, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  put(dir, "data.bin", Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7 + 3) % 256)));
  put(dir, "docs/deep/er/notes.md", "# notes\n");
  mkdirSync(join(dir, "empty"));
  symlinkSync("src/main.ts", join(dir, "link"));
}

function populateStale(dir: string): void {
  put(dir, "stale.txt", "left over from the previous round\n");
  put(dir, "old/dir/x.txt", "x");
}

function checkpointNames(w: World, sessionId: string): string[] {
  const dir = checkpointSessionDirOf(w.state, sessionId);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

// What a failed handoff may never leave in the next member's checkpoint directory: an import, a restore work directory, a lock.
function orphans(w: World, sessionId: string): string[] {
  return checkpointNames(w, sessionId).filter((name) => name.startsWith("hnd-") || name.startsWith(".restore-") || name === ".lock");
}

function holderToken(w: World, slot: number): number | undefined {
  const lease = w.leases().read(sessionOf(w, slot))?.lease ?? null;
  return lease !== null && lease.status === "held" ? lease.token : undefined;
}

function created(w: World, service: CrewService, slots: readonly number[] = [0, 1, 2]): { readonly crewId: string; readonly token: number } {
  const result = service.create(members(w, slots));
  return { crewId: result.crew.crewId, token: result.grant.token };
}

// ---- create ----------------------------------------------------------------------------------------------------------

void test("E13: create records the crew privately, takes the first member's lease, and reports no token in the status view", (t) => {
  const w = world(t);
  const service = w.service();
  const result = service.create(members(w, [0, 1, 2]));
  assert.equal(result.crew.status, "active");
  assert.deepEqual(result.crew.members.map((member) => [member.order, member.role, member.lease, member.running]), [
    [0, "plan", "held", false],
    [1, "build", "free", false],
    [2, "review", "free", false],
  ]);
  assert.equal(result.crew.holder.role, "plan");
  assert.equal(result.grant.sessionId, sessionOf(w, 0));
  assert.equal(result.grant.holder, `crew:${result.crew.crewId}:plan`);
  assert.equal(holderToken(w, 0), result.grant.token);
  assert.equal(holderToken(w, 1), undefined, "only the first member is leased");

  const dir = join(w.state, "crews");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, `${result.crew.crewId}.crew.json`)).mode & 0o777, 0o600);
  assert.equal(/"(?:token|fence|fromToken|toToken)"\s*:/.test(JSON.stringify(service.status(result.crew.crewId))), false, "the credential of the holder is never shown by status");
  assert.deepEqual(w.events.map((event) => event.name), ["realm.crew.created"]);
  assert.equal(w.events[0]?.sessionId, result.crew.crewId);
});

void test("E13: with the crews policy off, create and handoff are refused with the policy as the cause, and status and dissolve still answer", async (t) => {
  const w = world(t);
  const on = w.service();
  const { crewId, token } = created(w, on);
  const off = w.service({ policy: { enabled: false, maxMembers: 3 } });
  assert.deepEqual(await failureOf(() => off.create(members(w, [0, 1]))), { code: "CREW_REFUSED", causeCode: "POLICY_DENIED" });
  assert.deepEqual(await failureOf(() => off.handoff(crewId, token)), { code: "CREW_REFUSED", causeCode: "POLICY_DENIED" });
  assert.equal((off.status(crewId) as CrewView).crewId, crewId);
  assert.deepEqual(off.dissolve(crewId).released, [sessionOf(w, 0)]);
  const bare = world(t);
  assert.equal(codeOnly(await failureOf(() => bare.service({ policy: { enabled: true, maxMembers: 3 }, leasePolicy: { ...LEASE_POLICY, mode: "off" } }).create(members(bare, [0, 1])))), "CREW_REFUSED", "crews need the lease fence");
});

void test("E13: a crew whose members would share a host path is refused, and nothing is leased or written", async (t) => {
  const w = world(t);
  const service = w.service();
  const nested = join(w.roots[0] ?? "", "inner");
  mkdirSync(nested);
  const refused: readonly [string, { readonly role: string; readonly workspaceRoot: string }[], ErrorCode][] = [
    ["the same directory twice", [{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "build", workspaceRoot: w.roots[0] ?? "" }], "SANDBOX_NAME_IN_USE"],
    ["the same directory through a link", [{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "build", workspaceRoot: linkTo(w, 0) }], "SANDBOX_NAME_IN_USE"],
    ["a workspace inside another", [{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "build", workspaceRoot: nested }], "PATH_ESCAPE"],
    ["a workspace that contains another", [{ role: "plan", workspaceRoot: nested }, { role: "build", workspaceRoot: w.roots[0] ?? "" }], "PATH_ESCAPE"],
  ];
  for (const [name, input, cause] of refused) {
    assert.deepEqual(await failureOf(() => service.create(input)), { code: "CREW_REFUSED", causeCode: cause }, name);
  }
  assert.equal(existsSync(join(w.state, "crews")), false, "no record was written");
  assert.equal(existsSync(join(w.state, "leases")), false, "no lease was taken");
  // A sibling that only shares a name prefix is not shared.
  const sibling = join(w.base, "ws0-sibling");
  mkdirSync(sibling);
  assert.equal(service.create([{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "build", workspaceRoot: sibling }]).crew.status, "active");
});

function linkTo(w: World, slot: number): string {
  const link = join(w.base, `link-to-ws${String(slot)}`);
  symlinkSync(w.roots[slot] ?? "", link);
  return link;
}

void test("E13: a member is in at most one active crew, and is free again once its crew is dissolved", async (t) => {
  const w = world(t, 4);
  const service = w.service();
  const first = created(w, service, [0, 1]);
  assert.deepEqual(await failureOf(() => service.create(members(w, [1, 2]))), { code: "CREW_REFUSED", causeCode: "SANDBOX_NAME_IN_USE" });
  service.dissolve(first.crewId);
  assert.equal(service.create(members(w, [1, 2])).crew.status, "active");
});

void test("E13: member counts and shapes: fewer than two, more than the policy allows, a duplicate role and a bad role are refused", async (t) => {
  const w = world(t, 4);
  const service = w.service();
  assert.equal(codeOnly(await failureOf(() => service.create(members(w, [0])))), "SCHEMA_INVALID");
  assert.deepEqual(await failureOf(() => service.create(members(w, [0, 1, 2, 3]))), { code: "CREW_REFUSED", causeCode: "POLICY_DENIED" });
  assert.equal(codeOnly(await failureOf(() => service.create([{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "plan", workspaceRoot: w.roots[1] ?? "" }]))), "SCHEMA_INVALID");
  assert.equal(codeOnly(await failureOf(() => service.create([{ role: "plan", workspaceRoot: w.roots[0] ?? "" }, { role: "no spaces", workspaceRoot: w.roots[1] ?? "" }]))), "SCHEMA_INVALID");
  assert.equal(existsSync(join(w.state, "crews")), false);
});

void test("E13: a crew the cap cannot admit is refused with the admission refusal, and it takes no lease and writes no record", async (t) => {
  const w = world(t);
  const refusal = makeRealmError("POLICY_DENIED");
  const service = w.service({
    ports: {
      resolve: (root) => {
        const pinned = bindRoot(root);
        const sessionId = sessionIdOfWorkspace(pinned.realPath);
        return { sessionId, workspaceRoot: pinned.realPath, entry: workspaceEntryOf(pinned, sessionId) };
      },
      isRunning: () => false,
      admit: (sessionIds) => {
        assert.deepEqual([...sessionIds], w.sessions, "every member is offered to the ledger");
        throw refusal;
      },
      withSessions: (_ids, work) => work(),
    },
  });
  assert.equal(codeOnly(await failureOf(() => service.create(members(w, [0, 1, 2])))), "POLICY_DENIED");
  assert.equal(existsSync(join(w.state, "crews")), false);
  assert.equal(existsSync(join(w.state, "leases")), false);
});

void test("E13: a first member whose session another driver leases refuses the crew and leaves nothing behind", async (t) => {
  const w = world(t);
  w.leases().acquire(sessionOf(w, 0), "driver-x", LEASE_POLICY);
  const service = w.service();
  assert.equal(codeOnly(await failureOf(() => service.create(members(w, [0, 1])))), "LEASE_HELD");
  assert.equal(existsSync(join(w.state, "crews")), false);
});

void test("E13: a crew record that cannot be read refuses a new crew rather than guessing its members are free", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId } = created(w, service, [0, 1]);
  writeFileSync(join(w.state, "crews", `${crewId}.crew.json`), "{ corrupt");
  assert.equal(codeOnly(await failureOf(() => service.create(members(w, [1, 2])))), "SCHEMA_INVALID");
  assert.equal(codeOnly(await failureOf(() => service.status(crewId))), "SCHEMA_INVALID");
  assert.deepEqual((service.status() as { readonly unreadable: readonly string[] }).unreadable, [crewId], "a listing names the record it could not read");
});

// ---- the handoff -----------------------------------------------------------------------------------------------------

void test("E13: a handoff moves exactly the snapshot to the next member, issues a greater token, fences the old holder and verifies", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token: tokenA } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  populateStale(w.roots[1] ?? "");
  const before = treeOf(w.roots[0] ?? "");
  const plan = w.roots[0] ?? "";
  const build = w.roots[1] ?? "";

  const outcome = await service.handoff(crewId, tokenA);
  assert.deepEqual(outcome.warnings, []);
  // Byte-identical content, and a copy: nothing was linked or mounted.
  assert.deepEqual(treeOf(build), before, "the next member holds exactly the holder's snapshot, and the stale content is gone");
  assert.deepEqual(treeOf(plan), before, "the holder's own workspace is untouched");
  assert.equal(lstatSync(build).isSymbolicLink(), false);
  assert.notEqual(statSync(join(build, "src/main.ts")).ino, statSync(join(plan, "src/main.ts")).ino, "a file of the next member is a copy, not a link");
  assert.equal(statSync(join(build, "src/main.ts")).nlink, 1);
  put(plan, "src/main.ts", "changed after the handoff\n");
  assert.equal(readFileSync(join(build, "src/main.ts"), "utf8"), "export const answer = 42;\n", "writing the old workspace never reaches the new one");

  // The tokens: strictly greater, the old holder refused, the new holder admitted.
  assert.ok(outcome.grant.token > tokenA, "the new token is greater than the old one");
  assert.equal(outcome.receipt.fromToken, tokenA);
  assert.equal(outcome.receipt.toToken, outcome.grant.token);
  const leases = w.leases();
  assert.equal(codeOnly(await failureOf(() => { leases.check(sessionOf(w, 0), tokenA); })), "LEASE_STALE_TOKEN", "the old holder's write is rejected");
  assert.equal(codeOnly(await failureOf(() => { leases.check(sessionOf(w, 0), undefined); })), "SESSION_FENCED", "and so is a tokenless one");
  assert.equal(await failureOf(() => { leases.check(sessionOf(w, 1), outcome.grant.token); }), undefined, "the new holder's write is admitted");
  assert.equal(outcome.grant.holder, `crew:${crewId}:build`);

  // The receipt verifies, binds the facts, and a tampered one is refused.
  assert.equal(verifyHandoffReceipt(outcome.receipt, { crewId }).accepted, true);
  assert.equal(verifyHandoffReceipt({ ...outcome.receipt, toToken: outcome.receipt.toToken + 1 }).reason, "digest-mismatch");
  assert.equal(verifyHandoffReceipt({ ...outcome.receipt, snapshotDigest: "0".repeat(64) }).reason, "digest-mismatch");
  assert.equal(outcome.receipt.fromSessionId, sessionOf(w, 0));
  assert.equal(outcome.receipt.toSessionId, sessionOf(w, 1));

  // The snapshot is in the holder's lineage with the crew id and the handoff id, and the next member's lineage adopted and restored it.
  const node = new LineageStore(w.state, sessionOf(w, 0)).list().find((entry) => entry.label === outcome.receipt.handoffId);
  assert.equal(node?.phase, crewId);
  assert.equal(node.id, outcome.receipt.snapshotNodeId);
  assert.equal(node.contentDigest, outcome.receipt.snapshotDigest);
  assert.equal(node.checkpointId, outcome.receipt.snapshotCheckpointId);
  const kinds = new LineageStore(w.state, sessionOf(w, 1)).list().map((entry) => entry.kind);
  assert.deepEqual(kinds, ["boundary", "adopted", "restore"]);
  assert.equal(new LineageStore(w.state, sessionOf(w, 1)).verify().ok, true);
  assert.equal(new LineageStore(w.state, sessionOf(w, 0)).verify().ok, true);

  // The crew moved on, the history holds the receipt, and the pair is in the holder's audit chain.
  const view = service.status(crewId) as CrewView;
  assert.equal(view.holder.role, "build");
  assert.deepEqual(view.handoffs.map((entry) => entry.receiptDigest), [outcome.receipt.digest]);
  const audit = readFileSync(join(w.state, "audit", `${sessionOf(w, 0)}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["tool"] === "crew.handoff");
  assert.deepEqual(audit.map((line) => [line["phase"], line["outcome"], line["correlationId"]]), [
    ["admission", "ok", outcome.receipt.handoffId],
    ["result", "ok", outcome.receipt.handoffId],
  ]);
  assert.equal(audit[1]?.["sha256"], outcome.receipt.digest);

  // The event carries the receipt's digest and no credential.
  const event = w.events.find((entry) => entry.name === "realm.crew.handoff.completed");
  assert.equal(event?.sessionId, crewId);
  assert.equal(event.correlationId, outcome.receipt.handoffId);
  assert.equal(event.payload["receiptDigest"], outcome.receipt.digest);
  assert.equal(JSON.stringify(event.payload).includes("oken"), false, "no token is emitted");
  assert.deepEqual(w.locked.at(-1), [sessionOf(w, 0), sessionOf(w, 1)], "both sessions were held for the handoff");
});

void test("E13: tokens keep growing along the pipeline, the old token cannot be replayed, and the last member has nobody to hand off to", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token: t1 } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  const first = await service.handoff(crewId, t1);
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, t1))), "LEASE_STALE_TOKEN", "the previous holder's token cannot be replayed");
  put(w.roots[1] ?? "", "build/out.txt", "built\n");
  const second = await service.handoff(crewId, first.grant.token);
  assert.ok(first.grant.token > t1 && second.grant.token > first.grant.token, "strictly increasing across the crew");
  assert.deepEqual(treeOf(w.roots[2] ?? ""), treeOf(w.roots[1] ?? ""), "the second handoff moved the build output");
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, second.grant.token))), "CREW_REFUSED", "the last member has no next member");
  assert.equal((service.status(crewId) as CrewView).handoffs.length, 2);
});

void test("E13: a handoff presented with a stale, fenced, expired or foreign token is refused and nothing is copied", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  populateStale(w.roots[1] ?? "");
  const buildBefore = treeOf(w.roots[1] ?? "");
  const nothingCopied = (): void => {
    assert.deepEqual(treeOf(w.roots[1] ?? ""), buildBefore, "the next member's workspace is untouched");
    assert.equal(existsSync(checkpointSessionDirOf(w.state, sessionOf(w, 1))), false, "no checkpoint was imported or taken for the next member");
    assert.equal(existsSync(checkpointSessionDirOf(w.state, sessionOf(w, 0))), false, "no snapshot was taken of the holder");
    assert.equal(holderToken(w, 1), undefined, "the next member holds no lease");
    assert.equal(holderToken(w, 0), token, "the holder is still the holder");
  };

  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, token + 1))), "LEASE_STALE_TOKEN", "a token that was never issued");
  nothingCopied();
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, 1_000))), "LEASE_STALE_TOKEN");
  nothingCopied();

  // A live lease of another label is not the crew's: the holder was replaced by a driver outside the crew.
  const leases = w.leases();
  leases.release(sessionOf(w, 0), `crew:${crewId}:plan`, token);
  const foreign = leases.acquire(sessionOf(w, 0), "driver-x", LEASE_POLICY);
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, foreign.token))), "LEASE_STALE_TOKEN", "a token of a lease the crew does not hold");
  leases.release(sessionOf(w, 0), "driver-x", foreign.token);
  const mine = leases.acquire(sessionOf(w, 0), `crew:${crewId}:plan`, LEASE_POLICY);

  // An expired lease is not revived by the handoff.
  w.now += LEASE_POLICY.ttlMs + 1;
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, mine.token))), "LEASE_STALE_TOKEN", "an expired lease");
  w.now = START;
  // Back inside its ttl the lease is live again, and a live lease is held whoever asks (FF-L-2): release it to take a new token.
  leases.release(sessionOf(w, 0), `crew:${crewId}:plan`, mine.token);
  const fresh = leases.acquire(sessionOf(w, 0), `crew:${crewId}:plan`, LEASE_POLICY);

  // A fenced lease is refused too.
  leases.fence(sessionOf(w, 0));
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, fresh.token))), "LEASE_STALE_TOKEN", "a fenced lease");
  assert.equal(existsSync(checkpointSessionDirOf(w.state, sessionOf(w, 1))), false);
  assert.deepEqual(treeOf(w.roots[1] ?? ""), buildBefore);
  assert.equal(w.events.some((event) => event.name === "realm.crew.handoff.completed"), false);
});

void test("E13: a handoff refuses while a member sandbox is running or another driver leases the next member, and copies nothing", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  const buildBefore = treeOf(w.roots[1] ?? "");
  w.running.add(sessionOf(w, 0));
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, token))), "LOCK_CONFLICT", "the holder's sandbox must be stopped");
  w.running.clear();
  w.running.add(sessionOf(w, 1));
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, token))), "LOCK_CONFLICT", "and so must the next member's");
  w.running.clear();
  const rival = w.leases().acquire(sessionOf(w, 1), "driver-x", LEASE_POLICY);
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, token))), "LEASE_HELD", "the next member's lease is another driver's");
  assert.equal(holderToken(w, 1), rival.token, "the rival keeps its lease");
  assert.deepEqual(treeOf(w.roots[1] ?? ""), buildBefore);
  assert.equal(existsSync(checkpointSessionDirOf(w.state, sessionOf(w, 0))), false);
  assert.equal(holderToken(w, 0), token);
  // Every refusal is one audit line, never an admission.
  const lines = readFileSync(join(w.state, "audit", `${sessionOf(w, 0)}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["tool"] === "crew.handoff");
  assert.deepEqual(lines.map((line) => [line["tool"], line["phase"], line["outcome"]]), [
    ["crew.handoff", "result", "LOCK_CONFLICT"],
    ["crew.handoff", "result", "LOCK_CONFLICT"],
    ["crew.handoff", "result", "LEASE_HELD"],
  ]);
});

// ---- failure at each step --------------------------------------------------------------------------------------------

interface Injected {
  readonly name: string;
  readonly extra: (w: World) => Partial<CrewServiceOptions>;
  readonly expected: ErrorCode;
  readonly cause: ErrorCode;
}

class DenyAcquire extends LeaseStore {
  readonly #deny: string;
  constructor(stateDir: string, clock: () => Date, deny: string) {
    super(stateDir, clock);
    this.#deny = deny;
  }
  override acquire(sessionId: string, holder: string, policy: LeasePolicy, above?: number): LeaseGrant {
    if (sessionId === this.#deny) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    return super.acquire(sessionId, holder, policy, above);
  }
}

class FenceFails extends LeaseStore {
  override fence(): never {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
}

class WriteFailsWhenArmed extends CrewStore {
  armed = false;
  override write(record: Parameters<CrewStore["write"]>[0], expectedPriorSha256: string | null): void {
    if (this.armed) {
      throw makeRealmError("WRITE_NOT_ATOMIC");
    }
    super.write(record, expectedPriorSha256);
  }
}

const INJECTIONS: readonly Injected[] = [
  {
    name: "the holder's snapshot",
    extra: () => ({ ops: { snapshot: () => Promise.reject(makeRealmError("WRITE_NOT_ATOMIC")) } }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "WRITE_NOT_ATOMIC",
  },
  {
    name: "the next member's prior snapshot",
    extra: () => {
      let calls = 0;
      return {
        ops: {
          snapshot: (request) => {
            calls += 1;
            return calls === 2 ? Promise.reject(makeRealmError("LOCK_CONFLICT")) : takeBoundarySnapshot(request);
          },
        },
      };
    },
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "LOCK_CONFLICT",
  },
  {
    name: "the import",
    extra: () => ({ ops: { importCheckpoint: () => Promise.reject(makeRealmError("SCHEMA_INVALID")) } }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "SCHEMA_INVALID",
  },
  {
    name: "the restore, part way through the move",
    extra: () => ({
      ops: {
        restore: (request) =>
          restoreRecorded({
            ...request,
            beforeMove: () => {
              throw makeRealmError("WRITE_NOT_ATOMIC");
            },
          }),
      },
    }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "WRITE_NOT_ATOMIC",
  },
  {
    name: "the verification of the restored tree",
    extra: () => ({ ops: { workspaceDigest: () => Promise.resolve("0".repeat(64)) } }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "SCHEMA_INVALID",
  },
  {
    name: "the next member's lease acquire",
    extra: (w) => ({ leases: new DenyAcquire(w.state, () => new Date(w.now), sessionOf(w, 1)) }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "LEASE_STORE_FAILED",
  },
  {
    name: "the fence of the previous holder",
    extra: (w) => ({ leases: new FenceFails(w.state, () => new Date(w.now)) }),
    expected: "CREW_HANDOFF_ROLLED_BACK",
    cause: "LEASE_STORE_FAILED",
  },
];

for (const injected of INJECTIONS) {
  void test(`E13: a failure in ${injected.name} leaves the previous holder in charge and no orphan, and the handoff can be requested again`, async (t) => {
    const w = world(t);
    const service = w.service(injected.extra(w));
    const { crewId, token } = created(w, service);
    populatePlan(w.roots[0] ?? "");
    populateStale(w.roots[1] ?? "");
    const planBefore = treeOf(w.roots[0] ?? "");
    const buildBefore = treeOf(w.roots[1] ?? "");
    const recordBefore = readFileSync(join(w.state, "crews", `${crewId}.crew.json`), "utf8");

    assert.deepEqual(await failureOf(() => service.handoff(crewId, token)), { code: injected.expected, causeCode: injected.cause });

    assert.deepEqual(treeOf(w.roots[1] ?? ""), buildBefore, "the next member's workspace is as it was");
    assert.deepEqual(treeOf(w.roots[0] ?? ""), planBefore, "the holder's workspace is as it was");
    assert.deepEqual(orphans(w, sessionOf(w, 1)), [], "no import, work directory or lock is left for the next member");
    assert.deepEqual(orphans(w, sessionOf(w, 0)), []);
    assert.equal(holderToken(w, 1), undefined, "the next member holds no lease");
    assert.equal(holderToken(w, 0), token, "the previous holder still holds its lease under its own token");
    assert.equal(await failureOf(() => { w.leases().check(sessionOf(w, 0), token); }), undefined, "and its writes are still admitted");
    assert.equal(readFileSync(join(w.state, "crews", `${crewId}.crew.json`), "utf8"), recordBefore, "the crew record is unchanged");
    assert.equal(w.events.some((event) => event.name === "realm.crew.handoff.completed"), false);
    const failed = w.events.find((event) => event.name === "realm.crew.handoff.failed");
    assert.equal(failed?.payload["rolledBack"], true);
    assert.equal(failed.payload["code"], injected.cause);
    assert.equal(new LineageStore(w.state, sessionOf(w, 1)).verify().ok, true, "the next member's lineage still verifies");

    // Nothing is half done: a clean service completes the same handoff from the same state.
    const retry = await w.service().handoff(crewId, token);
    assert.deepEqual(treeOf(w.roots[1] ?? ""), planBefore);
    assert.ok(retry.grant.token > token);
  });
}

void test("E13: a failure of the crew record write after the next member's lease is taken releases that lease and restores the workspace", async (t) => {
  const w = world(t);
  const store = new WriteFailsWhenArmed(w.state);
  const service = w.service({ store });
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  populateStale(w.roots[1] ?? "");
  const buildBefore = treeOf(w.roots[1] ?? "");
  store.armed = true;
  assert.deepEqual(await failureOf(() => service.handoff(crewId, token)), { code: "CREW_HANDOFF_ROLLED_BACK", causeCode: "WRITE_NOT_ATOMIC" });
  assert.deepEqual(treeOf(w.roots[1] ?? ""), buildBefore);
  assert.equal(holderToken(w, 1), undefined, "the lease taken for the next member was released");
  assert.equal(holderToken(w, 0), token);
  assert.deepEqual(orphans(w, sessionOf(w, 1)), []);
});

void test("E13: when an undo step also fails the error says so, the previous holder is still in charge and the other undo steps still ran", async (t) => {
  const w = world(t);
  let restores = 0;
  const service = w.service({
    leases: new DenyAcquire(w.state, () => new Date(w.now), sessionOf(w, 1)),
    ops: {
      restore: (request) => {
        restores += 1;
        return restores === 1 ? restoreRecorded(request) : Promise.reject(makeRealmError("WRITE_NOT_ATOMIC"));
      },
    },
  });
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  assert.deepEqual(await failureOf(() => service.handoff(crewId, token)), { code: "CREW_ROLLBACK_FAILED", causeCode: "LEASE_STORE_FAILED" });
  assert.equal(holderToken(w, 0), token, "the previous holder is in charge whatever the undo did");
  assert.equal(holderToken(w, 1), undefined);
  assert.deepEqual(orphans(w, sessionOf(w, 1)), [], "the import was still removed after the workspace undo failed");
  assert.equal((service.status(crewId) as CrewView).holder.role, "plan");
  assert.equal(w.events.find((event) => event.name === "realm.crew.handoff.failed")?.payload["rolledBack"], false);
});

// ---- concurrency -----------------------------------------------------------------------------------------------------

void test("E13: two handoffs of one crew at once run one and refuse the other, so a session never has two holders", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  const settled = await Promise.allSettled([service.handoff(crewId, token), service.handoff(crewId, token)]);
  const done = settled.filter((entry): entry is PromiseFulfilledResult<HandoffOutcome> => entry.status === "fulfilled");
  const refused = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
  assert.equal(done.length, 1);
  assert.equal(refused.length, 1);
  assert.equal((refused[0]?.reason as RealmError).code, "LOCK_CONFLICT");
  assert.equal((service.status(crewId) as CrewView).handoffs.length, 1);
  const held = [0, 1, 2].filter((slot) => holderToken(w, slot) !== undefined);
  assert.deepEqual(held, [1], "exactly one member holds a live lease");
  assert.equal(await failureOf(() => service.dissolve(crewId)), undefined, "a dissolve is allowed once the handoff has finished");
});

void test("E13: a dissolve while the crew's handoff runs is refused", async (t) => {
  const w = world(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = w.service({ ops: { snapshot: async (request) => { await gate; return takeBoundarySnapshot(request); } } });
  const { crewId, token } = created(w, service);
  const running = service.handoff(crewId, token);
  assert.equal(codeOnly(await failureOf(() => service.dissolve(crewId))), "LOCK_CONFLICT");
  release();
  await running;
  assert.equal(service.dissolve(crewId).crewId, crewId);
});

void test("E13: two crews hand off at once without touching each other's sessions", async (t) => {
  const w = world(t, 4);
  const service = w.service();
  const one = created(w, service, [0, 1]);
  const two = created(w, service, [2, 3]);
  populatePlan(w.roots[0] ?? "");
  put(w.roots[2] ?? "", "other/crew.txt", "the other crew\n");
  const [first, second] = await Promise.all([service.handoff(one.crewId, one.token), service.handoff(two.crewId, two.token)]);
  assert.deepEqual(treeOf(w.roots[1] ?? ""), treeOf(w.roots[0] ?? ""));
  assert.deepEqual(treeOf(w.roots[3] ?? ""), treeOf(w.roots[2] ?? ""));
  assert.notDeepEqual(treeOf(w.roots[1] ?? ""), treeOf(w.roots[3] ?? ""));
  const holders = [0, 1, 2, 3].map((slot) => w.leases().read(sessionOf(w, slot))?.lease?.holder);
  assert.deepEqual(holders, [`crew:${one.crewId}:plan`, `crew:${one.crewId}:build`, `crew:${two.crewId}:review`, `crew:${two.crewId}:ship`], "every session's lease is under its own crew's label");
  const live = [0, 1, 2, 3].filter((slot) => holderToken(w, slot) !== undefined);
  assert.deepEqual(live, [1, 3], "each crew has exactly one holder");
  assert.notEqual(first.receipt.handoffId, second.receipt.handoffId);
  assert.equal(first.receipt.crewId, one.crewId);
  assert.equal(second.receipt.crewId, two.crewId);
});

// ---- dissolve --------------------------------------------------------------------------------------------------------

void test("E13: dissolve ends every lease the crew holds, keeps the record and the snapshots, and refuses further handoffs", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service);
  populatePlan(w.roots[0] ?? "");
  const outcome = await service.handoff(crewId, token);
  const keptA = checkpointNames(w, sessionOf(w, 0));
  const keptB = checkpointNames(w, sessionOf(w, 1));
  assert.ok(keptA.some((name) => name.startsWith("bnd-")), "the holder's snapshot exists before the dissolve");
  assert.ok(keptB.includes(outcome.receipt.handoffId), "the import exists before the dissolve");

  const result = service.dissolve(crewId);
  assert.deepEqual([...result.released].sort(), [sessionOf(w, 0), sessionOf(w, 1)].sort(), "the fenced lease of the old holder and the live lease of the new one are both ended");
  assert.equal(w.leases().read(sessionOf(w, 0))?.lease, null);
  assert.equal(w.leases().read(sessionOf(w, 1))?.lease, null);
  assert.deepEqual(checkpointNames(w, sessionOf(w, 0)), keptA, "snapshots are kept");
  assert.deepEqual(checkpointNames(w, sessionOf(w, 1)), keptB);
  const view = service.status(crewId) as CrewView;
  assert.equal(view.status, "dissolved");
  assert.equal(view.handoffs.length, 1, "the history is kept");
  assert.equal(typeof view.dissolvedAt, "string");
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, outcome.grant.token))), "CREW_REFUSED");
  assert.deepEqual(service.dissolve(crewId).released, [], "a second dissolve is a no-op");
  assert.equal(w.events.filter((event) => event.name === "realm.crew.dissolved").length, 1, "a dissolve that changed nothing reports nothing");
  // The tokens never go back: a lease taken afterwards is greater than every token the crew issued.
  assert.ok(w.leases().acquire(sessionOf(w, 1), "driver-z", LEASE_POLICY).token > outcome.grant.token);
});

void test("E13: dissolve leaves a lease that is not the crew's alone, and an unknown crew is refused", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service, [0, 1]);
  w.leases().release(sessionOf(w, 0), `crew:${crewId}:plan`, token);
  const driver = w.leases().acquire(sessionOf(w, 0), "driver-x", LEASE_POLICY);
  assert.deepEqual(service.dissolve(crewId).released, [], "a lease under another label is not the crew's to end");
  assert.equal(holderToken(w, 0), driver.token);
  assert.equal(codeOnly(await failureOf(() => service.dissolve("crew-ffffffffffff"))), "CREW_REFUSED");
  assert.equal(codeOnly(await failureOf(() => service.handoff("crew-ffffffffffff", 1))), "CREW_REFUSED");
  assert.equal(codeOnly(await failureOf(() => service.status("crew-ffffffffffff"))), "CREW_REFUSED");
  assert.equal(codeOnly(await failureOf(() => service.status("not-a-crew"))), "SCHEMA_INVALID");
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, 0))), "SCHEMA_INVALID");
});

void test("E13: status lists every crew with its members' lease state and whether each sandbox is running", (t) => {
  const w = world(t, 4);
  const service = w.service();
  const one = created(w, service, [0, 1]);
  created(w, service, [2, 3]);
  w.running.add(sessionOf(w, 1));
  const listing = service.status() as { readonly crews: readonly CrewView[]; readonly unreadable: readonly string[] };
  assert.equal(listing.crews.length, 2);
  assert.deepEqual(listing.unreadable, []);
  const view = listing.crews.find((crew) => crew.crewId === one.crewId);
  assert.deepEqual(view?.members.map((member) => [member.role, member.lease, member.running]), [["plan", "held", false], ["build", "free", true]]);
});

void test("E13: a crew record that cannot be written when the crew is created releases the first member's lease again", async (t) => {
  const w = world(t);
  const store = new WriteFailsWhenArmed(w.state);
  store.armed = true;
  const service = w.service({ store });
  assert.deepEqual(await failureOf(() => service.create(members(w, [0, 1]))), { code: "WRITE_NOT_ATOMIC", causeCode: undefined });
  assert.equal(holderToken(w, 0), undefined, "no lease is left behind by a crew that was never recorded");
  assert.equal(new CrewStore(w.state).list().records.length, 0);
});

void test("E13: a crew whose history is full is refused a further handoff before anything is copied", async (t) => {
  const w = world(t);
  const service = w.service();
  const { crewId, token } = created(w, service);
  const store = new CrewStore(w.state);
  const { record, sha256 } = store.load(crewId);
  assert.ok(record !== null);
  const history = Array.from({ length: MAX_CREW_HANDOFFS }, (_, index) =>
    issueHandoffReceipt({
      crewId,
      handoffId: `hnd-${(index + 1).toString(16).padStart(12, "0")}`,
      fromSessionId: sessionOf(w, 0),
      fromRole: "plan",
      toSessionId: sessionOf(w, 1),
      toRole: "build",
      snapshotCheckpointId: "bnd-0123456789abcdef01234567",
      snapshotNodeId: "n-1",
      snapshotDigest: "d".repeat(64),
      fromToken: token,
      toToken: token + 1 + index,
      issuedAt: "2026-12-01T00:00:00.000Z",
    }),
  );
  store.write({ ...record, fence: token + MAX_CREW_HANDOFFS, handoffs: history }, sha256);
  populatePlan(w.roots[0] ?? "");
  assert.equal(codeOnly(await failureOf(() => service.handoff(crewId, token))), "CREW_REFUSED");
  assert.equal(existsSync(checkpointSessionDirOf(w.state, sessionOf(w, 0))), false);
  assert.equal(holderToken(w, 0), token);
});
