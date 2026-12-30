// The confinement proof on demand (Realm 20, E16): gathers, at request time, the evidence the pure contract
// (src/core/confinement-proof.ts) issues a proof from. The daemon owns the evidence, so the control method
// `confinement-proof` answers here; `realm confinement prove` falls back to the same builder with no daemon, and every item
// that needs a live session is then reported `unproven`.
//
// Evidence, and where each item comes from:
//   - the policy file as written and the overlay named by confinement.overlayPath, compared with the E4 compare();
//   - the egress rules in force: the session handle's phase contract plus the live break-glass grants (E20);
//   - the hardening verdict of the live container, through the existing adoption verdict seam (verdictOf over the libpod
//     inspect, the same check the create path and the startup reap apply: rootless, not privileged, seccomp profile, capability
//     drop, image digest, mounts);
//   - the configured image and the break-glass grants in force.

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { EgressRule, Policy, SessionRecord } from "../contract/validate.js";
import { breakGlassConfigOf } from "../core/break-glass.js";
import { compare, inventoryOf } from "../core/confinement-derive.js";
import { parseConfinementOverlay } from "../core/confinement-graph.js";
import {
  issueConfinementProof,
  type ComparisonEvidence,
  type ConfinementProof,
  type SandboxEvidence,
} from "../core/confinement-proof.js";
import { makeRealmError } from "../core/errors.js";
import { loadBasePolicyFile, readConfinementParity } from "../core/policy.js";
import type { State } from "../core/states.js";
import { withTimeout } from "../core/timeout.js";
import type { RealmHandle } from "../realm/compose.js";
import type { PhaseEgressContracts } from "../runtime/egress-contract.js";
import type { SessionContainers } from "../runtime/session-execution.js";
import type { InspectedCandidate, ReapVerdict } from "../session/reap.js";
import type { SessionStore } from "../session/store.js";
import type { BreakGlass } from "./break-glass.js";
import type { ControlId, ControlReply } from "./channel.js";
import { codeOf } from "./sessions.js";

// The bound of the container inspect the sandbox evidence reads.
const INSPECT_TIMEOUT_MS = 5_000;

// What the policy file says, read now: its own egress grants and the overlay comparison.
interface PolicyEvidence {
  readonly baseEgress: readonly EgressRule[] | undefined;
  readonly comparison: ComparisonEvidence;
}

