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
//           never-grantable lattice, and only then written — a refusal grants nothing.
//   revoke  ends a grant at once. The tool router reads live records on every call, so a
//           revoked grant's prefix stops resolving on the same call; a confined process or
//           sandbox that already holds the directory keeps it until it exits (Landlock
//           rulesets are immutable once applied and the driver does not unmount live
//           containers), which the CLI states when it revokes.
//   expiry  is enforced twice, as break-glass enforces it: a timer records the expiry, and
//           every use derives the status from the clock, so an expired grant never applies
//           even when the timer is late, and a daemon restart cannot resurrect one.
//
// Every grant, revocation and expiry is an audit pair (grant-dir.<event>.begin and
// grant-dir.<event>.end, joined by one correlation id): the begin line is written before
// the change, so a failed audit write stops the change; the end line carries the outcome,
// and a failed end line reverts the change. Both carry the record's digest and the actor's
// uid. The effective access is always derived from the live records, so an expired or
// revoked grant leaves every enforcement exactly as it was before it.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { redactString } from "../audit/redact.js";
import type { DirectoryGrant, DirectoryGrantCeilingPolicy, DirectoryGrantLifetime, Policy } from "../contract/validate.js";
import {
  activeDirectoryGrants,
  assertGrantable,
  directoryGrantCeilingOf,
  directoryGrantDigest,
  grantStatusAt,
  overlapsProtectedPath,
  parseDirectoryGrantScope,
  parseGrantReason,
  parseGrantTtlSeconds,
} from "../core/directory-grants.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { bindRoot } from "../fs/root.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { DirectoryGrantStore, ensureGrantOwnerKey, neverGrantablePaths, readGrantOwnerKey } from "../session/directory-grant-store.js";
import { controlSocketPath, type EnvironmentLike } from "../session/paths.js";
import { codeOf } from "./sessions.js";

