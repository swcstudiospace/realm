// The loop-crew service (Realm 20, E13, SPE-52108): an ordered set of members, each bound to its OWN sandbox, that pass work along a
// pipeline by handoff (the contract is src/core/crew-contract.ts, the records are src/session/crew-store.ts).
//
// Hard limits, each refused before anything changes:
//   - no shared mounts: no two members share a host path (equal or nested workspaces), and a member is in at most one active crew;
//     a handoff copies a checkpoint into the next member's workspace and never links or mounts the source;
//   - inside the cap: member sandboxes count against the daemon's one session cap, so a crew that could not all be admitted under it
//     is refused with the admission ledger's own capacity error (the cap is never changed);
//   - the crew only emits events (src/events), and never writes a Substrate path.
//
// The handoff moves the work as a checkpoint, under the holder's fencing token, in this order:
//   1. the holder presents the current token of its live lease (src/session/lease.ts); a stale, fenced, expired or foreign token is
//      refused and nothing is copied; the next member's lease must be free;
//   2. the holder's workspace is snapshotted at a phase boundary through the existing boundary path, which records the snapshot in
//      the lineage graph with the crew id (phase) and the handoff id (label);
//   3. the next member's workspace is snapshotted the same way (its prior state, the rollback point), the holder's snapshot is copied
//      into the next member's checkpoint directory and restored into its workspace through the existing restore path, and the
//      restored tree is verified against the snapshot's manifest;
//   4. only then is the next member's lease acquired, with a token greater than every token the crew has issued, the crew record is
//      committed with the next member as holder, and the previous holder's lease is fenced, so its later writes are refused.
// The previous holder stays in charge until the last write of step 4 lands: a failure at any step undoes the steps already done in
// reverse order (CREW_HANDOFF_ROLLED_BACK), and one that cannot be undone says so (CREW_ROLLBACK_FAILED). Both sandboxes must be
// stopped (the checkpoint library's rule), and a member's lease outlives the sandbox's stop and start while its crew is active (the
// lease service's retainsLease), so the holder's token is still the proof at the handoff.
//
// One handoff per crew runs at a time (a second is refused LOCK_CONFLICT), and the members' session locks are held for its whole
// run, so a session never has two holders. The service reads no environment: the member resolution, the session-lock and the
// capacity seams, the clock and the checkpoint operations arrive in its options, so the daemon and the tests drive the same code.

import { randomBytes } from "node:crypto";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import type { CrewsPolicy, LeasePolicy } from "../contract/validate.js";
import {
  crewHolderLabel,
  crewHolderPrefix,
  CREW_CONTRACT_VERSION,
  dissolvedRecord,
  holderOf,
  isCrewId,
  isCrewRole,
  issueHandoffReceipt,
  MAX_CREW_HANDOFFS,
  MIN_CREW_MEMBERS,
  newCrewRecord,
  nextMemberOf,
  recordHandoff,
  sharesHostPath,
  type CrewMember,
  type CrewRecord,
  type HandoffReceipt,
} from "../core/crew-contract.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { isFencingToken, leaseViewOf, type LeaseDisplayState, type LeaseGrant } from "../core/lease-contract.js";
import { workspaceEntriesDigest } from "../core/reset-contract.js";
import { withTimeout } from "../core/timeout.js";
import type { EventEmitter } from "../events/emitter.js";
import type { Logger } from "../observe/logger.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import { readCheckpoint, scanWorkspaceEntries, type CheckpointResult } from "./checkpoint.js";
import { importCheckpoint, removeImportedCheckpoint, type ImportRequest } from "./checkpoint-import.js";
import { restoreRecorded, takeBoundarySnapshot, type BoundaryRequest, type BoundaryResult, type RestoreRecordRequest } from "./checkpoint-lineage.js";
import { CrewStore } from "./crew-store.js";
import { LeaseStore, type MonotonicSource } from "./lease.js";
import { checkpointDirOf } from "./paths.js";
import { verifyWorkspaceEntry, type WorkspaceEntry } from "./workspace-registry.js";

