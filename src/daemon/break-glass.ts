// The break-glass service (Realm 20, E20): the daemon-owned, time-boxed, audited widening of a session's effective
// confinement. The pure rules are in src/core/break-glass.ts; this module owns what changes: the store under the state
// directory, the expiry timers, the clock and the audit lines.
//
//   request  records a PENDING request. It widens nothing: only an approval does.
//   approve  turns a pending request into an ACTIVE grant for at most maxTtlSeconds. It is the owner's action: the control
//            method that reaches it has no capability mapping and refuses a frame that carries a token
//            (src/daemon/break-glass-control.ts).
//   revoke   ends a pending request or an active grant at once; the effective rules revert on the same call.
//   expiry   is enforced twice. A timer ends the grant when its time is up, and every use derives the status from the clock
//            (statusAt), so a grant past its expiry is never applied even when the timer is late.
//
// Every request, approval, revocation and expiry is an audit pair (break-glass.<event>.begin and break-glass.<event>.end,
// joined by one correlation id): the begin line is written before the change, so a failed audit write stops the change; the
// end line carries the outcome, and a failed end line reverts the change. Both carry the record's digest, the actor's uid
// and the granted lifetime. The effective rules are always derived from the live records, so an expired or revoked grant
// leaves the rules exactly as they were before it.
//
// Known limit (docs/policy-reference.md, breakGlass): the pinned OpenShell CLI has no verb to change the network policy of a
// running sandbox, so an egress grant governs the daemon's own egress decisions at once and the sandbox network policy of the
// next sandbox create. A running sandbox that was created with a grant since ended is stopped at its next health probe and
// replaced at the next create (src/runtime/session-execution.ts); a path grant governs which workspaces may be bound.

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { redactString } from "../audit/redact.js";
import {
  breakGlassRecordDigest,
  breakGlassConfigOf,
  ceilingAllows,
  grantedTtlSeconds,
  liveGrants,
  parseBreakGlassGrant,
  parseReason,
  parseTtlSeconds,
  statusAt,
  widenEgress,
  widenPolicy,
  type BreakGlassConfig,
  type BreakGlassGrant,
  type BreakGlassRecord,
} from "../core/break-glass.js";
import { isPathInside } from "../core/confinement-graph.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import type { EgressRule, Policy } from "../contract/validate.js";
import { errnoOf } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { BreakGlassStore } from "../session/break-glass-store.js";
import { codeOf } from "./sessions.js";

// The most pending requests one session holds at once: requests widen nothing, but they are records and audit lines.
const MAX_PENDING = 16;
// The longest reason a record carries (the bound parseReason enforces on input).
const MAX_REASON_CHARS = 200;
// The most records one session's store keeps. The oldest finished records are dropped first; the audit log keeps them all.
const MAX_RECORDS = 64;

type BreakGlassEvent = "request" | "approve" | "revoke" | "expire";

// Starts a timer and returns the function that cancels it. The default is an unref'd setTimeout, so a pending expiry never
// keeps the daemon process alive; a test injects its own.
export type BreakGlassTimer = (callback: () => void, delayMs: number) => () => void;

const systemTimer: BreakGlassTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  handle.unref();
  return () => {
    clearTimeout(handle);
  };
};

export interface BreakGlassOptions {
  readonly stateDir: string;
  readonly config: BreakGlassConfig;
  // Paths a path grant may never cover or lie inside: the state directory, the policy file and the overlay file. A grant over
  // them would let a workspace be bound over the files that confine it.
  readonly protectedPaths: readonly string[];
  // The invoking uid recorded on every line: the daemon's own, the only uid the user-only control socket admits.
  readonly uid: number;
  readonly clock: () => Date;
  // The audit writer (appendAudit bound to the state directory). A throw refuses the change.
  readonly audit: (input: AuditEntryInput) => void;
  readonly logger: Pick<Logger, "warn">;
  readonly store?: BreakGlassStore;
  readonly timer?: BreakGlassTimer;
  readonly newId?: () => string;
  readonly correlationId?: () => string;
}

// What `status` reports: the settings in force and the counts that hold now.
export interface BreakGlassStatusView {
  readonly enabled: boolean;
  readonly maxTtlSeconds: number;
  readonly ceiling: readonly string[];
  readonly active: number;
  readonly pending: number;
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return path;
    }
    throw makeRealmError("POLICY_DENIED");
  }
}

export class BreakGlass {
  readonly #options: BreakGlassOptions;
  readonly #store: BreakGlassStore;
  readonly #timer: BreakGlassTimer;
  readonly #newId: () => string;
  readonly #correlationId: () => string;
  readonly #cache = new Map<string, readonly BreakGlassRecord[]>();
  readonly #cancels = new Map<string, () => void>();

