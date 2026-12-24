// Where a brokered token file may live (Realm 20, E9). A file-token capability (src/core/broker-registry.ts) names a host file
// the daemon reads and hands to the sandbox only through the broker. A token file under a workspace root is also visible to the
// agent through the workspace mount, so the broker's guarantee that a credential reaches the sandbox only when decided would
// be void. The policy loader therefore refuses, at load, a token file that lies inside any workspace root, judged on the
// canonical paths the roots are bound at (src/fs/root.ts), so a symbolic link into a root counts as inside.

import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BrokeredCapability } from "./broker-registry.js";
import { isPathInside } from "./confinement-graph.js";
import { makeRealmError } from "./errors.js";

// The canonical location of path, which need not exist yet: the longest existing ancestor is realpath'd and the missing tail is
// appended, so a token file that is created later under a symlinked directory is still judged where it will land. When no
// ancestor can be resolved the location cannot be verified and the load fails closed (POLICY_DENIED).
function canonicalLocation(path: string): string {
  const missing: string[] = [];
  let existing = path;
  for (;;) {
    try {
      return join(realpathSync(existing), ...missing.reverse());
    } catch {
      // This component does not resolve (absent, a loop, not a directory): try its parent with the component kept as the tail.
      const parent = dirname(existing);
      if (parent === existing) {
        throw makeRealmError("POLICY_DENIED");
      }
      missing.push(basename(existing));
      existing = parent;
    }
  }
}

// Throws POLICY_DENIED when any file-token capability of registry names a token file inside one of roots (the policy's
// workspace roots). Both the lexical and the canonical spelling of the file are tested against both spellings of each root. A
// root that cannot be canonicalised is POLICY_DENIED, as at every other place a root is bound. Reads no file content.
export function assertTokenFilesOutsideRoots(registry: readonly BrokeredCapability[], roots: readonly string[]): void {
  if (roots.length === 0) {
    return;
  }
  const rootSpellings = roots.flatMap((root) => [root, canonicalLocation(root)]);
  for (const capability of registry) {
    const source = capability.source;
    if (source.type !== "file-token") {
      continue;
    }
    const spellings = [source.tokenFile, canonicalLocation(source.tokenFile)];
    for (const file of spellings) {
      if (rootSpellings.some((root) => isPathInside(root, file))) {
        throw makeRealmError("POLICY_DENIED");
      }
    }
  }
}
