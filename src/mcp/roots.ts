// The workspace of a `realm mcp` session started without --workspace, chosen from the MCP client's roots. The current
// directory is kept when it lies inside a root; otherwise the first eligible root is used. A root is eligible only
// when it is the current directory, contains it, lies inside it, or lies inside its parent (a sibling project): a
// client-supplied URI naming an unrelated part of the filesystem cannot steer the session there. With no usable root
// the current directory stays. The daemon's policy still decides whether the chosen directory is allowed.

import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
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
  // Roots are realpaths, so cwd must be realpathed too: a symlinked component in cwd would otherwise read as outside.
  let realCwd = cwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    // An unresolvable cwd cannot lie inside a realpathed root; the fallbacks below keep it.
  }
  const eligible = (root: string): boolean =>
    root !== sep &&
    (root === realCwd || isInside(root, realCwd) || isInside(realCwd, root) || isInside(dirname(realCwd), root));
  const directories = uris.map(directoryOf).filter((path) => path !== null && eligible(path));
  return directories.some((root) => isInside(root, realCwd)) ? cwd : (directories[0] ?? cwd);
}
