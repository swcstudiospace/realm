// The workspace-traversable doctor item (Phase 98), appended after anchor (dev-tools, Phase 99, follows it). The bound
// workspace root is bind-mounted into the sandbox at /workspace and every supervisor exec runs
// there as the sandbox user, a uid that differs from the host owner, so the root must be
// traversable by that user or every exec dies before its workload starts and the session
// surfaces only as AGENTOS_CRASH_LOOP (live evidence 2026-12-14: a 0770 root-owned workspace
// root crash-looped every exec; the same root at 0755 came up active). What this host can prove
// is the other-execute bit alone: the sandbox gid is not known host-side, so group-execute
// proves nothing and a root at 0770 fails. Read permission is not required: traversal (cd and
// named lookup) needs execute only. Read-only: the check repairs nothing; the one-bit repair
// is heal's, through the pinned helper in fix.ts. The detail names the mode and the path,
// because the path is the operator's own configured root, not a value read from a file the
// realm treats as private. See docs/integration/tool-adoption-runbook.md.

import { lstatSync, type Stats } from "node:fs";
import type { RuntimeConfig } from "../runtime/config.js";
import type { CheckResult } from "./checks.js";

export interface WorkspaceCheckOptions {
  // The bound workspace root to evaluate. Absent, runtimeConfig.workspaceRoot is the bound
  // root; absent both, the item warns that it was not evaluated.
  readonly workspace?: string;
  readonly runtimeConfig?: RuntimeConfig;
}

const PERMISSION_BITS = 0o777;
const OTHER_EXECUTE = 0o001;
const FIX_WORKSPACE_TRAVERSABLE =
  "Run realm heal to set other-execute on the bound workspace root only (chmod o+x on that one directory, never recursive), then run realm up and rerun doctor.";

export function workspaceTraversableCheck(options: WorkspaceCheckOptions): CheckResult {
  const id = "workspace-traversable" as const;
  const root = options.workspace ?? options.runtimeConfig?.workspaceRoot;
  if (root === undefined) {
    return {
      id,
      status: "warn",
      detail: "no bound workspace root is configured, so sandbox traversability of the workspace root was not evaluated",
      fix: "Configure a workspace root with realm init (config.json workspaceRoot), then rerun doctor.",
    };
  }
  let stats: Stats;
  try {
    stats = lstatSync(root);
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return {
        id,
        status: "fail",
        detail: `bound workspace root does not exist: ${root}, so no sandbox can be created for it`,
        fix: "Create the workspace directory yourself at that path, or point config.json workspaceRoot at an existing directory, then rerun doctor. Realm never creates a workspace root.",
      };
    }
    return {
      id,
      status: "fail",
      detail: `bound workspace root cannot be inspected: ${root}`,
      fix: "Check the ownership and permissions of the parent directory of the bound workspace root.",
    };
  }
  if (stats.isSymbolicLink()) {
    return {
      id,
      status: "fail",
      detail: `bound workspace root is a symlink: ${root}; bound roots are pinned by realpath, so its mode was not evaluated and heal refuses a symlinked root`,
      fix: "Bind the real directory (the realpath the symlink names) instead of the symlink, then rerun doctor.",
    };
  }
  if (!stats.isDirectory()) {
    return {
      id,
      status: "fail",
      detail: `bound workspace root is not a directory: ${root}`,
      fix: "Point config.json workspaceRoot at a directory, then rerun doctor.",
    };
  }
  const mode = stats.mode & PERMISSION_BITS;
  if ((mode & OTHER_EXECUTE) !== 0) {
    return {
      id,
      status: "pass",
      detail: `bound workspace root ${root} has mode ${mode.toString(8)} with other-execute set, so the sandbox user can traverse it`,
      fix: null,
    };
  }
  return {
    id,
    status: "fail",
    detail: `bound workspace root ${root} has mode ${mode.toString(8)} without other-execute, so the sandbox user cannot traverse it (group-execute proves nothing host-side: the sandbox gid is not known here, so other-execute is the provable bit); every supervisor exec fails to cd into /workspace and the session reports AGENTOS_CRASH_LOOP`,
    fix: FIX_WORKSPACE_TRAVERSABLE,
  };
}