function readOverlayText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Reads the policy file as written (before any overlay is merged) and compares the overlay it names, if any. A file that
// cannot be loaded now is unavailable; an overlay that cannot be read, or is malformed, is a fault carrying the catalogue code.
function policyEvidenceOf(policyPath: string, readBase: (path: string) => Policy = loadBasePolicyFile): PolicyEvidence {
  let base: Policy;
  try {
    base = readBase(policyPath);
  } catch {
    return { baseEgress: undefined, comparison: { kind: "unavailable" } };
  }
  const overlayPath = base.confinement?.overlayPath;
  if (overlayPath === undefined) {
    return { baseEgress: base.egressAllow, comparison: { kind: "none" } };
  }
  try {
    if (!isAbsolute(overlayPath)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const overlay = parseConfinementOverlay(readOverlayText(overlayPath));
    return { baseEgress: base.egressAllow, comparison: { kind: "report", report: compare(overlay, inventoryOf(base), readConfinementParity(base)) } };
  } catch (error: unknown) {
    return { baseEgress: base.egressAllow, comparison: { kind: "fault", code: codeOf(error) } };
  }
}

export interface SandboxEvidenceDeps {
  readonly store: Pick<SessionStore, "load">;
  readonly libpod: Pick<SessionContainers, "inspectContainer">;
  // The adoption verdict (adoptionVerdictOver in src/daemon/startup.ts): the hardening verifier over one inspect.
  readonly verdict: (record: SessionRecord, candidate: InspectedCandidate) => Promise<ReapVerdict>;
  readonly timeoutMs?: number;
}

// The hardening evidence of a session's live container: verified when the verdict accepts it, failed with the property the
// verdict names, or unproven when there is no container to inspect or the record or the inspect cannot be read.
export function sandboxEvidenceOver(deps: SandboxEvidenceDeps): (sessionId: string) => Promise<SandboxEvidence> {
  return async (sessionId: string): Promise<SandboxEvidence> => {
    try {
      const record = deps.store.load(sessionId);
      const containerId = record?.containerId;
      if (record === null || containerId === undefined || containerId === null) {
        return { kind: "unproven", reason: "no-container" };
      }
      const inspect = await withTimeout(deps.libpod.inspectContainer(containerId), deps.timeoutMs ?? INSPECT_TIMEOUT_MS, "PODMAN_MACHINE_DOWN");
      const verdict = await deps.verdict(record, { containerId, labels: {}, inspect });
      return verdict.ok ? { kind: "verified" } : { kind: "failed", property: verdict.property };
    } catch {
      return { kind: "unproven", reason: "unreadable" };
    }
  };
}

// The live session a proof is built for: its state and its phase egress contracts (absent without a confinement overlay).
export interface ProofSession {
  readonly state: State;
  readonly egress: Pick<PhaseEgressContracts, "current" | "effective" | "sandboxState"> | undefined;
}

export interface ConfinementProofDeps {
  // The daemon's policy, as loaded (the overlay merged, no break-glass grant).
  readonly policy: Policy;
  readonly policyPath: string;
  // The configured image reference; undefined when unknown.
  readonly image: string | undefined;
  readonly clock: () => Date;
  // The break-glass service; absent when no daemon is asked, and the break-glass check is then unproven.
  readonly breakGlass?: Pick<BreakGlass, "config" | "liveFor" | "widenEgress">;
  readonly sandbox: (sessionId: string) => Promise<SandboxEvidence>;
  readonly readBasePolicy?: (path: string) => Policy;
}

// Builds the proof of one session. `session` is the live session; undefined when the session is not admitted, and
// "no-daemon" when no daemon answers. Anything that needs a live session is then unproven, so the proof is never PASS.
export async function buildConfinementProof(
  deps: ConfinementProofDeps,
  sessionId: string,
  session: ProofSession | "no-daemon" | undefined,
): Promise<ConfinementProof> {
  const evidence = policyEvidenceOf(deps.policyPath, deps.readBasePolicy);
  const live = typeof session === "object" ? session : undefined;
  let sandbox: SandboxEvidence;
  if (live === undefined) {
    sandbox = { kind: "unproven", reason: session === "no-daemon" ? "no-daemon" : "no-session" };
  } else {
    sandbox = live.state === "active" ? await deps.sandbox(sessionId) : { kind: "unproven", reason: "not-active" };
  }
  const rules =
    live === undefined
      ? undefined
      : live.egress?.effective() ?? deps.breakGlass?.widenEgress(sessionId, deps.policy.egressAllow) ?? deps.policy.egressAllow;
  return issueConfinementProof({
    now: deps.clock(),
    sessionId,
    policy: deps.policy,
    baseEgress: evidence.baseEgress,
    comparison: evidence.comparison,
    egress:
      rules === undefined
        ? undefined
        : {
            phase: live?.egress?.current().phase ?? null,
            rules,
            // A sandbox that exists and carries another phase's rules is not the phase in force: the proof cannot vouch for it.
            ...(live?.egress === undefined || live.egress.sandboxState().sandboxPhase === null
              ? {}
              : { appliedToSandbox: live.egress.sandboxState().appliedToSandbox }),
          },
    sandbox,
    image: deps.image,
    breakGlass: {
      config: deps.breakGlass?.config ?? breakGlassConfigOf(deps.policy),
      live: deps.breakGlass?.liveFor(sessionId),
    },
  });
}

// Answers the confinement-proof control method for the resolved session: the session's live state and egress contracts when it
// is admitted, else the proof with every live-session item unproven.
export async function runConfinementProof(
  id: ControlId,
  deps: ConfinementProofDeps,
  resolved: { readonly sessionId: string; readonly entry: { readonly handle: Pick<RealmHandle, "controller" | "egress"> } | null },
): Promise<ControlReply> {
  const handle = resolved.entry?.handle;
  const session = handle === undefined ? undefined : { state: handle.controller.snapshot().state, egress: handle.egress };
  return { id, result: await buildConfinementProof(deps, resolved.sessionId, session) };
}
