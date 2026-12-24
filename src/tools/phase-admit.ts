// The confinement phase's path scope (FF-C-5) for the tools that are not single-file calls: git, whose
// operations can reach the whole working tree, and kb_search, whose hits are filtered.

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

// Throws POLICY_DENIED when a git call would reach outside the phase's paths. A scope that admits the
// workspace root limits nothing. Otherwise diff, add and commit must name paths and every one must be
// admitted; status, checkout and pull act on the whole tree and are refused. An operand is a git
// pathspec, so pathspec magic (a leading ":", as in ":!x", which selects everything but x) is
// refused too; the input schema already refuses "..", which git would resolve lexically.
export function admitGitCall(admitPath: AdmitPath, params: GitParams): void {
  if (admitsPath(admitPath, ".")) {
    return;
  }
  switch (params.op) {
    case "log":
    case "branch_list":
    case "branch_create":
    case "fetch":
    case "push":
      return;
    case "diff":
    case "add":
    case "commit": {
      const paths = params.op === "diff" ? (params.path === undefined ? [] : [params.path]) : (params.paths ?? []);
      if (paths.length === 0) {
        throw makeRealmError("POLICY_DENIED");
      }
      for (const path of paths) {
        if (path.startsWith(":")) {
          throw makeRealmError("POLICY_DENIED");
        }
        admitPath(path);
      }
      return;
    }
    default:
      throw makeRealmError("POLICY_DENIED");
  }
}
