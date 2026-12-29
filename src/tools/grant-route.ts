// Routing of a grants/<id8>/ path to the directory grant it names (Realm for AI Surfaces).

import { join } from "node:path";
import type { DirectoryGrant, DirectoryGrantScope, GitParams } from "../contract/validate.js";
import { isPathInside } from "../core/confinement-graph.js";
import { grantIdPrefix, intersectionScope } from "../core/directory-grants.js";
import { makeRealmError } from "../core/errors.js";
import { lstatIfPresent } from "../fs/canonicalize.js";
import { bindRoot, type PinnedRoot } from "../fs/root.js";
import type { DataplaneRuntime } from "../knowledge/dataplane-runtime.js";
import type { Logger } from "../observe/logger.js";
import type { WorkspaceDeps } from "./workspace.js";

export interface GrantRoute {
  readonly grant: DirectoryGrant;
  readonly root: PinnedRoot;
  readonly remainder: string;
  // The scope of one canonical path reached through this route: the intersection of the named grant and every live grant
  // containing the path, so an outer prefix never writes into a narrower nested grant.
  readonly scopeAt: (target: string) => DirectoryGrantScope;
  // The scope of an act on the whole granted tree (git): the intersection with every live grant overlapping it.
  readonly treeScope: DirectoryGrantScope;
}

// The grant a path names, and its pinned root, or undefined when the path names no live grant of this session. `grants` is
// read by the caller on every call, never a bind-time snapshot, so a revoked or expired grant stops resolving the moment the
// revoke lands. A grant whose directory no longer pins to the identity recorded at grant time (a different directory swapped
// into its place) is excluded and logged, never substituted: the caller falls back to the workspace root, where the path
// dies in canonicalize like any other ungranted path.
export function grantRouteOf(
  rawPath: string,
  grants: readonly DirectoryGrant[],
  sessionId: string,
  logger: Pick<Logger, "warn"> | undefined,
): GrantRoute | undefined {
  const rest = rawPath.slice("grants/".length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const matches = grants.filter((grant) => grantIdPrefix(grant.id) === token);
  const grant = matches[0];
  if (!rawPath.startsWith("grants/") || matches.length !== 1 || grant === undefined) {
    return undefined;
  }
  let root: PinnedRoot;
  try {
    root = bindRoot(grant.path);
  } catch {
    logger?.warn("tool.grant_unpinned", { sessionId, grantId: grant.id });
    return undefined;
  }
  if (root.dev !== grant.dev || root.ino !== grant.ino) {
    logger?.warn("tool.grant_unpinned", { sessionId, grantId: grant.id });
    return undefined;
  }
  const narrowedBy = (covers: (other: DirectoryGrant) => boolean): DirectoryGrantScope =>
    grants.filter(covers).reduce((scope, other) => intersectionScope(scope, other.scope), grant.scope);
  return {
    grant,
    root,
    remainder: (slash === -1 ? "" : rest.slice(slash + 1).replace(/^\/+/, "")) || ".",
    scopeAt: (target) => narrowedBy((other) => isPathInside(other.path, target)),
    treeScope: narrowedBy((other) => isPathInside(other.path, grant.path) || isPathInside(grant.path, other.path)),
  };
}

// The grant a git call runs on, and its params as the granted repository reads them. A pathspec carrying a live grant's
// grants/<id8>/ prefix routes the whole call to that grant's root, with the prefix stripped from every pathspec; a call
// with no routed pathspec keeps the workspace. Host git writes the repository even for a read (index refresh, reflog
// directory), so a grant tree that any read-only grant overlaps takes no git call, and a `.git` file (a linked worktree or
// a submodule) keeps its repository outside the granted directory, which git would write. Both are POLICY_DENIED, before
// any git process and any audit line.
export function routeGitCall(
  params: GitParams,
  routeOf: (pathspec: string) => GrantRoute | undefined,
): { readonly params: GitParams; readonly route: GrantRoute | undefined } {
  const pathspecs: readonly string[] = [...(params.path === undefined ? [] : [params.path]), ...(params.paths ?? [])];
  const routes = pathspecs.map(routeOf);
  const route = routes.find((candidate) => candidate !== undefined);
  if (route === undefined) {
    return { params, route };
  }
  // A call naming both a grant and any other root (a workspace pathspec, another grant, or an unknown grants/ prefix) is
  // refused, never retargeted onto the grant root.
  if (routes.some((candidate) => candidate?.grant.id !== route.grant.id) || route.treeScope === "read-only") {
    throw makeRealmError("POLICY_DENIED");
  }
  const dotGit = lstatIfPresent(join(route.root.realPath, ".git"));
  if (dotGit !== null && !dotGit.isDirectory()) {
    throw makeRealmError("POLICY_DENIED");
  }
  // Each pathspec strips through its own route's remainder: the grant root itself (remainder ".") reaches git as ".".
  const strip = (pathspec: string, index: number): string => routes[index]?.remainder ?? pathspec;
  const offset = params.path === undefined ? 0 : 1;
  return {
    route,
    params: {
      ...params,
      ...(params.path === undefined ? {} : { path: strip(params.path, 0) }),
      ...(params.paths === undefined ? {} : { paths: params.paths.map((spec, index) => strip(spec, offset + index)) }),
    },
  };
}

// The phase path scope of a routed call: its grant-relative paths are judged under the grant's root, not the workspace's.
export function admitUnder(
  admitPath: ((relPath: string, root?: PinnedRoot) => void) | undefined,
  route: GrantRoute | undefined,
): ((relPath: string) => void) | undefined {
  if (admitPath === undefined || route === undefined) {
    return admitPath;
  }
  return (relPath) => {
    admitPath(relPath, route.root);
  };
}

// The workspace deps one routed file call runs with: the grant's pinned root, its scope (the write refusal for a read-only
// grant lives in workspace.ts), its id as the audit root fact, and the phase admission under the grant root. No pre-image
// is captured: rollback replays against the workspace root and cannot reach a granted directory, so without a capture
// its plan stops at a grant write instead of treating the workspace path of the same name as the file.
export function routedWorkspaceOf(
  workspace: WorkspaceDeps,
  route: GrantRoute,
  admitPath: ((relPath: string, root?: PinnedRoot) => void) | undefined,
): WorkspaceDeps {
  const admit = admitUnder(admitPath, route);
  const routable: { -readonly [Key in keyof WorkspaceDeps]: WorkspaceDeps[Key] } = { ...workspace };
  delete routable.preWrite;
  return {
    ...routable,
    boundRoot: route.root,
    grantScopeAt: route.scopeAt,
    rootFact: route.grant.id,
    ...(admit === undefined ? {} : { admitPath: admit }),
  };
}

// The data plane knows files by their workspace-relative path, so a granted file is named to it under its grants/<id8>/
// prefix and never as the workspace file of the same relative path.
export function dataplaneNameOf(grantId: string | undefined, relPath: string): string {
  return grantId === undefined ? relPath : `grants/${grantIdPrefix(grantId)}/${relPath}`;
}

// The data plane runtime as a git call routed to a grant uses it: what it is about to change is listed under the grant's name.
export function runtimeUnder(runtime: Pick<DataplaneRuntime, "mutate">, grantId: string): Pick<DataplaneRuntime, "mutate"> {
  return {
    mutate: (run) => runtime.mutate((rewrite) => run((changes) => rewrite(async () => (await changes()).map((path) => dataplaneNameOf(grantId, path))))),
  };
}
