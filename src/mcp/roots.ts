// The workspace of a `realm mcp` session started without --workspace, chosen from the MCP client's roots. The current
// directory is kept when it lies inside a root; otherwise the first root that is a local directory is used. With no
// usable root the current directory stays. The daemon's policy still decides whether the chosen directory is allowed.

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

function directoryOf(uri: string): string | null {
  try {
    const path = realpathSync(fileURLToPath(uri));
    return statSync(path).isDirectory() ? path : null;
  } catch {
    // Not a local file URI, or nothing readable is there: this root cannot be a workspace.
    return null;
  }
}

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

export function workspaceFromRoots(cwd: string, uris: readonly string[]): string {
  const directories = uris.map(directoryOf).filter((path) => path !== null);
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(cwd);
  } catch {
    canonicalCwd = cwd;
  }
  // The canonical cwd, not the caller's spelling: the boot readback checks the daemon's realpath root and session
  // id, so a symlinked cwd retained verbatim could fail readback against the canonical root.
  return directories.some((root) => isInside(root, canonicalCwd)) ? canonicalCwd : (directories[0] ?? canonicalCwd);
}