// The longest reason a record carries (the bound parseReason enforces on input).
const MAX_REASON_CHARS = 200;
// The most records one session's store keeps. The oldest finished records are dropped first; the audit log keeps them all.
const MAX_RECORDS = 64;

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
    const expected = Buffer.from(readGrantOwnerKey(this.#options.stateDir));
    const actual = Buffer.from(presented);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // The grants that widen the session's access now. The status is derived from the clock on
  // every call, so an expired grant is never returned, whether or not its timer has fired.
  // A store that cannot be read widens nothing (and is logged).
  activeFor(sessionId: string): readonly DirectoryGrant[] {
    try {
      // The enforcement-side lattice check: a stored record overlapping the
      // never-grantable set widens nothing at the tool router either, however it was
      // written. list() still reports the record itself.
      return activeDirectoryGrants(this.#records(sessionId), this.#nowMs()).filter(
        (record) => !overlapsProtectedPath(record.path, this.#options.protectedPaths),
      );
    } catch (error: unknown) {
      this.#warn("directory-grants.store_unreadable", sessionId, error);
      return [];
    }
  }

  // Grants one directory to the session: the owner action. The path is canonicalized and
  // pinned first (bindRoot refuses a path that is not a directory with POLICY_DENIED), then
  // the pure grant-time checks run (ceiling, the protected lattice, the duplicate rule), and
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
    const lifetime: DirectoryGrantLifetime =
      input.lifetime === undefined || input.lifetime.kind === "session"
        ? { kind: "session" }
        : input.lifetime.kind === "standing"
          ? { kind: "standing" }
          : { kind: "ttl", expiresAt: nowMs + parseGrantTtlSeconds(input.lifetime.ttlSeconds, this.#options.ceiling) * 1000 };
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record: DirectoryGrant = {
      id: this.#newId(),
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
    try {
      assertGrantable({
        path: pinned.realPath,
        workspaceRoot,
        protectedPaths: this.#options.protectedPaths,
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
  // SCHEMA_INVALID.
  revoke(sessionId: string, grantId: string): DirectoryGrant {
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record = this.#find(previous, grantId);
    if (grantStatusAt(record, this.#nowMs()) !== "active") {
      return this.#refuse("revoke", record, "POLICY_DENIED");
    }
    const revoked: DirectoryGrant = { ...record, state: "revoked", revokedAt: this.#nowMs(), revokedByUid: this.#options.uid };
    this.#change(sessionId, "revoke", revoked, replace(previous, revoked), previous);
    this.#cancel(record.id);
    return revoked;
  }

  // Records the expiry of every TTL grant whose time is up, one audit pair each. It never
  // throws for a record it cannot end (the failure is logged and the next sweep retries):
  // such a grant is already past its expiry, so grantStatusAt never applies it. A store
  // that cannot be read throws, so a control request fails closed.
  sweep(sessionId: string): void {
    const now = this.#nowMs();
    for (const record of this.#records(sessionId)) {
      if (record.state !== "active" || grantStatusAt(record, now) !== "expired") {
        continue;
      }
      const previous = this.#records(sessionId);
      const expired: DirectoryGrant = { ...record, state: "expired" };
      try {
        this.#change(sessionId, "expire", expired, replace(previous, expired), previous);
        this.#cancel(record.id);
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

  #nowMs(): number {
    return this.#options.clock().getTime();
  }

  #warn(event: string, sessionId: string, error: unknown): void {
    this.#options.logger.warn(event, { sessionId, code: codeOf(error) });
  }

  // The session's records, read once and then held: the daemon is the only writer. The
  // first read arms the expiry timer of every stored active TTL grant.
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
    if (record.lifetime.kind !== "ttl") {
      return;
    }
    this.#cancel(record.id);
    const delay = Math.max(0, record.lifetime.expiresAt - this.#nowMs());
    this.#cancels.set(
      record.id,
      this.#timer(() => {
        this.#cancels.delete(record.id);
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
  // write, and a failed end line puts the previous list back (in memory first, so a failure of the second write still
  // leaves nothing widened).
  #change(
    sessionId: string,
    event: DirectoryGrantEvent,
    subject: DirectoryGrant,
    next: readonly DirectoryGrant[],
    previous: readonly DirectoryGrant[],
  ): void {
    this.#pair(
      event,
      subject,
      () => {
        this.#store.save(sessionId, next);
        this.#cache.set(sessionId, next);
      },
      () => {
        this.#cache.set(sessionId, previous);
        try {
          this.#store.save(sessionId, previous);
        } catch (error: unknown) {
          // Disk still holds the new list, so the cache follows disk instead of
          // diverging from it until restart; #pair logs the undo failure.
          this.#cache.set(sessionId, next);
          throw error;
        }
      },
    );
  }

  // The begin line, the work, then the end line. A throwing begin line stops the work; a throwing work writes its end line with
  // the failure code and rethrows; a throwing end line after finished work runs the undo and rethrows.
  #pair(event: DirectoryGrantEvent, subject: DirectoryGrant, work: () => void, undo?: () => void): void {
    const correlationId = this.#correlationId();
    const lifetime =
      subject.lifetime.kind === "ttl" ? `ttl:${String(subject.lifetime.expiresAt)}` : subject.lifetime.kind;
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
    try {
      line("end", "ok");
    } catch (error: unknown) {
      try {
        undo?.();
      } catch (undoError: unknown) {
        // Contained like sweep's per-record failures: the undo write failure is
        // logged, never masks the audit failure that triggered the undo.
        this.#warn("directory-grants.undo_failed", subject.sessionId, undoError);
      }
      throw error;
    }
  }
}

function replace(records: readonly DirectoryGrant[], next: DirectoryGrant): readonly DirectoryGrant[] {
  return records.map((record) => (record.id === next.id ? next : record));
}

// Builds the daemon's directory-grant service over its policy and state directory, with the
// audit lines going to the session audit files and the expiry timers of every stored grant
// armed. The state directory, the policy file and the control socket are protected paths:
// no grant may cover or lie inside them. The confinement layer checks its full protected
// lattice again when a session's rules are built.
export function startDirectoryGrants(input: {
  readonly stateDir: string;
  readonly policy: Policy;
  readonly policyPath: string;
  readonly clock: () => Date;
  readonly logger: Pick<Logger, "warn">;
  readonly env?: EnvironmentLike | undefined;
  readonly seams?: Partial<Pick<DirectoryGrantsOptions, "uid" | "timer" | "newId">> | undefined;
}): DirectoryGrants {
  const { stateDir, policy } = input;
  const home = input.env?.["HOME"];
  const xdg = input.env?.["XDG_CONFIG_HOME"];
  const service = new DirectoryGrants({
    stateDir,
    ceiling: directoryGrantCeilingOf(policy),
    // The full never-grantable lattice at grant time (F-2): state dir (incl. the
    // muse-ssh-active dir), policy file, control socket, and the home-derived Muse
    // config / agent state / agent bin dirs the Landlock builder protects.
    protectedPaths: neverGrantablePaths(
      stateDir,
      [input.policyPath, controlSocketPath(stateDir)],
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
