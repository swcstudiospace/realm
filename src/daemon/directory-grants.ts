// The directory-grant service (Realm for AI Surfaces): the daemon-owned, audited record of
// the additional directories an owner has granted to a session. The pure rules are in
// src/core/directory-grants.ts; this module owns what changes: the store under the state
// directory, the expiry timers, the clock and the audit lines. Its lifecycle copies the
// break-glass service (src/daemon/break-glass.ts), with the differences the design names:
//
//   add     is the owner's action itself. There is no request/approve split in v1: the only
//           caller is the realm grant-dir CLI over the daemon's admin control method, which
//           has no capability mapping and refuses a frame that carries a token
//           (src/daemon/directory-grants-control.ts). The directory is canonicalized and
//           pinned (device and inode) here, checked against the policy ceiling and the
//           never-grantable lattice, and only then written — a refusal grants nothing. When
//           the policy sets allowUnrestrictedUnixSockets every add is refused: a confined
//           session could then dial this daemon with the owner key it can read, so a revoke
//           then also needs a proof file only an unconfined caller can make.
//   revoke  ends a grant at once. The tool router reads live records on every call, so a
//           revoked grant's prefix stops resolving on the same call; a confined process or
//           sandbox that already holds the directory keeps it until it exits (Landlock
//           rulesets are immutable once applied and the driver does not unmount live
//           containers), which the CLI states when it revokes.
//   expiry  is enforced twice, as break-glass enforces it: a timer records the expiry, and
//           every use derives the status from the clock, so an expired grant never applies
//           even when the timer is late, and a daemon restart cannot resurrect one. A
//           session grant expires at most maxTtlSeconds after it is granted, and earlier
//           when the session is taken down (retireSessionGrants).
//
// Every grant, revocation and expiry is an audit pair (grant-dir.<event>.begin and
// grant-dir.<event>.end, joined by one correlation id): the begin line is written before
// the change, so a failed audit write stops the change; the end line carries the outcome,
// and a failed end line reverts the change (in memory the narrower list holds even when the
// revert cannot be written). A grant is stored finished until its end line is written, so a
// revert that fails, or a crash between the two, leaves no active grant on disk. Both
// carry the record's digest and the actor's uid. The effective access is always derived
// from the live records, so an expired or revoked grant leaves every enforcement exactly
// as it was before it.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { redactString } from "../audit/redact.js";
import type { DirectoryGrant, DirectoryGrantCeilingPolicy, DirectoryGrantLifetime, Policy } from "../contract/validate.js";
import {
  assertGrantable,
  directoryGrantCeilingOf,
  directoryGrantDigest,
  grantIdPrefix,
  grantStatusAt,
  isDirectoryGrantId,
  parseDirectoryGrantScope,
  parseGrantReason,
  parseGrantTtlSeconds,
  resolveEffectiveGrants,
} from "../core/directory-grants.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { bindRoot } from "../fs/root.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { consumeOwnerProof, DirectoryGrantStore, ensureGrantOwnerKey, neverGrantablePaths, readGrantOwnerKey, withRealPaths } from "../session/directory-grant-store.js";
import { controlSocketPath, type EnvironmentLike } from "../session/paths.js";
import { codeOf } from "./sessions.js";

// The longest reason a record carries (the bound parseReason enforces on input).
const MAX_REASON_CHARS = 200;
// The most records one session's store keeps. The oldest finished records are dropped first; the audit log keeps them all.
const MAX_RECORDS = 64;
// The longest delay setTimeout keeps; a longer one fires at once, so a later expiry is armed in steps.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type DirectoryGrantEvent = "grant" | "revoke" | "expire";

// Starts a timer and returns the function that cancels it. The default is an unref'd setTimeout, so a pending expiry never
// keeps the daemon process alive; a test injects its own.
export type DirectoryGrantTimer = (callback: () => void, delayMs: number) => () => void;

const systemTimer: DirectoryGrantTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  handle.unref();
  return () => {
    clearTimeout(handle);
  };
};

