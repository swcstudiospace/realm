// The Landlock grants host git runs under (src/host/confinement/landlock-launch). The kernel judges every path at the
// moment git opens it, so a symlink or a replaced directory planted in the workspace after the daemon's own checks
// cannot take git outside these grants. No writable grant is a path the sandbox can rename or replace: the bound root
// itself, the daemon's view, and for a linked worktree the outside repository that registers the root.

import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ConfinementRules } from "../host/confinement/landlock-rules.js";
import type { EnvironmentLike } from "../session/paths.js";

export interface GitGrants {
  // fetch and push: they run transports and credential helpers, and read what those need. Every other git call runs no program.
  readonly network: boolean;
  // Directories git writes. Each must exist.
  readonly writable: readonly string[];
  // Single host files git reads (exclude and attribute files the host configuration names).
  readonly hostFiles: readonly string[];
}

const READ_ONLY_PATHS: readonly string[] = ["/usr", "/bin", "/lib", "/lib64", "/opt"];
// The network profile adds the resolver, TLS and ssh configuration (and the directories resolv.conf links into).
const NETWORK_READ_ONLY_PATHS: readonly string[] = ["/etc", "/proc", "/sys", "/run/systemd/resolve", "/run/resolvconf", "/run/NetworkManager"];
const READ_ONLY_FILES: readonly string[] = ["/etc/ld.so.cache", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/gitattributes", "/dev/urandom"];

// The launcher refuses a grant it cannot open, or a directory grant on a file (a PATH entry may be either), so read
// grants name only what the daemon can reach.
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function gitConfinementRules(grants: GitGrants, env: EnvironmentLike): ConfinementRules {
  const home = env["HOME"];
  const configHome = env["XDG_CONFIG_HOME"] ?? (home === undefined ? undefined : join(home, ".config"));
  const readOnly = [...READ_ONLY_PATHS, ...(env["PATH"] ?? "").split(":").filter((entry) => isAbsolute(entry) && entry !== "/")];
  const readWrite = [...grants.writable, "/dev/null"];
  const fileReadOnly = [...READ_ONLY_FILES, ...grants.hostFiles];
  if (configHome !== undefined && isAbsolute(configHome)) {
    fileReadOnly.push(join(configHome, "git", "ignore"), join(configHome, "git", "attributes"));
  }
  if (grants.network) {
    readOnly.push(...NETWORK_READ_ONLY_PATHS);
    if (configHome !== undefined && isAbsolute(configHome)) {
      readOnly.push(join(configHome, "git"), join(configHome, "gh"));
    }
    if (home !== undefined && isAbsolute(home)) {
      readOnly.push(join(home, ".ssh"));
      fileReadOnly.push(join(home, ".git-credentials"), join(home, ".netrc"));
      // The credential-cache helper's socket directory; a missing writable path is refused, so only when it exists.
      const cache = join(home, ".cache", "git");
      if (isDirectory(cache)) {
        readWrite.push(cache);
      }
    }
  }
  return {
    readWrite,
    readOnly: [...new Set(readOnly)].filter(isDirectory),
    connect: [],
    refer: [],
    listOnly: [],
    fileReadOnly: fileReadOnly.filter((path) => existsSync(path)),
    devices: [],
  };
}