// The bounds of the awaited steps of a handoff. Each mirrors the checkpoint library's own bound for the operation (three or four
// steps of its 300 s step bound, plus the quota gate, the lineage write and the reply), so the library's typed refusal arrives
// first and this bound only ever ends a step that is stuck past it.
const STEP_BOUND_MS = 300_000;
const SNAPSHOT_BOUND_MS = 3 * STEP_BOUND_MS + 120_000;
const RESTORE_BOUND_MS = 4 * STEP_BOUND_MS + 120_000;

// A member as the daemon resolves it: the session its workspace names, the workspace's canonical root and the pinned workspace
// the checkpoint operations run against.
export interface CrewMemberRef {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly entry: WorkspaceEntry;
}

// What the service needs from the daemon.
export interface CrewPorts {
  // Resolves a workspace root to its member identity, refusing a root outside the policy's workspace roots.
  readonly resolve: (workspaceRoot: string) => CrewMemberRef;
  // True while the session's sandbox exists (any state but unbound).
  readonly isRunning: (sessionId: string) => boolean;
  // Throws the admission ledger's capacity refusal when the sessions would not all be admitted at once under the cap; holds nothing.
  readonly admit: (sessionIds: readonly string[]) => void;
  // Runs work while holding the in-process session locks of the sessions (the daemon's withSessionLock), in a fixed order.
  readonly withSessions: <T>(sessionIds: readonly string[], work: () => Promise<T>) => Promise<T>;
}

// The checkpoint operations a handoff performs. Production passes the library's; a test replaces one to inject a failure.
export interface CrewOps {
  readonly snapshot: (request: BoundaryRequest) => Promise<BoundaryResult>;
  readonly importCheckpoint: (request: ImportRequest) => Promise<string>;
  readonly removeImport: (stateRoot: string, sessionId: string, importId: string) => Promise<void>;
  readonly restore: (request: RestoreRecordRequest) => Promise<CheckpointResult>;
  // The content digest of a workspace as a snapshot would record it.
  readonly workspaceDigest: (entry: WorkspaceEntry) => Promise<string>;
}

const PRODUCTION_OPS: CrewOps = {
  snapshot: takeBoundarySnapshot,
  importCheckpoint,
  removeImport: removeImportedCheckpoint,
  restore: restoreRecorded,
  workspaceDigest: async (entry) => workspaceEntriesDigest(await scanWorkspaceEntries(verifyWorkspaceEntry(entry))),
};

export interface CrewServiceOptions {
  readonly stateRoot: string;
  readonly policy: CrewsPolicy;
  readonly leasePolicy: LeasePolicy;
  readonly clock: () => Date;
  // The monotonic source the lease store measures expiry on (see LeaseServiceOptions.monotonic); absent, the wall clock.
  readonly leaseMonotonic?: MonotonicSource;
  readonly logger: Logger;
  readonly ports: CrewPorts;
  // The quota caps the boundary snapshots are held to, as a CLI checkpoint create is.
  readonly quota?: QuotaLimits;
  readonly events?: Pick<EventEmitter, "emit">;
  // Test seams. Production passes none.
  readonly store?: CrewStore;
  readonly leases?: LeaseStore;
  readonly ops?: Partial<CrewOps>;
  readonly audit?: (stateDir: string, entry: AuditEntryInput) => void;
  readonly newId?: (prefix: "crew" | "hnd") => string;
}

// One member of a crew to create: its role and its workspace root.
export interface CrewMemberInput {
  readonly role: string;
  readonly workspaceRoot: string;
}

// A handoff as status reports it: no token, only the receipt's digest and the facts a reader needs.
export interface HandoffSummary {
  readonly handoffId: string;
  readonly fromRole: string;
  readonly toRole: string;
  readonly snapshotDigest: string;
  readonly receiptDigest: string;
  readonly issuedAt: string;
}

// A member as status reports it: the lease state is the display state of the session's lease (the token is the holder's credential
// and is never shown).
export interface CrewMemberView extends CrewMember {
  readonly lease: LeaseDisplayState;
  readonly running: boolean;
}

// A crew as status reports it. The fence is not shown: it is the token of the current holder.
export interface CrewView {
  readonly crewId: string;
  readonly status: CrewRecord["status"];
  readonly createdAt: string;
  readonly dissolvedAt?: string;
  readonly holder: CrewMember;
  readonly members: readonly CrewMemberView[];
  readonly handoffs: readonly HandoffSummary[];
}

