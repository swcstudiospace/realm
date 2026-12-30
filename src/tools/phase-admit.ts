// The confinement phase's path scope (FF-C-5) for the tools that are not single-file calls: git's whole-tree
// operations, and kb_search, whose hits are filtered.

import type { GitParams } from "../contract/validate.js";
import { makeRealmError, RealmError } from "../core/errors.js";

export type AdmitPath = (relPath: string) => void;

export function admitsPath(admitPath: AdmitPath, relPath: string): boolean {
  try {
    admitPath(relPath);
    return true;
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      return false;
    }
    throw error;
  }
}

// Throws POLICY_DENIED for the git operations that act on the whole tree (status, checkout and pull) when the
// phase's scope does not admit the workspace root. git.ts admits diff, add and commit per file through admitPath;
// log, the branch operations, fetch and push read or move no working-tree path.
export function admitGitCall(admitPath: AdmitPath, params: GitParams): void {
  if ((params.op === "status" || params.op === "checkout" || params.op === "pull") && !admitsPath(admitPath, ".")) {
    throw makeRealmError("POLICY_DENIED");
  }
}
