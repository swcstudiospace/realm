// A byte-exact digest of a directory tree for tests (Realm 20, E14): every path, type, mode and content (or link target), in
// sorted order, so "the workspace was not modified" is a comparison of two digests.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

function walk(root: string, relative: string, hash: ReturnType<typeof createHash>): void {
  for (const name of readdirSync(join(root, relative)).sort()) {
    const path = relative === "" ? name : `${relative}/${name}`;
    const info = lstatSync(join(root, path));
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      hash.update(`d ${path} ${mode}\n`);
      walk(root, path, hash);
    } else if (info.isSymbolicLink()) {
      hash.update(`l ${path} ${readlinkSync(join(root, path))}\n`);
    } else {
      hash.update(`f ${path} ${mode} ${String(info.size)}\n`);
      hash.update(readFileSync(join(root, path)));
      hash.update("\n");
    }
  }
}

export function treeDigest(root: string): string {
  const hash = createHash("sha256");
  walk(root, "", hash);
  return hash.digest("hex");
}