// The lifetime an add asks for, before the service turns a TTL in seconds into an instant.
export type GrantLifetimeInput =
  | { readonly kind: "session" }
  | { readonly kind: "standing" }
  | { readonly kind: "ttl"; readonly ttlSeconds: number };

export interface DirectoryGrantsOptions {
  readonly stateDir: string;
  readonly ceiling: DirectoryGrantCeilingPolicy;
  // Host paths a grant may never cover or lie inside, beside the session's own workspace
  // root (checked per call): the state directory, the policy file and the control socket.
  // The confinement layer checks its full protected lattice again when a session's rules
  // are built, so this list is the grant-time half of the same refusal.
  readonly protectedPaths: readonly string[];
  // The loaded policy's allowUnrestrictedUnixSockets. True refuses every add, and a revoke without an owner proof.
  readonly allowUnrestrictedUnixSockets: boolean;
  // The invoking uid recorded on every line: the daemon's own, the only uid the user-only control socket admits.
  readonly uid: number;
  readonly clock: () => Date;
  // The audit writer (appendAudit bound to the state directory). A throw refuses the change.
  readonly audit: (input: AuditEntryInput) => void;
  readonly logger: Pick<Logger, "warn">;
  readonly store?: DirectoryGrantStore;
  readonly timer?: DirectoryGrantTimer;
  readonly newId?: () => string;
  readonly correlationId?: () => string;
}

// What `status` reports: the ceiling in force and the counts that hold now.
export interface DirectoryGrantStatusView {
  readonly maxGrantsPerSession: number;
  readonly standingAllowed: boolean;
  readonly maxTtlSeconds: number;
  readonly active: number;
  readonly finished: number;
}

export class DirectoryGrants {
  readonly #options: DirectoryGrantsOptions;
  readonly #store: DirectoryGrantStore;
  readonly #timer: DirectoryGrantTimer;
  readonly #newId: () => string;
  readonly #correlationId: () => string;
  readonly #cache = new Map<string, readonly DirectoryGrant[]>();
  readonly #cancels = new Map<string, () => void>();

  constructor(options: DirectoryGrantsOptions) {
    this.#options = options;
    this.#store = options.store ?? new DirectoryGrantStore(options.stateDir);
    this.#timer = options.timer ?? systemTimer;
    this.#newId = options.newId ?? ((): string => `dg-${randomBytes(6).toString("hex")}`);
    this.#correlationId = options.correlationId ?? newCorrelationId;
  }

