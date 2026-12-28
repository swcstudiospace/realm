// Where the engine keeps a session's scratch volume on the host, recorded at sandbox create so the disk budget
// (src/budgets/footprint.ts) can count the bytes written under /scratch without an engine call. The record is
// <stateDir>/scratch-dirs/<sessionId>. A record whose directory is gone counts as zero bytes.

import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { bindRoot } from "../fs/root.js";
import { recordFileName } from "../session/paths.js";
import { HARDENING_PROFILE } from "./hardening.js";
import type { LibpodInspect } from "./libpod-client.js";

const DIRECTORY = "scratch-dirs";
const DIRECTORY_MODE = 0o700;

// Records the host directory behind the scratch volume of the session's inspected container. An inspect that names none
// records nothing.
export function recordScratchDir(stateDir: string, sessionId: string, inspect: LibpodInspect): void {
  const mounts: unknown = inspect["Mounts"];
  const mount = (Array.isArray(mounts) ? (mounts as readonly unknown[]) : []).find(
    (entry): entry is object =>
      typeof entry === "object" && entry !== null && Reflect.get(entry, "Destination") === HARDENING_PROFILE.scratchDestination,
  );
  const hostDir: unknown = mount === undefined ? undefined : Reflect.get(mount, "Source");
  if (typeof hostDir !== "string") {
    return;
  }
  recordFileName(sessionId);
  const dir = join(stateDir, DIRECTORY);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  const target = join(bindRoot(dir).realPath, sessionId);
  atomicWriteFile(target, `${hostDir}\n`, { expectedPriorSha256: observeSha256(target) });
}

// The recorded directory, or undefined when none is recorded or the record does not name an absolute path. A record that
// is a symbolic link, is not a regular file or cannot be read is SCHEMA_INVALID, so a planted link cannot choose the
// directory the footprint walks.
export function readScratchDir(stateDir: string, sessionId: string): string | undefined {
  recordFileName(sessionId);
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(join(stateDir, DIRECTORY, sessionId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    text = readFileSync(fd, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw makeRealmError("SCHEMA_INVALID");
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
  const hostDir = text.trimEnd();
  return isAbsolute(hostDir) ? hostDir : undefined;
}
