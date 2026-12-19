// Per-phase egress contracts (Realm 20, E10). A confinement overlay (src/core/confinement-graph.ts) names the phases
// of a session and, for each, the exact host:port destinations that phase may reach. This module holds the session's
// current phase and applies that phase's contract as the effective egress rules:
//
//   - current() is the effective rule list. A sandbox created while a phase is current is rendered from it (the
//     existing egress seam: validateEgressAllow and renderNetworkPolicies in egress.ts, through the egressAllowSource
//     option of SessionExecution), and decide() refuses with EGRESS_DENIED any connection class it does not name.
//     Nothing outside the contract is admitted by the daemon's own decisions, and a phase with an empty contract admits
//     nothing (deny-all, S-20); a sandbox that is already running keeps the rules it was created with (see Known limit).
//   - switchTo() swaps the contract in one step. The new contract is validated first; the begin and end audit lines
//     of the switch (tool egress.phase.begin and egress.phase.end, joined by one correlation id, the revive pair's
//     shape) are written before the swap, so a failed audit write leaves the previous contract in force. A switch
//     is admitted only along an edge of the graph (a successor of the current phase): going back, skipping ahead and
//     an unknown phase are refused with POLICY_DENIED, and the refusal is audited as the same pair. Switching to the
//     current phase changes nothing and writes nothing.
//
// Known limit, recorded in docs/policy-reference.md: the pinned OpenShell CLI has no verb to change the network
// policy of a running sandbox (OQ-P4-10; a live policy set is an owner decision, not made here). A switch therefore
// governs the daemon's own egress decisions (the broker) at once and the sandbox network policy of the next sandbox
// create; it does not rewrite the policy of a sandbox that is already running. The contracts record which phase the
// sandbox was rendered from (renderForSandbox, called by each create) and sandboxState() reports it, so the egress-phase
// reply says whether the running sandbox applies the phase in force (applied) or still carries an earlier phase's rules
// until it is recreated (realm down, then realm up). The phase and that record are persisted per session through an
// EgressPhaseStore (egress-phase-store.ts) and read back when the contracts are built, so a daemon restart, an adoption or
// a down and up does not return the session to the initial phase.
//
// The same phase also scopes the other confinement dimensions (FF-C-5): a phase's `paths`, `tools` and `brokers` (src/runtime/
// phase-scope.ts) are held here beside its egress contract, so the one persisted, audited, hash-chained phase governs them all and
// a switch changes them together. scope() is what the capability gate and the daemon's admission seams read; admitPath() and
// admitBroker() are the checks the workspace file handlers and the broker call. When a switch is persisted (a store is configured)
// it also issues the retirement receipt of the phase it left (src/core/phase-retirement.ts), anchored to the switch's result line.
//
// Without a confinement overlay no controller exists and egress behaves exactly as before. The switch is synchronous
// and holds no timer, so it has no async boundary to bound.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { egressKey } from "../core/confinement-graph.js";
import type { ConfinementPhaseContract, EgressRule, Policy, ResolvedConfinement } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { issuePhaseRetirement, type PhaseRetirementReceipt } from "../core/phase-retirement.js";
import type { PinnedRoot } from "../fs/root.js";
import { newCorrelationId } from "../observe/ids.js";
import { validateEgressAllow } from "./egress.js";
import { egressPhaseStore, EGRESS_PHASE_END_TOOL, type EgressPhaseRecord, type EgressPhaseStore } from "./egress-phase-store.js";
import { admitPhaseBroker, admitPhasePath, scopeOfPhase, type PhaseScope } from "./phase-scope.js";

const AUDIT_BEGIN = "egress.phase.begin";
const AUDIT_END = EGRESS_PHASE_END_TOOL;

// The phase now in force and the rules it admits.
export interface EgressPhaseView {
  readonly phase: string;
  readonly rules: readonly EgressRule[];
  // The phases a switch may go to next, sorted.
  readonly next: readonly string[];
}

export interface EgressPhaseChange extends EgressPhaseView {
  readonly from: string;
  // False when the request named the phase already in force.
  readonly switched: boolean;
  // The retirement receipt of the phase left, present only for a switch that was persisted (src/core/phase-retirement.ts).
  readonly retirement?: PhaseRetirementReceipt;
}

export interface PhaseEgressContractsOptions {
  readonly sessionId: string;
  readonly resolved: ResolvedConfinement;
  // The audit writer of the session (appendAudit bound to the state directory). A throw refuses the switch.
  readonly audit: (input: AuditEntryInput) => void;
  readonly correlationId?: () => string;
  // Adds the live break-glass egress grants (Realm 20, E20) to the phase's rules. Absent, nothing is added. It is called on every
  // read, so a grant that has expired or been revoked is gone from the next call, and the phase's own contract is untouched.
  readonly widen?: (rules: readonly EgressRule[]) => readonly EgressRule[];
  // Where the phase and the sandbox's rendered phase are persisted. Absent, they live in memory only. A saved record whose
  // phase is not a phase of the graph is SCHEMA_INVALID: the session never silently returns to the initial phase.
  readonly store?: EgressPhaseStore;
}

