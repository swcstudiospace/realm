// The daemon's wiring of the loop-crew service (Realm 20, E13): the strict parse of the `crew` frame, the capacity check over the
// admission ledger (member sandboxes count against the one cap and the check holds no slot), the policy roots, and the session
// locks a handoff holds. The checkpoint library, the lease store and the crew store are the real ones.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type Policy } from "../../src/contract/validate.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { AdmissionLedger } from "../../src/daemon/admission.js";
import { SessionAccessLocks } from "../../src/daemon/method-locks.js";
import { createDaemonCrews, runCrewRequest, type CrewControlResult, type DaemonCrewsDeps } from "../../src/daemon/crew-host.js";
import { resolveSelection, SessionRegistry, withSessionLock } from "../../src/daemon/sessions.js";
import { bindRoot } from "../../src/fs/root.js";
import { nullLogger } from "../../src/observe/logger.js";
import { resolveQuotaLimits } from "../../src/quotas/quotas.js";
import { CrewStore } from "../../src/session/crew-store.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";

type Emitted = Parameters<DaemonCrewsDeps["events"]["emit"]>[0];

interface Rig {
  readonly state: string;
  readonly roots: readonly string[];
  readonly sessions: readonly string[];
  readonly events: Emitted[];
  readonly ledger: AdmissionLedger;
  readonly service: ReturnType<typeof createDaemonCrews>;
  readonly access: SessionAccessLocks;
}

function rig(t: TestContext, options: { readonly maxSessions?: number; readonly recorded?: () => readonly string[]; readonly crews?: Record<string, unknown> } = {}): Rig {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-host-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const parent = join(base, "roots");
  const roots = ["a", "b", "c"].map((name) => join(parent, name));
  for (const root of roots) {
    mkdirSync(root, { recursive: true });
  }
  const state = join(base, "state");
  mkdirSync(state, { mode: 0o700 });
  const validated = validate("policy", { workspaceRoots: [parent], crews: options.crews ?? { enabled: true, maxMembers: 3 } });
  assert.ok(validated.ok);
  const policy: Policy = validated.value;
  const ceiling = bindRoot(parent);
  const registry = new SessionRegistry();
  const ledger = new AdmissionLedger({ maxSessions: options.maxSessions ?? 10, recordedIds: options.recorded ?? (() => []) });
  const access = new SessionAccessLocks();
  const events: Emitted[] = [];
  const service = createDaemonCrews({
    stateDir: state,
    policy,
    clock: () => new Date("2026-12-01T00:00:00.000Z"),
    logger: nullLogger,
    events: { emit: (event) => { events.push(event); } },
    quota: resolveQuotaLimits({}),
    registry,
    access,
    ledger,
    store: new CrewStore(state),
    resolveTarget: (selection) => resolveSelection({ selection, policy, ceiling, registry }),
  });
  return { state, roots, sessions: roots.map((root) => sessionIdOfWorkspace(root)), events, ledger, service, access };
}

function memberParams(r: Rig, slots: readonly number[]): { readonly op: "create"; readonly members: readonly { readonly role: string; readonly workspaceRoot: string }[] } {
  const roles = ["plan", "build", "review"];
  return { op: "create", members: slots.map((slot) => ({ role: roles[slot] ?? "x", workspaceRoot: r.roots[slot] ?? "" })) };
}

async function codeOf(work: Promise<unknown>): Promise<ErrorCode | undefined> {
  try {
    await work;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, `a typed catalogue error, got ${String(error)}`);
    return error.code;
  }
  return undefined;
}

function created(result: CrewControlResult): { readonly crewId: string; readonly token: number } {
  assert.equal(result.op, "create");
  return { crewId: result.crew.crewId, token: result.grant.token };
}

void test("E13: a crew the cap cannot admit is refused with the ledger's capacity error, and the check holds no slot either way", async (t) => {
  const r = rig(t, { maxSessions: 2 });
  assert.equal(await codeOf(runCrewRequest(r.service, memberParams(r, [0, 1, 2]))), "POLICY_DENIED", "three members under a cap of two");
  assert.equal(r.ledger.reservedCount(), 0, "the refused check released what it reserved");
  assert.equal(r.ledger.committedCount(), 0);
  const ok = await runCrewRequest(r.service, memberParams(r, [0, 1]));
  assert.equal(ok.op, "create");
  assert.equal(r.ledger.reservedCount(), 0, "a crew that fits holds no slot: a member holds one when its sandbox exists");
  assert.equal(r.ledger.committedCount(), 0);
});

void test("E13: the sandboxes already in the cap count against a crew, and a member that is already counted is counted once", async (t) => {
  const elsewhere = "p-somebody-else";
  const crowded = rig(t, { maxSessions: 3, recorded: () => [elsewhere] });
  assert.equal(await codeOf(runCrewRequest(crowded.service, memberParams(crowded, [0, 1, 2]))), "POLICY_DENIED", "one other sandbox plus three members under a cap of three");
  assert.equal(crowded.ledger.committedCount(), 1);
  const known: string[] = [];
  const counted = rig(t, { maxSessions: 3, recorded: () => known });
  known.push(counted.sessions[0] ?? "");
  assert.equal((await runCrewRequest(counted.service, memberParams(counted, [0, 1, 2]))).op, "create", "a member already counted is not counted twice: it and two new members fill a cap of three");
});