export interface CrewCreated {
  readonly crew: CrewView;
  // The first member's lease: its token is the credential of the first holder.
  readonly grant: LeaseGrant;
}

export interface CrewListing {
  readonly crews: readonly CrewView[];
  readonly unreadable: readonly string[];
}

export interface HandoffOutcome {
  readonly receipt: HandoffReceipt;
  // The next member's lease: its token is the credential of the new holder.
  readonly grant: LeaseGrant;
  // Cleanups that failed after the handoff committed, one entry each: the stable code and the checkpoint id.
  readonly warnings: readonly string[];
}

export interface CrewDissolved {
  readonly crewId: string;
  // The sessions whose crew lease was ended.
  readonly released: readonly string[];
}

export interface CrewService {
  // Creates a crew from the members in pipeline order and takes the first member's lease. Synchronous: the checks, the capacity
  // test, the lease and the record happen with no await between them, so two creates in one daemon cannot interleave.
  create(members: readonly CrewMemberInput[]): CrewCreated;
  // One crew, or every crew when no id is given.
  status(crewId?: string): CrewView | CrewListing;
  // Hands the pipeline from the holder to the next member under the holder's fencing token. See the module comment.
  handoff(crewId: string, token: number): Promise<HandoffOutcome>;
  // Ends the crew: every lease it holds is ended and the record is kept, snapshots included. Allowed while the policy is off.
  dissolve(crewId: string): CrewDissolved;
}

function codeOf(error: unknown, fallback: ErrorCode): ErrorCode {
  return error instanceof RealmError ? error.code : fallback;
}

// A refusal made before anything changed: the crew request is refused with the catalogue code that names why.
function refusedWith(cause?: ErrorCode): RealmError {
  return makeRealmError("CREW_REFUSED", cause);
}

function defaultNewId(prefix: "crew" | "hnd"): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