  constructor(options: BreakGlassOptions) {
    this.#options = options;
    this.#store = options.store ?? new BreakGlassStore(options.stateDir);
    this.#timer = options.timer ?? systemTimer;
    this.#newId = options.newId ?? ((): string => `bg-${randomBytes(6).toString("hex")}`);
    this.#correlationId = options.correlationId ?? newCorrelationId;
  }

  // The settings in force (the policy's breakGlass key, as read at daemon start).
  get config(): BreakGlassConfig {
    return this.#options.config;
  }

  // Arms the expiry timer of every stored grant, so a daemon that restarts keeps enforcing (and records) the expiry of a
  // grant it did not see expire. A session whose store cannot be read is logged and widens nothing.
  restore(): void {
    for (const sessionId of this.#store.sessions()) {
      try {
        this.#records(sessionId);
      } catch (error: unknown) {
        this.#warn("break-glass.store_unreadable", sessionId, error);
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

  // The grants that widen the session's confinement now. The status is derived from the clock on every call, so an expired
  // grant is never returned, whether or not its timer has fired. A store that cannot be read widens nothing (and is logged).
  liveFor(sessionId: string): readonly BreakGlassRecord[] {
    try {
      return liveGrants(this.#records(sessionId), this.#nowMs());
    } catch (error: unknown) {
      this.#warn("break-glass.store_unreadable", sessionId, error);
      return [];
    }
  }

  // The egress rules with the session's live egress grants added; with none live, the rules unchanged.
  widenEgress(sessionId: string, rules: readonly EgressRule[]): readonly EgressRule[] {
    return widenEgress(rules, this.liveFor(sessionId));
  }

  // The policy with the session's live grants added; with none live, the same value.
  widenPolicy(sessionId: string, policy: Policy): Policy {
    return widenPolicy(policy, this.liveFor(sessionId));
  }

  // Records a pending request. It widens nothing. Refused with POLICY_DENIED when the feature is off, the grant is outside
  // the ceiling or covers a protected path, or the session already holds the most pending requests; SCHEMA_INVALID for a
  // malformed grant, reason or lifetime. A refusal after the parse is an audit pair too. The lifetime asked for may exceed
  // maxTtlSeconds: the grant is capped when it is approved.
  request(sessionId: string, input: { readonly grant: unknown; readonly reason: unknown; readonly ttlSeconds: unknown }): BreakGlassRecord {
    const grant = parseBreakGlassGrant(input.grant);
    // Redaction can lengthen a text, so the stored reason is cut back to the bound a stored record must keep.
    const reason = redactString(parseReason(input.reason)).slice(0, MAX_REASON_CHARS);
    const ttlSeconds = parseTtlSeconds(input.ttlSeconds);
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const resolved = this.#resolve(grant);
    const record: BreakGlassRecord = {
      id: this.#newId(),
      sessionId,
      kind: grant.kind,
      grant: (resolved ?? grant).grant,
      reason,
      requestedTtlSeconds: ttlSeconds,
      requestedAt: this.#clock().toISOString(),
      requestedBy: this.#options.uid,
      status: "pending",
    };
    const now = this.#nowMs();
    const pending = previous.filter((entry) => statusAt(entry, now) === "pending").length;
    const refusal = this.#refusalOf(resolved) ?? (pending >= MAX_PENDING ? "POLICY_DENIED" : undefined);
    if (refusal !== undefined) {
      return this.#refuse("request", record, ttlSeconds, refusal);
    }
    this.#change(sessionId, "request", record, ttlSeconds, [...this.#pruned(previous, now), record], previous);
    return record;
  }

  // Turns a pending request into an active grant: the owner's decision. The lifetime is the approver's, else the requested
  // one, and never above maxTtlSeconds. The grant is checked against the ceiling and the protected paths again, and a path
  // is resolved again: one that no longer resolves to the same directory is refused. A request that is not pending (active,
  // expired, revoked, lapsed) is refused with POLICY_DENIED; an unknown id is SCHEMA_INVALID.
  approve(sessionId: string, requestId: string, ttlSeconds?: number): BreakGlassRecord {
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record = this.#find(previous, requestId);
    const now = this.#clock();
    const ttl = grantedTtlSeconds(this.#options.config, record.requestedTtlSeconds, ttlSeconds);
    const grant = parseBreakGlassGrant(record.grant);
    const resolved = this.#resolve(grant);
    const refusal =
      statusAt(record, now.getTime()) !== "pending"
        ? "POLICY_DENIED"
        : this.#refusalOf(resolved) ?? (resolved?.grant === record.grant ? undefined : "POLICY_DENIED");
    if (refusal !== undefined) {
      return this.#refuse("approve", record, ttl, refusal);
    }
    const active: BreakGlassRecord = {
      ...record,
      status: "active",
      approvedAt: now.toISOString(),
      approvedBy: this.#options.uid,
      ttlSeconds: ttl,
      expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    };
    this.#change(sessionId, "approve", active, ttl, replace(previous, active), previous);
    this.#arm(sessionId, active);
    return active;
  }

  // Ends a pending request or an active grant at once. The effective rules revert on this call. A record that is already
  // finished is refused with POLICY_DENIED.
  revoke(sessionId: string, requestId: string): BreakGlassRecord {
    this.sweep(sessionId);
    const previous = this.#records(sessionId);
    const record = this.#find(previous, requestId);
    const status = statusAt(record, this.#nowMs());
    const ttl = record.ttlSeconds ?? record.requestedTtlSeconds;
    if (status !== "pending" && status !== "active") {
      return this.#refuse("revoke", record, ttl, "POLICY_DENIED");
    }
    const revoked: BreakGlassRecord = { ...record, status: "revoked", endedAt: this.#clock().toISOString() };
    this.#change(sessionId, "revoke", revoked, ttl, replace(previous, revoked), previous);
    this.#cancel(record.id);
    return revoked;
  }

  // Records the expiry of every grant whose time is up, one audit pair each. It never throws for a record it cannot end (the
  // failure is logged and the next sweep retries): such a grant is already past its expiry, so statusAt never applies it.
  // A store that cannot be read throws, so a control request fails closed.
  sweep(sessionId: string): void {
    const now = this.#nowMs();
    for (const record of this.#records(sessionId)) {
      if (record.status !== "active" || statusAt(record, now) !== "expired") {
        continue;
      }
      const previous = this.#records(sessionId);
      const expired: BreakGlassRecord = { ...record, status: "expired", endedAt: this.#clock().toISOString() };
      try {
        this.#change(sessionId, "expire", expired, record.ttlSeconds ?? 0, replace(previous, expired), previous);
        this.#cancel(record.id);
      } catch (error: unknown) {
        this.#warn("break-glass.expire_failed", sessionId, error);
      }
    }
  }

  // The session's records with the status that holds now.
  list(sessionId: string): readonly BreakGlassRecord[] {
    this.sweep(sessionId);
    const now = this.#nowMs();
    return this.#records(sessionId).map((record) => ({ ...record, status: statusAt(record, now) }));
  }

  // The settings in force and the counts of live grants and pending requests.
  status(sessionId: string): BreakGlassStatusView {
    const records = this.list(sessionId);
    const { config } = this.#options;
    return {
      enabled: config.enabled,
      maxTtlSeconds: config.maxTtlSeconds,
      ceiling: config.ceiling.map((entry) => entry.grant),
      active: records.filter((record) => record.status === "active").length,
      pending: records.filter((record) => record.status === "pending").length,
    };
  }

  #nowMs(): number {
    return this.#clock().getTime();
  }

  #clock(): Date {
    return this.#options.clock();
  }

  #warn(event: string, sessionId: string, error: unknown): void {
    this.#options.logger.warn(event, { sessionId, code: codeOf(error) });
  }

  // The session's records, read once and then held: the daemon is the only writer. The first read arms the expiry timer of
  // every stored active grant.
  #records(sessionId: string): readonly BreakGlassRecord[] {
    const cached = this.#cache.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const loaded = this.#store.load(sessionId);
    this.#cache.set(sessionId, loaded);
    for (const record of loaded) {
      if (record.status === "active") {
        this.#arm(sessionId, record);
      }
    }
    return loaded;
  }

  #find(records: readonly BreakGlassRecord[], requestId: string): BreakGlassRecord {
    const record = records.find((entry) => entry.id === requestId);
    if (record === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return record;
  }

  #arm(sessionId: string, record: BreakGlassRecord): void {
    this.#cancel(record.id);
    const delay = Math.max(0, Date.parse(record.expiresAt ?? "") - this.#nowMs());
    this.#cancels.set(
      record.id,
      this.#timer(() => {
        this.#cancels.delete(record.id);
        try {
          this.sweep(sessionId);
        } catch (error: unknown) {
          this.#warn("break-glass.expire_failed", sessionId, error);
        }
      }, Number.isNaN(delay) ? 0 : delay),
    );
  }

  #cancel(id: string): void {
    this.#cancels.get(id)?.();
    this.#cancels.delete(id);
  }

