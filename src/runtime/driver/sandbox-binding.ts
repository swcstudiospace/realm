// The one derivation of a sandbox container's host binding (C2). The driver's create builds the container's mounts from it,
// and both verifiers check the inspect against it: the driver's post-start verify and the session's verifyOrRemove. So the paths a
// container is created with and the paths its inspect is verified against come from one function. The workspace is the pinned
// root and is never derived. The state directory and the channel directory are per sandbox: each is named by the sandbox name
// under its root. The channel directory is the one channelPathsOf names under the sandbox's secret directory.

import { basename, join } from "node:path";
import type { DirectoryGrant, DirectoryGrantScope } from "../../contract/validate.js";
import { grantIdPrefix } from "../../core/directory-grants.js";
import { channelPathsOf } from "./channel.js";
import { secretDirOf } from "./secret-store.js";

// The roots a sandbox binds from: the pinned workspace root, the realm state root, and the realm secret root.
export interface SandboxRoots {
  readonly workspaceRoot: string;
  readonly stateRoot: string;
  readonly secretRoot: string;
}

// One owner-granted directory as a sandbox binds it: the host source, the in-sandbox
// destination grantDestinationOf derives from the grant, and the grant's scope, which the
// mount options and the policy document both read.
export interface SandboxGrantMount {
  readonly grantId: string;
  readonly source: string;
  readonly destination: string;
  readonly scope: DirectoryGrantScope;
}

// The host paths a sandbox container binds. The workspace is mounted read-write at /workspace, the state directory read-only at
// /realm-state, and the channel directory read-write at /run/openshell/channel. Granted directories mount under /grants/.
export interface SandboxBinding {
  readonly workspaceRoot: string;
  readonly stateDir: string;
  readonly channelDir: string;
  // The session's effective directory grants at build time, in grant order. Empty when the
  // caller passes none, so a binding built without grants is exactly the pre-grant shape.
  readonly grants: readonly SandboxGrantMount[];
}

// The in-sandbox destination of one grant: a pure function of the record, so the create
// and both verifiers name the same mount. The slug is the directory's basename, sanitised
// to a container-safe segment, plus the grant id's prefix, so two granted directories with
// the same basename never collide.
export function grantDestinationOf(grant: Pick<DirectoryGrant, "id" | "path">): string {
  const base = basename(grant.path).replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^\.+/, "") || "dir";
  return `/grants/${base}-${grantIdPrefix(grant.id)}`;
}

// The binding of one sandbox. The name must be a realm sandbox name and one container-name-safe segment; secretDirOf checks it, so
// the joined paths stay under their roots. Nothing is created or read here. The grants are the session's effective grants
// (src/core/directory-grants.ts resolveEffectiveGrants at the caller), so a grant inside the workspace never reaches here.
export function sandboxBindingOf(roots: SandboxRoots, sandboxName: string, grants: readonly Pick<DirectoryGrant, "id" | "path" | "scope">[] = []): SandboxBinding {
  const secretDir = secretDirOf(roots.secretRoot, sandboxName);
  return {
    workspaceRoot: roots.workspaceRoot,
    stateDir: join(roots.stateRoot, sandboxName),
    channelDir: channelPathsOf(secretDir).channelDir,
    grants: grants.map((grant) => ({
      grantId: grant.id,
      source: grant.path,
      destination: grantDestinationOf(grant),
      scope: grant.scope,
    })),
  };
}
