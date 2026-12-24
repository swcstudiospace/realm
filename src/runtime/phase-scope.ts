// The per-phase scopes of the confinement dimensions beyond egress (Realm 20, E4, FF-C-5). A confinement overlay phase
// (src/core/confinement-graph.ts) may carry `paths`, `tools` and `brokers`; while that phase is in force the daemon admits only
// what each present list names, and a dimension the phase leaves out stays at the session-wide list the policy merge already
// narrowed. PhaseEgressContracts (egress-contract.ts) holds the phase in force and hands its scope to the existing admission
// seams, so one persisted, audited, hash-chained phase governs every dimension and a switch changes them all at once:
//
//   tools    the capability gate (src/capability/gate.ts) refuses a call whose capability the phase does not list;
//   brokers  the broker (src/daemon/broker-core.ts) refuses a capability id the phase does not list, before any credential is resolved;
//   paths    the workspace file handlers (src/tools/workspace.ts) refuse a read, list, write or edit whose canonical target lies
//            outside every path the phase lists.
//
// Known limits, recorded in docs/policy-reference.md: `paths` scope the four file tools only. An exec, a run_code or a git call
// runs in the sandbox or the bound workspace as a whole, so they are held back by the `tools` list (exec.argv, exec.shell,
// fs.write), not by `paths`; a path scope is not containment against a process the phase may start.
// Every refusal is POLICY_DENIED and writes no admission line, as every refusal before admission does.

import { join } from "node:path";
import type { ConfinementPhaseContract } from "../contract/validate.js";
import { isPathInside } from "../core/confinement-graph.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { canonicalize } from "../fs/canonicalize.js";
import { bindRoot, type PinnedRoot } from "../fs/root.js";

// The scopes one phase carries. A member that is present limits the dimension to exactly its entries (an empty list admits
// nothing); an absent member leaves the dimension unscoped.
export interface PhaseScope {
  readonly paths?: readonly string[];
  readonly tools?: readonly string[];
  readonly brokers?: readonly string[];
}

// The scope of a resolved phase contract.
export function scopeOfPhase(phase: ConfinementPhaseContract): PhaseScope {
  return {
    ...(phase.paths === undefined ? {} : { paths: phase.paths }),
    ...(phase.tools === undefined ? {} : { tools: phase.tools }),
    ...(phase.brokers === undefined ? {} : { brokers: phase.brokers }),
  };
}

// Admits a brokered capability id, or throws POLICY_DENIED when the phase lists brokers and this id is not one of them.
export function admitPhaseBroker(scope: PhaseScope, capabilityId: string): void {
  if (scope.brokers !== undefined && !scope.brokers.includes(capabilityId)) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The real path of a phase path, or undefined when it does not exist or is not a directory: such a path admits nothing.
function realDirectoryOf(path: string): string | undefined {
  try {
    return bindRoot(path).realPath;
  } catch (error: unknown) {
    if (error instanceof RealmError && error.code === "POLICY_DENIED") {
      return undefined;
    }
    throw error;
  }
}

// Admits the target of a file tool, given as its path relative to the bound workspace root. The target is canonicalised the way
// the file handlers do (symlinks resolved, a not-yet-existing tail kept), and must lie inside the real path of one phase path, so
// a link under a permitted directory cannot lead out of it. An escape from the workspace is PATH_ESCAPE, as in the handlers;
// a target outside every phase path is POLICY_DENIED. A phase with no `paths` scope admits every target.
export function admitPhasePath(scope: PhaseScope, root: PinnedRoot, relPath: string): void {
  if (scope.paths === undefined) {
    return;
  }
  const resolved = canonicalize(root, relPath);
  const target = resolved.status === "found" ? resolved.realPath : join(resolved.nearest, ...resolved.missing);
  const inside = scope.paths.some((path) => {
    const real = realDirectoryOf(path);
    return real !== undefined && isPathInside(real, target);
  });
  if (!inside) {
    throw makeRealmError("POLICY_DENIED");
  }
}
