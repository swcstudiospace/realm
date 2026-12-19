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
// create; it does not rewrite the policy of a sandbox that is already running. Each create renders through
// renderForSandbox(), which reads only, and records the phase it rendered once the sandbox exists (its `created` call), so
// sandboxState() reports what the running sandbox was rendered from and the egress-phase
// reply says whether the running sandbox applies the phase in force (applied) or still carries an earlier phase's rules
// until it is recreated (realm down, then realm up). The phase and that record are persisted per session through an
// EgressPhaseStore (egress-phase-store.ts) and read back when the contracts are built, so a daemon restart, an adoption or
// a down and up does not return the session to the initial phase.
//
// Without a confinement overlay no controller exists and egress behaves exactly as before. The switch is synchronous
// and holds no timer, so it has no async boundary to bound.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { egressKey } from "../core/confinement-graph.js";
import type { EgressRule, Policy, ResolvedConfinement } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import { validateEgressAllow, type SandboxEgressRender } from "./egress.js";
import { egressPhaseStore, type EgressPhaseStore } from "./egress-phase-store.js";

const AUDIT_BEGIN = "egress.phase.begin";
const AUDIT_END = "egress.phase.end";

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
  readonly #successors: ReadonlyMap<string, readonly string[]>;
  readonly #widen: (rules: readonly EgressRule[]) => readonly EgressRule[];
  readonly #store: EgressPhaseStore | undefined;
  #phase: string;
  #rules: readonly EgressRule[];
  #sandboxPhase: string | null = null;

  // Validates every contract through the egress seam and starts in the initial phase. Throws SCHEMA_INVALID for a
  // rule the seam refuses, a duplicate phase, or an initial phase that is not one of the phases.
  constructor(options: PhaseEgressContractsOptions) {
    const contracts = new Map<string, readonly EgressRule[]>();
    for (const phase of options.resolved.phases) {
      if (contracts.has(phase.id)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      contracts.set(phase.id, validateEgressAllow(phase.egress));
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
    }
  }

  // The phase in force and its rules. The rules are the effective egress list: render them, never the policy's.
  current(): EgressPhaseView {
    return { phase: this.#phase, rules: this.#rules, next: this.#successors.get(this.#phase) ?? [] };
  }

  // The rules in force now: the current phase's contract plus the live break-glass egress grants. A sandbox create renders
  // these, and decide() admits exactly these. With no live grant they equal current().rules.
  effective(): readonly EgressRule[] {
    return this.#widen(this.#rules);
  }

  // The rules a sandbox create renders (effective()), read without writing anything. Its `created` call, made by the create
  // only once the sandbox exists and is verified, records that the sandbox was rendered from the phase in force at this read
  // (not at the call), persisting before the in-memory record changes; a failed write throws, and the create then removes the
  // sandbox rather than leaving daemon and sandbox disagreeing unrecorded.
  renderForSandbox(): SandboxEgressRender {
    const rendered = this.#phase;
    return {
      rules: this.effective(),
      created: (): void => {
        this.#persist(this.#phase, rendered);
        this.#sandboxPhase = rendered;
      },
    };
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
    try {
      this.#persist(target, this.#sandboxPhase);
    } catch (error: unknown) {
      this.#write(AUDIT_END, error instanceof RealmError ? error.code : "AUDIT_WRITE_FAILED", path, correlationId);
      throw error;
    }
    try {
      this.#write(AUDIT_END, "ok", path, correlationId);
    } catch (error: unknown) {
      // The record must not run ahead of the contract in force: put the previous phase back before the failure surfaces. When
      // that restore cannot be written either, the record stays at the target and a restart would come back there, so the
      // contract in force follows the record (the audit pair's missing end is reconciled at daemon start). The audit failure is
      // the one reported either way.
      try {
        this.#persist(from, this.#sandboxPhase);
      } catch {
        this.#phase = target;
        this.#rules = rules;
      }
      throw error;
    }
    this.#phase = target;
    this.#rules = rules;
    return { ...this.current(), from, switched: true };
  }

  #persist(phase: string, sandboxPhase: string | null): void {
    this.#store?.write({ phase, sandboxPhase });
  }

  #write(tool: string, outcome: "ok" | ErrorCode, path: string, correlationId: string): void {
    try {
      this.#audit({
        sessionId: this.#sessionId,
        tool,
        outcome,
        phase: tool === AUDIT_BEGIN ? "admission" : "result",
        path,
        correlationId,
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
    store: egressPhaseStore(stateDir, sessionId),
    ...(widen === undefined ? {} : { widen }),
  });
}