// What the running sandbox's network policy was rendered from, against the phase in force.
export interface SandboxEgressState {
  // The phase the sandbox's network policy was rendered from at its create; null when no sandbox was rendered from these contracts.
  readonly sandboxPhase: string | null;
  // True only when that phase is the phase in force. False with a non-null sandboxPhase means the sandbox still carries
  // that earlier phase's rules until it is recreated; false with null means no sandbox exists to apply it, and the next create renders it.
  readonly appliedToSandbox: boolean;
}

export class PhaseEgressContracts {
  readonly #sessionId: string;
  readonly #audit: (input: AuditEntryInput) => void;
  readonly #correlationId: () => string;
  readonly #contracts: ReadonlyMap<string, readonly EgressRule[]>;
  readonly #phases: ReadonlyMap<string, ConfinementPhaseContract>;
  readonly #successors: ReadonlyMap<string, readonly string[]>;
  readonly #widen: (rules: readonly EgressRule[]) => readonly EgressRule[];
  readonly #store: EgressPhaseStore | undefined;
  // The record last read or written (undefined: none persisted yet). It is what a failed switch puts back.
  #record: EgressPhaseRecord | undefined;
  #phase: string;
  #rules: readonly EgressRule[];
  #sandboxPhase: string | null = null;

  // Validates every contract through the egress seam and starts in the initial phase. Throws SCHEMA_INVALID for a
  // rule the seam refuses, a duplicate phase, or an initial phase that is not one of the phases.
  constructor(options: PhaseEgressContractsOptions) {
    const contracts = new Map<string, readonly EgressRule[]>();
    const phases = new Map<string, ConfinementPhaseContract>();
    for (const phase of options.resolved.phases) {
      if (contracts.has(phase.id)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      contracts.set(phase.id, validateEgressAllow(phase.egress));
      phases.set(phase.id, phase);
    }
    const initial = contracts.get(options.resolved.initial);
    if (initial === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const successors = new Map<string, string[]>();
    for (const edge of options.resolved.edges) {
      if (!contracts.has(edge.from) || !contracts.has(edge.to)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      successors.set(edge.from, [...(successors.get(edge.from) ?? []), edge.to]);
    }
    for (const list of successors.values()) {
      list.sort();
    }
    this.#sessionId = options.sessionId;
    this.#audit = options.audit;
    this.#correlationId = options.correlationId ?? newCorrelationId;
    this.#contracts = contracts;
    this.#phases = phases;
    this.#successors = successors;
    this.#widen = options.widen ?? ((rules): readonly EgressRule[] => rules);
    this.#store = options.store;
    this.#phase = options.resolved.initial;
    this.#rules = initial;
    const saved = options.store?.read();
    if (saved !== undefined) {
      const savedRules = contracts.get(saved.phase);
      if (savedRules === undefined || (saved.sandboxPhase !== null && !contracts.has(saved.sandboxPhase))) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      this.#phase = saved.phase;
      this.#rules = savedRules;
      this.#sandboxPhase = saved.sandboxPhase;
      this.#record = saved;
    }
  }

  // The phase in force and its rules. The rules are the effective egress list: render them, never the policy's.
  current(): EgressPhaseView {
    return { phase: this.#phase, rules: this.#rules, next: this.#successors.get(this.#phase) ?? [] };
  }

  // The scopes of the phase in force beyond egress: the workspace paths, host capabilities and brokered capability ids it is
  // limited to. A dimension the phase does not scope is absent (the session-wide list applies).
  scope(): PhaseScope {
    const phase = this.#phases.get(this.#phase);
    return phase === undefined ? {} : scopeOfPhase(phase);
  }

  // Admits a file tool's target (relative to the bound workspace root) against the phase's `paths`, or throws POLICY_DENIED.
  admitPath(root: PinnedRoot, relPath: string): void {
    admitPhasePath(this.scope(), root, relPath);
  }

  // Admits a brokered capability id against the phase's `brokers`, or throws POLICY_DENIED.
  admitBroker(capabilityId: string): void {
    admitPhaseBroker(this.scope(), capabilityId);
  }

  // The rules in force now: the current phase's contract plus the live break-glass egress grants. A sandbox create renders
  // these, and decide() admits exactly these. With no live grant they equal current().rules.
  effective(): readonly EgressRule[] {
    return this.#widen(this.#rules);
  }

  // The rules a sandbox create renders (effective()), recording that the sandbox is rendered from the phase now in force. The
  // record is persisted before the rules are returned, so a failed write fails the create rather than leaving daemon and
  // sandbox disagreeing unrecorded.
  renderForSandbox(): readonly EgressRule[] {
    this.#persist(this.#phase, this.#phase);
    this.#sandboxPhase = this.#phase;
    return this.effective();
  }

  // Whether the sandbox's network policy is the phase in force's (see SandboxEgressState).
  sandboxState(): SandboxEgressState {
    return { sandboxPhase: this.#sandboxPhase, appliedToSandbox: this.#sandboxPhase === this.#phase };
  }

  // Admits a connection class (host and port) only when the rules in force name it (the current phase's contract and any live
  // break-glass grant). Throws EGRESS_DENIED otherwise. The host is matched case-insensitively, as the egress seam resolves it.
  decide(host: string, port: number): void {
    const wanted = egressKey({ host, port });
    if (!this.effective().some((rule) => egressKey(rule) === wanted)) {
      throw makeRealmError("EGRESS_DENIED");
    }
  }

  // Switches to a successor phase, swapping the contract in one assignment after the audit pair is written. An audit
  // write that fails stops the switch before the swap, and a refused switch writes its end line before it throws, so
  // a failure of that write supersedes the refusal (AUDIT_WRITE_FAILED): the caller never sees a refusal the log lacks.
  switchTo(target: string): EgressPhaseChange {
    const from = this.#phase;
    if (target === from) {
      return { ...this.current(), from, switched: false };
    }
    const correlationId = this.#correlationId();
    const path = `${from}->${target}`;
    this.#write(AUDIT_BEGIN, "ok", path, correlationId);
    const rules = this.#contracts.get(target);
    if (rules === undefined || !(this.#successors.get(from) ?? []).includes(target)) {
      this.#write(AUDIT_END, "POLICY_DENIED", path, correlationId);
      throw makeRealmError("POLICY_DENIED");
    }
    const before = this.#record;
    let linked: EgressPhaseRecord | undefined;
    let retirement: PhaseRetirementReceipt | undefined;
    try {
      linked = this.#persist(target, this.#sandboxPhase);
    } catch (error: unknown) {
      this.#write(AUDIT_END, error instanceof RealmError ? error.code : "AUDIT_WRITE_FAILED", path, correlationId);
      throw error;
    }
    try {
      const left = this.#phases.get(from);
      if (linked !== undefined && left !== undefined) {
        retirement = issuePhaseRetirement({ sessionId: this.#sessionId, phase: left, next: target, seq: linked.seq, prevLink: linked.prev, anchor: linked.digest });
      }
      // The result line carries the new link's digest: it is the anchor the persisted record is read back against.
      this.#write(AUDIT_END, "ok", path, correlationId, linked?.digest);
    } catch (error: unknown) {
      // The record must not run ahead of the contract in force: put the previous record back before the failure surfaces.
      this.#store?.restore(before);
      this.#record = before;
      throw error;
    }
    this.#phase = target;
    this.#rules = rules;
    return { ...this.current(), from, switched: true, ...(retirement === undefined ? {} : { retirement }) };
  }

  #persist(phase: string, sandboxPhase: string | null): EgressPhaseRecord | undefined {
    const written = this.#store?.write({ phase, sandboxPhase });
    this.#record = written;
    return written;
  }

  #write(tool: string, outcome: "ok" | ErrorCode, path: string, correlationId: string, sha256?: string): void {
    try {
      this.#audit({
        sessionId: this.#sessionId,
        tool,
        outcome,
        phase: tool === AUDIT_BEGIN ? "admission" : "result",
        path,
        correlationId,
        ...(sha256 === undefined ? {} : { sha256 }),
      });
    } catch (error: unknown) {
      throw error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    }
  }
}

// The session's contracts, or undefined when the policy merged no confinement overlay (egress is then unchanged). The
// audit pair of every switch goes to the session's audit file under the state directory.
export function phaseEgressFor(
  policy: Policy,
  sessionId: string,
  stateDir: string,
  widen?: (rules: readonly EgressRule[]) => readonly EgressRule[],
): PhaseEgressContracts | undefined {
  const resolved = policy.confinement?.resolved;
  if (resolved === undefined) {
    return undefined;
  }
  return new PhaseEgressContracts({
    sessionId,
    resolved,
    audit: (input) => {
      appendAudit(stateDir, input);
    },
    store: egressPhaseStore(stateDir, sessionId, resolved.initial),
    ...(widen === undefined ? {} : { widen }),
  });
}
