// Absolute agent resolution for the muse-ssh forced command (Phase 88 follow-up).
//
// A confined spawn must exec an absolute agent path: the Landlock rules grant the
// directory holding the agent command read-only, and a bare name names no directory
// to grant. Worse, the bare name resolves through PATH at spawn time to whatever
// wrapper the PATH order puts first — on the reference host /usr/local/bin/muse is
// a shell script whose exec line invokes /root/.local/bin/muse-launcher, and the
// confined exec of the wrapper died with EACCES inside that second hop, which no
// grant on the wrapper's directory could ever cover.
//
// Resolution is host-runtime data, never source constants: a bare name is looked up
// in the caller's PATH directories (absolute ones only, executable regular files
// only, no shell), and the result follows ONE wrapper hop — when the resolved file
// is a text script whose effective exec line invokes an absolute path that is
// itself executable and passes it nothing but the caller's arguments, that target
// is the resolved agent. Anything unresolvable
// refuses (SchemaInvalidError): the caller must not guess a path or fall back to
// the bare name.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SchemaInvalidError } from "../contract/validate.js";

// The wrapper scripts this hop exists for are a handful of lines; reading more than
// this to find an exec line would be reading a program, not a wrapper.
const MAX_SCRIPT_BYTES = 64 * 1024;

// An effective exec line: optional leading whitespace, `exec`, optional simple
// flags, then the invoked path as the first word. `-a NAME` takes an argument,
// so it consumes two words; every other flag takes none. The path is the first
// word after the flags, quoted or bare.
const EXEC_LINE = /^\s*exec\s+(?:-a\s+(?:"[^"\s]+"|'[^'\s]+'|\S+)\s+|-\S+\s+)*("[^"\s]+"|'[^'\s]+'|\S+)/;

// What may follow the target on a hop: nothing, or all of the caller's arguments. Anything else (`env X=1 muse`,
// `python3 -m muse`, `sh real.sh`) is part of the command the forced line would drop.
const PASSES_ARGUMENTS = /^\s*(?:"\$@"|\$@|"\$\{@\}")?\s*$/;

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

// The absolute target of the first exec line in a text script that names a literal
// absolute executable file, when that line passes it only the caller's arguments;
// otherwise undefined (the resolved path stands). The read is capped at
// MAX_SCRIPT_BYTES, so a large PATH-resolved executable is never pulled fully into
// memory just to find an exec line. A line whose target is not a literal absolute
// executable (relative, bare, variable-expanded, or not executable) is skipped and
// the scan continues to later lines.
function execHopTarget(path: string): string | undefined {
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(MAX_SCRIPT_BYTES);
    const bytesRead = readSync(fd, buffer, 0, MAX_SCRIPT_BYTES, 0);
    text = buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Close failure does not change the hop decision.
      }
    }
  }
  if (text.includes("\0")) {
    return undefined;
  }
  for (const rawLine of text.split("\n")) {
    const match = EXEC_LINE.exec(rawLine);
    if (match === null || match[1] === undefined) {
      continue;
    }
    const target = match[1].replace(/^["']|["']$/g, "");
    if (target.includes("$") || target.includes("`") || target.includes("*")) {
      continue;
    }
    if (isAbsolute(target) && isExecutableFile(target)) {
      return PASSES_ARGUMENTS.test(rawLine.slice(match[0].length)) ? target : undefined;
    }
  }
  return undefined;
}

// Resolves an agent command to the absolute executable path a confined spawn must
// use. An absolute command must already be an executable file; a bare name is
// searched through pathDirs in order (empty or relative entries skipped, as a
// shell would not honour them here); a relative path refuses. The result follows
// the one wrapper hop described above. Throws SchemaInvalidError when nothing
// executable resolves — fail closed, never the bare name.
export function resolveAgentPath(agent: string, pathDirs: readonly string[]): string {
  const resolved = resolveExecutablePath(agent, pathDirs);
  return execHopTarget(resolved) ?? resolved;
}

// The same lookup without the wrapper hop, for a command that must run through its own
// wrapper (the realm CLI in the forced command).
export function resolveExecutablePath(agent: string, pathDirs: readonly string[]): string {
  if (agent === "" || agent.includes("\0") || agent.includes("\n") || agent.includes("\r")) {
    throw new SchemaInvalidError("agent must be a bare command name or an absolute path");
  }
  let resolved: string | undefined;
  if (isAbsolute(agent)) {
    resolved = isExecutableFile(agent) ? agent : undefined;
  } else if (agent.includes("/")) {
    throw new SchemaInvalidError("agent must be a bare command name or an absolute path");
  } else {
    for (const dir of pathDirs) {
      if (dir === "" || !isAbsolute(dir)) {
        continue;
      }
      const candidate = join(dir, agent);
      if (isExecutableFile(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }
  if (resolved === undefined) {
    throw new SchemaInvalidError("agent executable could not be resolved");
  }
  return resolved;
}
