// What a workspace scan leaves out and what it reports instead of refusing (checkpoint.ts scanTree and copyTree).
//
// A snapshot, a boundary snapshot, a restore and the Great Reset inventory all scan the bound workspace, so what the
// scan does with an entry it cannot capture decides whether recovery can be blocked from inside the sandbox. A scan
// never refuses for such an entry: an escaping symlink is recorded as the link it is (its target text, never followed)
// and a special file (a FIFO, a socket, a device) is skipped; both are reported as a note, which a snapshot returns as a
// warning. Recording the contamination keeps it visible; refusing would let one planted entry disable rewind and reset.
//
// The clean-room staging directory is the one entry left out of every scan. A clean room stages its copy under
// `<configured workspace root>/.realm-clean-rooms` (clean-room-stage.ts), which lies inside the workspace of a session
// bound at the root itself. It is scratch space of another operation, not workspace content: a snapshot that included it
// would nest a copy of a copy, and a staging that came or went between a reset plan and its run would change the digest.

// The directory under the configured workspace root that holds every clean-room staged copy.
export const CLEAN_ROOM_STAGE_DIR = ".realm-clean-rooms";

// True for a name directly under the workspace root that no scan, copy or restore move touches.
export function isExcludedRootEntry(name: string): boolean {
  return name === CLEAN_ROOM_STAGE_DIR;
}

// An entry a scan reported instead of refusing: a symlink whose target resolves outside the root (recorded as a link), or a
// special file (not recorded, not copied).
export interface ScanNote {
  readonly path: string;
  readonly code: "PATH_ESCAPE" | "POLICY_DENIED";
}

const MAX_NOTE_PATH_CHARS = 200;

// The warning a note becomes on a committed snapshot: the stable code, then the relative path (printable ASCII, bounded).
export function noteWarning(note: ScanNote): string {
  const path = note.path.replace(/[^\x20-\x7E]/g, "?").slice(0, MAX_NOTE_PATH_CHARS);
  const what = note.code === "PATH_ESCAPE" ? "symlink target outside the workspace, recorded as a link" : "special file, not captured";
  return `${note.code}: ${path} (${what})`;
}