  // A path grant resolved to the directory it names now (a symlink is followed, so the ceiling and the protected paths are
  // judged on the real path); undefined for a path that is not a directory. An egress grant is its own resolution.
  #resolve(grant: BreakGlassGrant): BreakGlassGrant | undefined {
    if (grant.kind === "egress") {
      return grant;
    }
    try {
      return { kind: "path", grant: bindRoot(grant.grant).realPath };
    } catch (error: unknown) {
      if (codeOf(error) === "POLICY_DENIED") {
        return undefined;
      }
      throw error;
    }
  }

  // The code a grant is refused with, or undefined when it may be requested or approved: the feature is on, the grant
  // resolved, it is inside the ceiling, and it does not cover or lie inside a protected path.
  #refusalOf(resolved: BreakGlassGrant | undefined): ErrorCode | undefined {
    const { config, protectedPaths } = this.#options;
    if (!config.enabled || resolved === undefined || !ceilingAllows(config, resolved)) {
      return "POLICY_DENIED";
    }
    if (resolved.kind === "path") {
      const covered = protectedPaths.some((protectedPath) => {
        const real = realOrSelf(protectedPath);
        return isPathInside(resolved.grant, real) || isPathInside(real, resolved.grant);
      });
      return covered ? "POLICY_DENIED" : undefined;
    }
    return undefined;
  }

  // Writes the audit pair of a refused decision and throws the refusal.
  #refuse(event: BreakGlassEvent, record: BreakGlassRecord, ttl: number, code: ErrorCode): never {
    this.#pair(event, record, ttl, () => {
      throw makeRealmError(code);
    });
    throw makeRealmError(code);
  }

  // The finished records beyond the keep limit are dropped, oldest first, so the store stays bounded.
  #pruned(records: readonly BreakGlassRecord[], now: number): readonly BreakGlassRecord[] {
    const surplus = records.length + 1 - MAX_RECORDS;
    if (surplus <= 0) {
      return records;
    }
    let dropped = 0;
    return records.filter((record) => {
      const finished = statusAt(record, now) !== "pending" && statusAt(record, now) !== "active";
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
    event: BreakGlassEvent,
    subject: BreakGlassRecord,
    ttl: number,
    next: readonly BreakGlassRecord[],
    previous: readonly BreakGlassRecord[],
  ): void {
    this.#pair(
      event,
      subject,
      ttl,
      () => {
        this.#store.save(sessionId, next);
        this.#cache.set(sessionId, next);
      },
      () => {
        this.#cache.set(sessionId, previous);
        this.#store.save(sessionId, previous);
      },
    );
  }

  // The begin line, the work, then the end line. A throwing begin line stops the work; a throwing work writes its end line with
  // the failure code and rethrows; a throwing end line after finished work runs the undo and rethrows.
  #pair(event: BreakGlassEvent, subject: BreakGlassRecord, ttl: number, work: () => void, undo?: () => void): void {
    const correlationId = this.#correlationId();
    const line = (suffix: "begin" | "end", outcome: "ok" | ErrorCode): void => {
      this.#options.audit({
        sessionId: subject.sessionId,
        tool: `break-glass.${event}.${suffix}`,
        outcome,
        phase: suffix === "begin" ? "admission" : "result",
        path: `${subject.id} ${subject.kind}:${subject.grant} uid=${String(this.#options.uid)} ttl=${String(ttl)}`,
        sha256: breakGlassRecordDigest(subject),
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
      undo?.();
      throw error;
    }
  }
}