void test("E13: a workspace outside the policy roots is refused as policy, and an unknown crew is a crew refusal", async (t) => {
  const r = rig(t);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-outside-")));
  t.after(() => {
    rmSync(outside, { recursive: true, force: true });
  });
  assert.equal(await codeOf(runCrewRequest(r.service, { op: "create", members: [{ role: "plan", workspaceRoot: r.roots[0] }, { role: "build", workspaceRoot: outside }] })), "POLICY_DENIED");
  assert.equal(await codeOf(runCrewRequest(r.service, { op: "dissolve", crewId: "crew-ffffffffffff" })), "CREW_REFUSED");
});

void test("E13: the crews policy off refuses create and handoff, the default policy being off", async (t) => {
  const off = rig(t, { crews: { enabled: false } });
  assert.equal(await codeOf(runCrewRequest(off.service, memberParams(off, [0, 1]))), "CREW_REFUSED");
  const absent = rig(t, { crews: {} });
  assert.equal(await codeOf(runCrewRequest(absent.service, memberParams(absent, [0, 1]))), "CREW_REFUSED", "enabled defaults to false");
  const sized = rig(t, { crews: { enabled: true, maxMembers: 2 } });
  assert.equal(await codeOf(runCrewRequest(sized.service, memberParams(sized, [0, 1, 2]))), "CREW_REFUSED", "maxMembers bounds the crew");
});

void test("E13: the crew frame accepts exactly its closed key sets and refuses everything else", async (t) => {
  const r = rig(t);
  const crewId = "crew-0123456789ab";
  const member = { role: "plan", workspaceRoot: r.roots[0] };
  const refused: readonly unknown[] = [
    null,
    "create",
    [],
    {},
    { op: "frobnicate" },
    { op: "create" },
    { op: "create", members: "plan" },
    { op: "create", members: [member], extra: 1 },
    { op: "create", members: [{ ...member, extra: 1 }] },
    { op: "create", members: [{ role: "no spaces", workspaceRoot: r.roots[0] }] },
    { op: "create", members: [{ role: "plan", workspaceRoot: "relative/path" }] },
    { op: "create", members: [{ role: "plan" }] },
    { op: "status", crewId: "nope" },
    { op: "status", extra: 1 },
    { op: "handoff", crewId },
    { op: "handoff", crewId, token: 0 },
    { op: "handoff", crewId, token: "7" },
    { op: "handoff", crewId, token: 1.5 },
    { op: "handoff", crewId, token: 7, extra: 1 },
    { op: "dissolve" },
    { op: "dissolve", crewId, extra: 1 },
  ];
  for (const frame of refused) {
    assert.equal(await codeOf(runCrewRequest(r.service, frame)), "SCHEMA_INVALID", JSON.stringify(frame));
  }
  const listing = await runCrewRequest(r.service, { op: "status" });
  assert.deepEqual(listing, { op: "status", crews: [], unreadable: [] });
});

void test("E13: a handoff through the daemon wiring waits for the session lock of a member and then completes with a verifying receipt", async (t) => {
  const r = rig(t);
  writeFileSync(join(r.roots[0] ?? "", "work.txt"), "the plan\n");
  const { crewId, token } = created(await runCrewRequest(r.service, memberParams(r, [0, 1, 2])));
  let release: () => void = () => undefined;
  const held = withSessionLock(
    r.sessions[1] ?? "",
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    60_000,
  );
  const running = runCrewRequest(r.service, { op: "handoff", crewId, token });
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  assert.equal(readFileSync(join(r.state, "crews", `${crewId}.crew.json`), "utf8").includes('"handoffs": []'), true, "nothing moved while another request holds the next member's session");
  assert.equal(r.events.some((event) => event.name === "realm.crew.handoff.completed"), false);
  release();
  await held;
  const done = await running;
  assert.equal(done.op, "handoff");
  assert.equal(readFileSync(join(r.roots[1] ?? "", "work.txt"), "utf8"), "the plan\n");
  assert.ok(done.grant.token > token);
  assert.equal(done.receipt.crewId, crewId);
  assert.equal(r.events.filter((event) => event.name === "realm.crew.handoff.completed").length, 1);
});

void test("E13: a handoff waits for a call that is using a member's sandbox", async (t) => {
  const r = rig(t);
  writeFileSync(join(r.roots[0] ?? "", "work.txt"), "the plan\n");
  const { crewId, token } = created(await runCrewRequest(r.service, memberParams(r, [0, 1, 2])));
  let release: () => void = () => undefined;
  const held = r.access.run(
    r.sessions[1] ?? "",
    "shared",
    60_000,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const running = runCrewRequest(r.service, { op: "handoff", crewId, token });
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  assert.equal(r.events.some((event) => event.name === "realm.crew.handoff.completed"), false);
  release();
  await held;
  assert.equal((await running).op, "handoff");
});