  // A path names a grant by the first characters of its id (grantIdPrefix), so no two records of a session share them:
  // a shared prefix would route to neither grant and give both the same mount destination.
  #freshId(records: readonly DirectoryGrant[]): string {
    const taken = new Set(records.map((record) => grantIdPrefix(record.id)));
    // Bounded: an injected newId that repeats or shares the 8-char prefix must fail, not spin
    // forever holding the session lock/state. 32 draws from a random source colliding every
    // time is an internal entropy failure, reported as such.
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const id = this.#newId();
      // A malformed (short/empty) id is never accepted: its prefix would be the whole id and
      // could route ambiguously. It counts as a failed draw, so an exhausted injector fails
      // bounded as INTERNAL_ERROR instead of minting an unroutable grant.
      if (isDirectoryGrantId(id) && !taken.has(grantIdPrefix(id))) {
        return id;
      }
    }
    throw makeRealmError("INTERNAL_ERROR");
  }

  // The ceiling in force (the policy's directoryGrantCeiling key, as read at daemon start).
  get ceiling(): DirectoryGrantCeilingPolicy {
    return this.#options.ceiling;
  }

  // Arms the expiry timer of every stored TTL grant, so a daemon that restarts keeps
  // enforcing (and records) the expiry of a grant it did not see expire. A session whose
  // store cannot be read is logged and widens nothing.
  restore(): void {
    for (const sessionId of this.#store.sessions()) {
      try {
        this.#records(sessionId);
      } catch (error: unknown) {
        this.#warn("directory-grants.store_unreadable", sessionId, error);
      }
    }
  }

  // Cancels every timer. A grant that was live keeps its expiry in the store, so the next start enforces it.
  dispose(): void {
    for (const cancel of this.#cancels.values()) {
      cancel();
    }
    this.#cancels.clear();
  }

  // True when the presented value is the owner key in the state directory.
  isOwnerKey(presented: unknown): boolean {
    if (typeof presented !== "string") {
      return false;
    }
    let expected: Buffer;
    try {
      expected = Buffer.from(readGrantOwnerKey(this.#options.stateDir));
    } catch (error: unknown) {
      // No readable key admits nobody: the same refusal as a wrong one, and the cause goes to the log.
      this.#options.logger.warn("directory-grants.owner_key_unreadable", { code: codeOf(error) });
      return false;
    }
    const actual = Buffer.from(presented);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // The grants that widen the session's access now, by the one derivation every enforcement
  // uses: a grant inside the workspace root widens nothing and is dropped (routing into it
  // would judge a path like .git relative to the grant and not the workspace), as is one that
  // contains the root or overlaps the never-grantable set, however it was written. list()
  // still reports the record itself. The status is derived from the clock on every call, so an
  // expired grant is never returned. A store that cannot be read widens nothing (and is logged).
  activeFor(sessionId: string, workspaceRoot: string): readonly DirectoryGrant[] {
    try {
      return resolveEffectiveGrants(this.#records(sessionId), workspaceRoot, this.#nowMs(), withRealPaths(this.#options.protectedPaths)).grants;
    } catch (error: unknown) {
      this.#warn("directory-grants.store_unreadable", sessionId, error);
      return [];
    }
  }

  // Grants one directory to the session: the owner action. The path is canonicalized and
  // pinned first (bindRoot refuses a path that is not a directory with POLICY_DENIED), then
  // the pure grant-time checks run (ceiling, the protected lattice, the overlap rule), and
  // only then is the record written, inside its audit pair. Any refusal grants nothing; a
  // refusal after the pin is an audit pair too, with a digest of the record that was not
  // granted.
  add(
    sessionId: string,
    workspaceRoot: string,
    input: { readonly path: unknown; readonly scope?: unknown; readonly lifetime?: GrantLifetimeInput; readonly reason: unknown },
  ): DirectoryGrant {
    if (typeof input.path !== "string") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const pinned = bindRoot(input.path);
    const scope = input.scope === undefined ? "read-only" : parseDirectoryGrantScope(input.scope);
    // Redaction can lengthen a text, so the stored reason is cut back to the bound a stored record must keep.
    const reason = redactString(parseGrantReason(input.reason)).slice(0, MAX_REASON_CHARS);
    const nowMs = this.#nowMs();
    // Only the shape of a TTL is judged here: assertGrantable below judges the ceiling, so that refusal has its audit pair.
    const unbounded = { ...this.#options.ceiling, maxTtlSeconds: Number.MAX_SAFE_INTEGER };
    const lifetime: DirectoryGrantLifetime =
      input.lifetime === undefined || input.lifetime.kind === "session"
        ? { kind: "session", expiresAt: nowMs + this.#options.ceiling.maxTtlSeconds * 1000 }
        : input.lifetime.kind === "standing"
          ? { kind: "standing" }
          : { kind: "ttl", expiresAt: nowMs + parseGrantTtlSeconds(input.lifetime.ttlSeconds, unbounded) * 1000 };
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record: DirectoryGrant = {
      id: this.#freshId(previous),
      sessionId,
      path: pinned.realPath,
      dev: pinned.dev,
      ino: pinned.ino,
      scope,
      lifetime,
      grantorUid: this.#options.uid,
      reason,
      createdAt: nowMs,
      state: "active",
    };
    if (this.#options.allowUnrestrictedUnixSockets) {
      return this.#refuse("grant", record, "POLICY_DENIED");
    }
    try {
      assertGrantable({
        path: pinned.realPath,
        workspaceRoot,
        protectedPaths: withRealPaths(this.#options.protectedPaths),
        ceiling: this.#options.ceiling,
        lifetime,
        existing: previous,
        nowMs,
      });
    } catch (error: unknown) {
      return this.#refuse("grant", record, codeOf(error));
    }
    this.#change(sessionId, "grant", record, [...this.#pruned(previous, nowMs), record], previous);
    this.#arm(sessionId, record);
    return record;
  }

  // Ends a grant at once. The tool router stops resolving its prefix on the same call; a
  // confined process or sandbox already holding the directory keeps it until it exits. A
  // record that is already finished is refused with POLICY_DENIED; an unknown id is
  // SCHEMA_INVALID. A frame does not prove which session sent it, so under
  // allowUnrestrictedUnixSockets the caller must name a single-use proof file it made in the
  // state directory, which a confined session cannot.
  revoke(sessionId: string, grantId: string, proof?: unknown): DirectoryGrant {
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record = this.#find(previous, grantId);
    const confinedCaller = this.#options.allowUnrestrictedUnixSockets && !consumeOwnerProof(this.#store.stateDir, proof);
    if (confinedCaller || grantStatusAt(record, this.#nowMs()) !== "active") {
      return this.#refuse("revoke", record, "POLICY_DENIED");
    }
    const revoked: DirectoryGrant = { ...record, state: "revoked", revokedAt: this.#nowMs(), revokedByUid: this.#options.uid };
    this.#change(sessionId, "revoke", revoked, replace(previous, revoked), previous);
    this.#cancel(record.id);
    return revoked;
  }

  // Ends every session-lifetime grant of a session that is being taken down, one audit pair
  // each. A grant that cannot be recorded as ended throws, so the caller reports it; it stays
  // bounded by its expiresAt.
  retireSessionGrants(sessionId: string): void {
    for (const record of this.#records(sessionId)) {
      if (record.state === "active" && record.lifetime.kind === "session") {
        this.#expire(sessionId, record);
      }
    }
  }

  // Records the expiry of every grant whose time is up, one audit pair each. It never
  // throws for a record it cannot end (the failure is logged and the next sweep retries):
  // such a grant is already past its expiry, so grantStatusAt never applies it. A store
  // that cannot be read throws, so a control request fails closed.
  sweep(sessionId: string): void {
    const now = this.#nowMs();
    for (const record of this.#records(sessionId)) {
      if (record.state !== "active" || grantStatusAt(record, now) !== "expired") {
        continue;
      }
      try {
        this.#expire(sessionId, record);
      } catch (error: unknown) {
        this.#warn("directory-grants.expire_failed", sessionId, error);
      }
    }
  }

  // The session's records with the status that holds now.
  list(sessionId: string): readonly DirectoryGrant[] {
    this.sweep(sessionId);
    const now = this.#nowMs();
    return this.#records(sessionId).map((record) => (grantStatusAt(record, now) === record.state ? record : { ...record, state: grantStatusAt(record, now) }));
  }

  // The ceiling in force and the counts of live and finished grants.
  status(sessionId: string): DirectoryGrantStatusView {
    const records = this.list(sessionId);
    const { ceiling } = this.#options;
    return {
      maxGrantsPerSession: ceiling.maxGrantsPerSession,
      standingAllowed: ceiling.standingAllowed,
      maxTtlSeconds: ceiling.maxTtlSeconds,
      active: records.filter((record) => record.state === "active").length,
      finished: records.filter((record) => record.state !== "active").length,
    };
  }

  #expire(sessionId: string, record: DirectoryGrant): void {
    const previous = this.#records(sessionId);
    const expired: DirectoryGrant = { ...record, state: "expired" };
    this.#change(sessionId, "expire", expired, replace(previous, expired), previous);
    this.#cancel(record.id);
  }

  #nowMs(): number {
    return this.#options.clock().getTime();
  }

  #warn(event: string, sessionId: string, error: unknown): void {
    this.#options.logger.warn(event, { sessionId, code: codeOf(error) });
  }

  // The session's records, read once and then held: the daemon is the only writer. The
  // first read arms the expiry timer of every stored active grant that has an instant.
  #records(sessionId: string): readonly DirectoryGrant[] {
    const cached = this.#cache.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const loaded = this.#store.load(sessionId);
    this.#cache.set(sessionId, loaded);
    for (const record of loaded) {
      if (record.state === "active") {
        this.#arm(sessionId, record);
      }
    }
    return loaded;
  }

  #find(records: readonly DirectoryGrant[], grantId: string): DirectoryGrant {
    const record = records.find((entry) => entry.id === grantId);
    if (record === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return record;
  }

  #arm(sessionId: string, record: DirectoryGrant): void {
    if (record.lifetime.kind === "standing" || record.lifetime.expiresAt === undefined) {
      return;
    }
    const { expiresAt } = record.lifetime;
    this.#cancel(record.id);
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, expiresAt - this.#nowMs()));
    this.#cancels.set(
      record.id,
      this.#timer(() => {
        this.#cancels.delete(record.id);
        if (expiresAt > this.#nowMs()) {
          this.#arm(sessionId, record);
          return;
        }
        try {
          this.sweep(sessionId);
        } catch (error: unknown) {
          this.#warn("directory-grants.expire_failed", sessionId, error);
        }
      }, delay),
    );
  }

  #cancel(id: string): void {
    this.#cancels.get(id)?.();
    this.#cancels.delete(id);
  }

  // Writes the audit pair of a refused decision and throws the refusal.
  #refuse(event: DirectoryGrantEvent, record: DirectoryGrant, code: ErrorCode): never {
    this.#pair(event, record, () => {
      throw makeRealmError(code);
    });
    throw makeRealmError(code);
  }

  // The finished records beyond the keep limit are dropped, oldest first, so the store stays bounded.
  #pruned(records: readonly DirectoryGrant[], now: number): readonly DirectoryGrant[] {
    const surplus = records.length + 1 - MAX_RECORDS;
    if (surplus <= 0) {
      return records;
    }
    let dropped = 0;
    return records.filter((record) => {
      const finished = grantStatusAt(record, now) !== "active";
      if (finished && dropped < surplus) {
        dropped += 1;
        return false;
      }
      return true;
    });
  }

  // One change: the audit pair around the durable write of the session's new record list. The in-memory list follows the
  // write, and a failed end line puts the previous list back. When that second write fails too, memory keeps the narrower
  // list: without the refused grant, or with the revocation or expiry. A grant is saved as expired first and becomes active,
  // on disk and in memory, only after its end line.
  #change(
    sessionId: string,
    event: DirectoryGrantEvent,
    subject: DirectoryGrant,
    next: readonly DirectoryGrant[],
    previous: readonly DirectoryGrant[],
  ): void {
    const apply = (): void => {
      try {
        this.#store.save(sessionId, next);
      } catch (error: unknown) {
        // A failed revocation may or may not have replaced the file: the list is forgotten, so the next read takes what
        // the disk holds and a retry sees it. An expiry is judged by the clock at every use, so it needs no such step.
        if (event === "revoke") {
          this.#cache.delete(sessionId);
        }
        throw error;
      }
      this.#cache.set(sessionId, next);
    };
    this.#pair(
      event,
      subject,
      event === "grant"
        ? (): void => {
            this.#store.save(sessionId, replace(next, { ...subject, state: "expired" }));
          }
        : apply,
      () => {
        this.#cache.set(sessionId, previous);
        try {
          this.#store.save(sessionId, previous);
        } catch (error: unknown) {
          // Disk still holds the new list, and the sandbox binding and ssh-session read it from there. A revocation or
          // expiry narrows, so memory keeps it. A refused grant may be on disk as expired or as active, so memory forgets
          // the list and the next read shows the owner what the disk holds, to revoke. #pair logs the undo failure.
          if (event === "grant") {
            this.#cache.delete(sessionId);
          } else {
            this.#cache.set(sessionId, next);
          }
          throw error;
        }
      },
      event === "grant" ? apply : undefined,
    );
  }

  // The begin line, the work, then the end line. A throwing begin line stops the work; a throwing work writes its end line with
  // the failure code and rethrows; a throwing end line after finished work runs the undo and rethrows.
  // The commit runs after the end line; when it throws, the undo runs and a second end line carries its failure code.
  #pair(event: DirectoryGrantEvent, subject: DirectoryGrant, work: () => void, undo?: () => void, commit?: () => void): void {
    const correlationId = this.#correlationId();
    const lifetime =
      subject.lifetime.kind === "standing" || subject.lifetime.expiresAt === undefined
        ? subject.lifetime.kind
        : `${subject.lifetime.kind}:${String(subject.lifetime.expiresAt)}`;
    const line = (suffix: "begin" | "end", outcome: "ok" | ErrorCode): void => {
      this.#options.audit({
        sessionId: subject.sessionId,
        tool: `grant-dir.${event}.${suffix}`,
        outcome,
        phase: suffix === "begin" ? "admission" : "result",
        path: `${subject.id} ${subject.path} scope=${subject.scope} uid=${String(this.#options.uid)} lifetime=${lifetime}`,
        sha256: directoryGrantDigest(subject),
        correlationId,
      });
    };
    line("begin", "ok");
    try {
      work();
    } catch (error: unknown) {
      line("end", codeOf(error));
      throw error;
    }
    const revert = (): void => {
      try {
        undo?.();
      } catch (undoError: unknown) {
        // Contained like sweep's per-record failures: the undo write failure is
        // logged, never masks the failure that triggered the undo.
        this.#warn("directory-grants.undo_failed", subject.sessionId, undoError);
      }
    };
    try {
      line("end", "ok");
    } catch (error: unknown) {
      revert();
      throw error;
    }
    try {
      commit?.();
    } catch (error: unknown) {
      // The write can fail after it replaced the file (WriteNotAtomicError.replaced), so it is undone too.
      revert();
      line("end", codeOf(error));
      throw error;
    }
  }
}