function replace(records: readonly BreakGlassRecord[], next: BreakGlassRecord): readonly BreakGlassRecord[] {
  return records.map((record) => (record.id === next.id ? next : record));
}

// Builds the daemon's break-glass service over its policy and state directory, with the audit lines going to the session audit
// files and the expiry timers of every stored grant armed. The policy file, the overlay file and the state directory are
// protected paths: no path grant may cover or lie inside them.
export function startBreakGlass(input: {
  readonly stateDir: string;
  readonly policy: Policy;
  readonly policyPath: string;
  readonly clock: () => Date;
  readonly logger: Pick<Logger, "warn">;
  readonly seams?: Partial<Pick<BreakGlassOptions, "uid" | "timer" | "newId">> | undefined;
}): BreakGlass {
  const { stateDir, policy } = input;
  const service = new BreakGlass({
    stateDir,
    config: breakGlassConfigOf(policy),
    protectedPaths: [stateDir, input.policyPath, ...[policy.confinement?.overlayPath, policy.confinement?.graphPath, policy.confinement?.parityPath].filter((path): path is string => path !== undefined)],
    uid: process.getuid?.() ?? 0,
    clock: input.clock,
    audit: (line) => {
      appendAudit(stateDir, line);
    },
    logger: input.logger,
    ...input.seams,
  });
  service.restore();
  return service;
}