export function createCrewService(options: CrewServiceOptions): CrewService {
  const { stateRoot, policy, leasePolicy, clock, logger, ports } = options;
  const store = options.store ?? new CrewStore(stateRoot);
  const leases = options.leases ?? new LeaseStore(stateRoot, clock, options.leaseMonotonic);
  const ops: CrewOps = { ...PRODUCTION_OPS, ...options.ops };
  const audit = options.audit ?? appendAudit;
  const newId = options.newId ?? defaultNewId;
  // The crews with a handoff or a dissolve running: one at a time per crew.
  const busy = new Set<string>();

  const requireEnabled = (): void => {
    if (!policy.enabled || leasePolicy.mode !== "enforce") {
      throw refusedWith("POLICY_DENIED");
    }
  };

  const nowIso = (): string => clock().toISOString();

  // One audit line; a line that cannot be written is logged, never thrown, where the operation it reports has already committed.
  const auditSoft = (entry: AuditEntryInput): void => {
    try {
      audit(stateRoot, entry);
    } catch (error: unknown) {
      logger.warn("crew.audit_failed", { code: codeOf(error, "AUDIT_WRITE_FAILED") });
    }
  };

  const emit = (name: "realm.crew.created" | "realm.crew.handoff.completed" | "realm.crew.handoff.failed" | "realm.crew.dissolved", crewId: string, correlationId: string | undefined, payload: Readonly<Record<string, unknown>>): void => {
    options.events?.emit({ name, sessionId: crewId, ...(correlationId === undefined ? {} : { correlationId }), payload: { ...payload, contractVersion: CREW_CONTRACT_VERSION } });
  };

  // A crew's record with the hash of its bytes, which a change passes back to the write.
  const loadRecord = (crewId: string): { readonly record: CrewRecord; readonly sha256: string | null } => {
    if (!isCrewId(crewId)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const { record, sha256 } = store.load(crewId);
    if (record === null) {
      throw refusedWith();
    }
    return { record, sha256 };
  };

  const recordOf = (crewId: string): CrewRecord => loadRecord(crewId).record;

  const viewOf = (record: CrewRecord): CrewView => ({
    crewId: record.crewId,
    status: record.status,
    createdAt: record.createdAt,
    ...(record.dissolvedAt === undefined ? {} : { dissolvedAt: record.dissolvedAt }),
    holder: holderOf(record),
    members: record.members.map((member) => {
      const state = leases.read(member.sessionId);
      return { ...member, lease: leaseViewOf(state, leasePolicy, leases.nowMsFor(state?.lease ?? null)).state, running: ports.isRunning(member.sessionId) };
    }),
    handoffs: record.handoffs.map((receipt) => ({
      handoffId: receipt.handoffId,
      fromRole: receipt.fromRole,
      toRole: receipt.toRole,
      snapshotDigest: receipt.snapshotDigest,
      receiptDigest: receipt.digest,
      issuedAt: receipt.issuedAt,
    })),
  });

  const create = (inputs: readonly CrewMemberInput[]): CrewCreated => {
    requireEnabled();
    if (inputs.length < MIN_CREW_MEMBERS) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    // The policy bounds a crew (never above the daemon's cap, which the schema maximum equals); the cap itself is the admission ledger's.
    if (inputs.length > policy.maxMembers) {
      throw refusedWith("POLICY_DENIED");
    }
    const roles = new Set<string>();
    for (const input of inputs) {
      if (!isCrewRole(input.role) || roles.has(input.role)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      roles.add(input.role);
    }
    const refs = inputs.map((input) => ports.resolve(input.workspaceRoot));
    // The v1 hard limit: no two members share a host path. The same directory is the same sandbox; a nested one would share files.
    for (const [index, ref] of refs.entries()) {
      for (const other of refs.slice(index + 1)) {
        if (ref.sessionId === other.sessionId) {
          throw refusedWith("SANDBOX_NAME_IN_USE");
        }
        if (sharesHostPath(ref.workspaceRoot, other.workspaceRoot)) {
          throw refusedWith("PATH_ESCAPE");
        }
      }
    }
    const taken = store.activeMembers();
    if (refs.some((ref) => taken.has(ref.sessionId))) {
      throw refusedWith("SANDBOX_NAME_IN_USE");
    }
    // Member sandboxes count against the one cap: the ledger's own refusal is the capacity error.
    ports.admit(refs.map((ref) => ref.sessionId));

    const members: CrewMember[] = inputs.map((input, order) => {
      const ref = refs[order];
      if (ref === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return { order, role: input.role, sessionId: ref.sessionId, workspaceRoot: ref.workspaceRoot };
    });
    const first = members[0];
    if (first === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const crewId = newId("crew");
    const holder = crewHolderLabel(crewId, first.role);
    const grant = leases.acquire(first.sessionId, holder, leasePolicy);
    const record = newCrewRecord({ crewId, createdAt: nowIso(), members, firstToken: grant.token });
    try {
      store.write(record, null);
    } catch (error: unknown) {
      try {
        leases.release(first.sessionId, holder, grant.token);
      } catch (releaseError: unknown) {
        logger.error("crew.create_rollback_failed", { crewId, code: codeOf(releaseError, "LEASE_STORE_FAILED") });
        throw makeRealmError("CREW_ROLLBACK_FAILED", codeOf(error, "WRITE_NOT_ATOMIC"));
      }
      throw error;
    }
    auditSoft({ sessionId: first.sessionId, tool: "crew.create", outcome: "ok", phase: "result", correlationId: crewId });
    logger.info("crew.created", { crewId, members: members.length });
    emit("realm.crew.created", crewId, crewId, { crewId, members: members.map((member) => ({ order: member.order, role: member.role, sessionId: member.sessionId })) });
    return { crew: viewOf(record), grant };
  };

  const status = (crewId?: string): CrewView | CrewListing => {
    if (crewId !== undefined) {
      return viewOf(recordOf(crewId));
    }
    const listing = store.list();
    return { crews: listing.records.map(viewOf), unreadable: listing.unreadable };
  };

  // The lease of a session is the holder's when it is held (not fenced), under the holder's label and token. Liveness is not part
  // of this identity: a lease that expired while no other driver took it still names its holder.
  const heldBy = (sessionId: string, holder: string, token: number): boolean => {
    const lease = leases.read(sessionId)?.lease ?? null;
    return lease !== null && lease.status === "held" && lease.holder === holder && lease.token === token;
  };

  const dissolve = (crewId: string): CrewDissolved => {
    const { record, sha256 } = loadRecord(crewId);
    if (busy.has(crewId)) {
      throw makeRealmError("LOCK_CONFLICT");
    }
    // The leases go first: a record that cannot be written leaves a crew whose leases are free, and the dissolve can be repeated.
    const prefix = crewHolderPrefix(crewId);
    const released: string[] = [];
    for (const member of record.members) {
      const lease = leases.read(member.sessionId)?.lease ?? null;
      if (lease !== null && lease.holder.startsWith(prefix)) {
        leases.end(member.sessionId);
        released.push(member.sessionId);
      }
    }
    if (record.status === "active") {
      store.write(dissolvedRecord(record, nowIso()), sha256);
    }
    // A repeat that ended nothing and changed nothing has nothing to report.
    if (record.status === "active" || released.length > 0) {
      auditSoft({ sessionId: holderOf(record).sessionId, tool: "crew.dissolve", outcome: "ok", phase: "result", correlationId: crewId });
      logger.info("crew.dissolved", { crewId, released: released.length });
      emit("realm.crew.dissolved", crewId, crewId, { crewId, released });
    }
    return { crewId, released };
  };

  // ---- the handoff ----------------------------------------------------------

  // What a handoff has done, so a failure can undo exactly that, in reverse.
  interface Progress {
    imported: boolean;
    restored: boolean;
    granted: LeaseGrant | undefined;
    recorded: boolean;
    recordedSha256?: string;
    // The checkpoint of the next member's prior state: the rollback point of its workspace.
    priorCheckpointId: string | undefined;
  }

  const handoff = async (crewId: string, token: number): Promise<HandoffOutcome> => {
    requireEnabled();
    if (!isFencingToken(token)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const first = recordOf(crewId);
    if (first.status !== "active") {
      throw refusedWith();
    }
    const from = holderOf(first);
    const to = nextMemberOf(first);
    if (to === undefined) {
      throw refusedWith();
    }
    if (busy.has(crewId)) {
      throw makeRealmError("LOCK_CONFLICT");
    }
    busy.add(crewId);
    try {
      return await ports.withSessions([from.sessionId, to.sessionId], () => run(crewId, token, newId("hnd")));
    } finally {
      busy.delete(crewId);
    }
  };

  // The handoff under the crew's busy flag and the members' session locks.
  const run = async (crewId: string, token: number, handoffId: string): Promise<HandoffOutcome> => {
    const { record, sha256 } = loadRecord(crewId);
    const from = holderOf(record);
    const to = nextMemberOf(record);
    if (record.status !== "active" || to === undefined || record.handoffs.length >= MAX_CREW_HANDOFFS) {
      throw refusedWith();
    }
    const fromLabel = crewHolderLabel(crewId, from.role);
    const toLabel = crewHolderLabel(crewId, to.role);
    const refuse = (error: unknown): never => {
      const code = codeOf(error, "SCHEMA_INVALID");
      auditSoft({ sessionId: from.sessionId, tool: "crew.handoff", outcome: code, phase: "result", correlationId: handoffId });
      logger.warn("crew.handoff_refused", { crewId, handoffId, code });
      throw error;
    };

    // Step 1, nothing changed yet: the proof of the holder and the readiness of the next member.
    let fromEntry: WorkspaceEntry;
    let toEntry: WorkspaceEntry;
    try {
      const fromRef = ports.resolve(from.workspaceRoot);
      const toRef = ports.resolve(to.workspaceRoot);
      if (fromRef.sessionId !== from.sessionId || toRef.sessionId !== to.sessionId) {
        throw refusedWith("SANDBOX_NAME_IN_USE");
      }
      fromEntry = fromRef.entry;
      toEntry = toRef.entry;
      // A stale, fenced, expired or absent token is the lease store's typed refusal; a live lease under another label is not the crew's.
      leases.check(from.sessionId, token);
      if (!heldBy(from.sessionId, fromLabel, token)) {
        throw makeRealmError("LEASE_STALE_TOKEN");
      }
      if (ports.isRunning(from.sessionId) || ports.isRunning(to.sessionId)) {
        throw makeRealmError("LOCK_CONFLICT");
      }
      const nextLease = leases.read(to.sessionId)?.lease ?? null;
      if (nextLease !== null && nextLease.status === "fenced") {
        throw makeRealmError("SESSION_FENCED");
      }
      if (nextLease !== null && nextLease.status === "held" && Date.parse(nextLease.expiresAt) > leases.nowMsFor(nextLease)) {
        throw makeRealmError("LEASE_HELD");
      }
      // The handoff is the holder's activity: its lease is extended, so a long copy does not let it expire under the handoff.
      leases.renew(from.sessionId, fromLabel, token, leasePolicy);
    } catch (error: unknown) {
      return refuse(error);
    }

    auditSoft({ sessionId: from.sessionId, tool: "crew.handoff", outcome: "ok", phase: "admission", correlationId: handoffId });
    const progress: Progress = { imported: false, restored: false, granted: undefined, recorded: false, priorCheckpointId: undefined };
    const sandboxRunning = (sessionId: string): boolean => ports.isRunning(sessionId);
    const scope = (entry: WorkspaceEntry): Pick<BoundaryRequest, "entry" | "stateRoot" | "sandboxRunning"> => ({ entry, stateRoot, sandboxRunning });
    const quota = options.quota === undefined ? {} : { quota: options.quota };
    let stage = "snapshot";
    let committed: HandoffOutcome;
    try {
      // Step 2: the holder's boundary snapshot, in the lineage with the crew id and the handoff id.
      const snapshot = await withTimeout(ops.snapshot({ ...scope(fromEntry), ...quota, phase: crewId, label: handoffId }), SNAPSHOT_BOUND_MS, "TOOL_TIMEOUT");
      // Step 3: the next member's prior state is the rollback point; the snapshot is copied in and restored; the result is verified.
      stage = "prior";
      const prior = await withTimeout(ops.snapshot({ ...scope(toEntry), ...quota, phase: crewId, label: `${handoffId}-prior` }), SNAPSHOT_BOUND_MS, "TOOL_TIMEOUT");
      progress.priorCheckpointId = prior.checkpointId;
      stage = "import";
      const imported = await ops.importCheckpoint({ stateRoot, fromSessionId: from.sessionId, checkpointId: snapshot.checkpointId, toSessionId: to.sessionId, importId: handoffId });
      progress.imported = true;
      if (imported !== snapshot.contentDigest) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      stage = "restore";
      const restored = await withTimeout(ops.restore({ ...scope(toEntry), checkpointId: handoffId }), RESTORE_BOUND_MS, "TOOL_TIMEOUT");
      progress.restored = true;
      stage = "verify";
      const expected = workspaceEntriesDigest((await readCheckpoint(checkpointDirOf(stateRoot, to.sessionId, handoffId))).entries);
      if ((await withTimeout(ops.workspaceDigest(toEntry), STEP_BOUND_MS, "TOOL_TIMEOUT")) !== expected) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      // Step 4: the new holder's lease, the record, and the fence of the previous holder. Each is one atomic write.
      stage = "lease";
      const grant = leases.acquire(to.sessionId, toLabel, leasePolicy, Math.max(record.fence, token));
      progress.granted = grant;
      const receipt = issueHandoffReceipt({
        crewId,
        handoffId,
        fromSessionId: from.sessionId,
        fromRole: from.role,
        toSessionId: to.sessionId,
        toRole: to.role,
        snapshotCheckpointId: snapshot.checkpointId,
        snapshotNodeId: snapshot.nodeId,
        snapshotDigest: snapshot.contentDigest,
        fromToken: token,
        toToken: grant.token,
        issuedAt: nowIso(),
      });
      stage = "record";
      progress.recordedSha256 = store.write(recordHandoff(record, receipt), sha256);
      progress.recorded = true;
      stage = "fence";
      // The holder is still the holder here: another driver that took the lease while the copy ran makes this refuse and undo.
      if (!heldBy(from.sessionId, fromLabel, token) || leases.fence(from.sessionId) === null) {
        throw makeRealmError("LEASE_STALE_TOKEN");
      }
      committed = { receipt, grant, warnings: restored.warnings };
    } catch (error: unknown) {
      throw await rollback(error, stage, { crewId, handoffId, record, progress, from, to, toLabel, toEntry, scope });
    }
    return finish(committed, from.sessionId);
  };

  // The handoff has committed: nothing here can undo it, so the audit line, the log line and the event never throw.
  const finish = (outcome: HandoffOutcome, fromSessionId: string): HandoffOutcome => {
    const { receipt } = outcome;
    auditSoft({ sessionId: fromSessionId, tool: "crew.handoff", outcome: "ok", phase: "result", correlationId: receipt.handoffId, sha256: receipt.digest });
    logger.info("crew.handoff_completed", { crewId: receipt.crewId, handoffId: receipt.handoffId, digest: receipt.digest });
    // The event reports the receipt's digest and the facts a consumer needs; the tokens stay in the receipt and the record.
    emit("realm.crew.handoff.completed", receipt.crewId, receipt.handoffId, {
      crewId: receipt.crewId,
      handoffId: receipt.handoffId,
      fromSessionId: receipt.fromSessionId,
      toSessionId: receipt.toSessionId,
      fromRole: receipt.fromRole,
      toRole: receipt.toRole,
      snapshotCheckpointId: receipt.snapshotCheckpointId,
      snapshotDigest: receipt.snapshotDigest,
      receiptDigest: receipt.digest,
    });
    return outcome;
  };

  interface RollbackInput {
    readonly crewId: string;
    readonly handoffId: string;
    readonly record: CrewRecord;
    readonly progress: Progress;
    readonly from: CrewMember;
    readonly to: CrewMember;
    readonly toLabel: string;
    readonly toEntry: WorkspaceEntry;
    readonly scope: (entry: WorkspaceEntry) => Pick<BoundaryRequest, "entry" | "stateRoot" | "sandboxRunning">;
  }

  // Undoes what the handoff did, in reverse, and returns the error to throw. Every undo runs even when an earlier one failed, so
  // one failure never leaves a later step undone; a step that cannot be undone makes the error CREW_ROLLBACK_FAILED. The previous
  // holder was never touched before the last write, so it is still the holder whatever happened here.
  const rollback = async (error: unknown, stage: string, input: RollbackInput): Promise<RealmError> => {
    const { crewId, handoffId, record, progress, from, to, toLabel, toEntry, scope } = input;
    const cause = codeOf(error, "WRITE_NOT_ATOMIC");
    const failed: string[] = [];
    const undo = async (name: string, work: () => unknown): Promise<void> => {
      try {
        await work();
      } catch (undoError: unknown) {
        failed.push(name);
        logger.error("crew.rollback_step_failed", { crewId, handoffId, step: name, code: codeOf(undoError, "CLEANUP_FAILED") });
      }
    };
    // A restore that failed has already been undone by the checkpoint library; its own cleanup failing is the one case it did not.
    if (stage === "restore" && error instanceof RealmError && error.causeCode === "CLEANUP_FAILED") {
      failed.push("restore");
    }
    if (progress.recorded) {
      await undo("record", () => {
        // Replaces this handoff's own write.
        store.write(record, progress.recordedSha256 ?? null);
      });
    }
    if (progress.granted !== undefined) {
      const { token } = progress.granted;
      await undo("lease", () => {
        leases.release(to.sessionId, toLabel, token);
      });
    }
    if (progress.restored && progress.priorCheckpointId !== undefined) {
      const checkpointId = progress.priorCheckpointId;
      await undo("workspace", () => withTimeout(ops.restore({ ...scope(toEntry), checkpointId }), RESTORE_BOUND_MS, "TOOL_TIMEOUT"));
    }
    if (progress.imported) {
      await undo("import", () => ops.removeImport(stateRoot, to.sessionId, handoffId));
    }
    auditSoft({ sessionId: from.sessionId, tool: "crew.handoff", outcome: failed.length === 0 ? "CREW_HANDOFF_ROLLED_BACK" : "CREW_ROLLBACK_FAILED", phase: "result", correlationId: handoffId });
    logger.warn("crew.handoff_failed", { crewId, handoffId, stage, code: cause, undoFailed: failed });
    emit("realm.crew.handoff.failed", crewId, handoffId, { crewId, handoffId, fromSessionId: from.sessionId, toSessionId: to.sessionId, stage, code: cause, rolledBack: failed.length === 0 });
    return makeRealmError(failed.length === 0 ? "CREW_HANDOFF_ROLLED_BACK" : "CREW_ROLLBACK_FAILED", cause);
  };

  return { create, status, handoff, dissolve };
}