function replace(records: readonly DirectoryGrant[], next: DirectoryGrant): readonly DirectoryGrant[] {
  return records.map((record) => (record.id === next.id ? next : record));
}

// Builds the daemon's directory-grant service over its policy and state directory, with the
// audit lines going to the session audit files and the expiry timers of every stored grant
// armed. The state directory, the policy file, the control socket and the configured secret and
// sandbox state roots are protected paths: no grant may cover or lie inside them. The confinement layer checks its full protected
// lattice again when a session's rules are built.
export function startDirectoryGrants(input: {
  readonly stateDir: string;
  readonly policy: Policy;
  readonly policyPath: string;
  readonly clock: () => Date;
  readonly logger: Pick<Logger, "warn">;
  readonly env?: EnvironmentLike | undefined;
  // The configured roots that hold sandbox secrets and state; they may sit outside the state directory.
  readonly secretRoot?: string | undefined;
  readonly sandboxStateRoot?: string | undefined;
  readonly seams?: Partial<Pick<DirectoryGrantsOptions, "uid" | "timer" | "newId">> | undefined;
}): DirectoryGrants {
  const { stateDir, policy } = input;
  const home = input.env?.["HOME"];
  const xdg = input.env?.["XDG_CONFIG_HOME"];
  const service = new DirectoryGrants({
    stateDir,
    ceiling: directoryGrantCeilingOf(policy),
    allowUnrestrictedUnixSockets: policy.allowUnrestrictedUnixSockets === true,
    // The full never-grantable lattice at grant time (F-2): state dir (incl. the
    // muse-ssh-active dir), policy file, control socket, and the home-derived Muse
    // config / agent state / agent bin dirs the Landlock builder protects.
    protectedPaths: neverGrantablePaths(
      stateDir,
      [input.policyPath, controlSocketPath(stateDir), input.secretRoot, input.sandboxStateRoot].filter((path): path is string => path !== undefined),
      home !== undefined && home.startsWith("/") ? home : undefined,
      xdg !== undefined && xdg.startsWith("/") ? xdg : undefined,
    ),
    uid: process.getuid?.() ?? 0,
    clock: input.clock,
    audit: (line) => {
      appendAudit(stateDir, line);
    },
    logger: input.logger,
    ...input.seams,
  });
  ensureGrantOwnerKey(stateDir);
  service.restore();
  return service;
}
