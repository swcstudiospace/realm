// Routing of a grants/<id8>/ path to the directory grant it names (Realm for AI Surfaces).

import type { DirectoryGrant, DirectoryGrantScope } from "../contract/validate.js";
import { isPathInside } from "../core/confinement-graph.js";
import { grantIdPrefix, intersectionScope } from "../core/directory-grants.js";
import { bindRoot, type PinnedRoot } from "../fs/root.js";
import type { Logger } from "../observe/logger.js";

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
    remainder: slash === -1 ? "." : rest.slice(slash + 1) || ".",
    scopeAt: (target) => narrowedBy((other) => isPathInside(other.path, target)),
    treeScope: narrowedBy((other) => isPathInside(other.path, grant.path) || isPathInside(grant.path, other.path)),
  };
}
