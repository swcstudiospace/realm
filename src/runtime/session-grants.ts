// The binding of a session's sandbox with its directory grants (Realm for AI Surfaces). Every site that builds or verifies a
// session sandbox (the driver's create and verify, the session's create, the startup adoption verdict and the drift
// observer) calls this one function, so a granted sandbox reads the same at each of them. It reads the daemon-owned grant
// store and runs host-side in the daemon's trust domain.

import type { DirectoryGrant } from "../contract/validate.js";
import { DirectoryGrantStore, neverGrantablePaths, pinnedEffectiveGrants } from "../session/directory-grant-store.js";
import type { EnvironmentLike } from "../session/paths.js";
import { sandboxBindingOf, type SandboxBinding, type SandboxRoots } from "./driver/sandbox-binding.js";

export function grantedSandboxBindingOf(input: {
  readonly stateDir: string;
  readonly sessionId: string;
  readonly roots: SandboxRoots;
  readonly sandboxName: string;
  // HOME and XDG_CONFIG_HOME locate the Muse configuration that no grant may reach.
  readonly env?: EnvironmentLike | undefined;
}): SandboxBinding {
  return sandboxBindingOf(input.roots, input.sandboxName, sessionGrantsOf(input.stateDir, input.sessionId, input.roots, input.env));
}

function sessionGrantsOf(
  stateDir: string,
  sessionId: string,
  roots: SandboxRoots,
  env: EnvironmentLike | undefined,
): readonly DirectoryGrant[] {
  let records: readonly DirectoryGrant[];
  try {
    records = new DirectoryGrantStore(stateDir).load(sessionId);
  } catch {
    // A store that cannot be read grants nothing: the sandbox is built, and verified, ungranted rather than widened
    // on a guess. The daemon's grant service logs the unreadable store at restore.
    return [];
  }
  const home = env?.["HOME"];
  // Each directory is re-pinned at this use and checked against the never-grantable set, so a swapped or protected one
  // is never mounted.
  return pinnedEffectiveGrants(
    records,
    roots.workspaceRoot,
    Date.now(),
    neverGrantablePaths(
      stateDir,
      [roots.stateRoot, roots.secretRoot],
      home?.startsWith("/") === true ? home : undefined,
      env?.["XDG_CONFIG_HOME"],
    ),
  ).grants;
}
