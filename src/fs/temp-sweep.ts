// Orphan temp-file sweep (CRASH-01, D-1401, D-1402). A process killed between the temp write and
// the rename of atomicWriteFile leaves `.<name>.realm-tmp-<16 hex>` beside the target. This module
// removes such files, and only such files, under a list of roots.
//
// What it removes: a regular file whose name matches TEMP_NAME_PATTERN (the pattern the writer
// uses), owned by options.ownerUid, whose age is at least options.minAgeMs, on the root's device.
// What it never does: follow a symlink, enter a symlinked directory, enter a directory on another
// device, or read file content.
//
// Every directory is reached through a descriptor opened with O_NOFOLLOW|O_DIRECTORY and every
// later step acts through /proc/self/fd/<fd>/<name>, as atomic-write.ts does, so a directory
// swapped for a symlink during the walk cannot redirect the sweep. Without /proc the pin fails
// and the root is skipped.
//
// Each removal is audited BEFORE the unlink, so a deletion is never unrecorded. If the audit
// callback throws, the file is kept. The module reads no process state and no environment: the
// clock, the owner, the age bound and the audit sink are all injected.
// Each failure the sweep cannot carry out is audited with its catalogue code too. A sink that throws is reported in the
// result as AUDIT_WRITE_FAILED.

import {
  closeSync,
  constants,
  type Dir,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  realpathSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { RealmError, type ErrorCode } from "../core/errors.js";
import { assertDirectoryPinned, pinDirectory, TEMP_NAME_PATTERN } from "./atomic-write.js";
import { PROC_FD_DIR } from "./canonicalize.js";
import { bindRoot } from "./root.js";

// Directory entries buffered per read of a directory, so a huge directory is never held whole.
const DIR_READ_BATCH = 64;

// A file younger than this is never removed by the daemon-start sweep. A temp file lives for one
// write and one fsync, so the bound only has to exceed the longest legitimate write.
export const ORPHAN_TEMP_MIN_AGE_MS = 60_000;

const DEFAULT_SWEEP_MAX_ENTRIES = 500_000;
export const DEFAULT_SWEEP_DEADLINE_MS = 15_000;

// One audit line. There is no `phase`, so the line keeps the pre-stage audit shape and is never
// mistaken for an admission. `outcome` is "ok" for the removal line. Any other outcome is the catalogue code of the
// failure the line records: CLEANUP_FAILED for a directory or candidate that could not be read or removed, PATH_ESCAPE
// for a path that was refused or could not be pinned, POLICY_DENIED for a root that was refused.
export interface TempSweepAuditEntry {
  readonly tool: "temp-sweep";
  readonly outcome: "ok" | ErrorCode;
  readonly path: string;
  readonly bytes: number;
  readonly dev?: number;
  readonly ino?: number;
}

export interface TempSweepOptions {
  // Current time in milliseconds since the epoch, as Date.now() returns it.
  readonly now: number;
  // Minimum age (now minus mtime) of a file to remove. Production passes ORPHAN_TEMP_MIN_AGE_MS.
  readonly minAgeMs: number;
  // Only files owned by this uid are removed. The caller supplies process.getuid().
  readonly ownerUid: number;
  // Appends one audit line. A refused removal line keeps the file and counts it as failed. A refused exclusion line counts
  // as failed while the candidate stays skipped. Either way the result carries AUDIT_WRITE_FAILED.
  readonly audit: (entry: TempSweepAuditEntry) => void;
  // Directory entries to examine before the walk stops with `truncated`. Default 500 000.
  readonly maxEntries?: number;
  // Wall budget in milliseconds. Default 15 000. The walk stops with `truncated` when it is spent.
  readonly deadlineMs?: number;
  // Deepest directory level below a root the walk enters (the root itself is level 0, so 0 walks
  // only files directly in the root, and 2 reads files directly in a depth-2 directory but never
  // enters a depth-3 directory: walk() enters a child only while depth < maxDepth). Absent, the
  // walk is unbounded. A bounded walk that reaches the bound is NOT truncated: the bound is the
  // caller's stated scope for those roots, so the roots still count as finished; residue deeper
  // than the bound relies on another (full) scope, not this walk.
  readonly maxDepth?: number;
  // Directory real paths never entered (and roots naming one never walked): another
  // scope already walks them, so entering would re-walk and double-count. Silent:
  // the covering scope records any failure there.
  readonly excludeDirs?: readonly string[];
  // Overrides /proc/self/fd, as in atomic-write.ts.
  readonly procFdDir?: string;
  // Absolute deadline on the caller's monotonic clock (F-3). Enforced together with the
  // deadlineMs wall budget: both must hold, so neither clock can disable the other. Supply
  // monotonicNow with it; without it deadlineAt is read on performance.now (this module's own
  // monotonic clock) and the deadlineMs budget still bounds the walk.
  readonly deadlineAt?: number;
  // F-13: monotonicNow alone (without deadlineAt) is never read: deadlineMs
  // is then enforced on performance.now(). Supply both, or neither.
  readonly monotonicNow?: () => number;
}

export interface TempSweepRemoved {
  readonly path: string;
  readonly bytes: number;
  readonly dev?: number;
  readonly ino?: number;
}

// skipped: roots that could not be bound, subdirectories not entered (a symlink, another device, a failed open or check). These
// are design exclusions: they are audited and skipped. A refused exclusion line is counted in `failed` and adds
// AUDIT_WRITE_FAILED to `errors`.
// failed: unlinks that failed, directories that could not be read, candidates that could not be examined, roots that could not
// be pinned, and every audit line the callback refused for a failure, a removal or an exclusion.
// errors: the catalogue code of each failure counted in `failed`, in the order they happened, and AUDIT_WRITE_FAILED for each
// audit line the callback refused for a failure, a removal or an exclusion.
// unfinishedRoots: the roots given to the call whose walk was cut off by a budget, in order, followed by every root not
// reached. Empty when `truncated` is false.
export interface TempSweepResult {
  readonly removed: readonly TempSweepRemoved[];
  readonly skipped: number;
  readonly failed: number;
  readonly errors: readonly ErrorCode[];
  readonly truncated: boolean;
  // True when a finite maxDepth left directories unentered below the bound (F-5):
  // that residue was deliberately not walked, so the callers must not read the
  // walk as covering the roots in full.
  readonly depthTruncated?: boolean;
  // The roots (as passed in) that hit the depth bound, so callers can name
  // exactly those roots unfinished instead of every bounded root (F-5).
  readonly depthTruncatedRoots?: readonly string[];
  readonly unfinishedRoots: readonly string[];
}

interface SweepState {
  readonly options: TempSweepOptions;
  readonly procFdDir: string;
  readonly maxEntries: number;
  readonly maxDepth: number;
  readonly excludeDirs: ReadonlySet<string>;
  readonly deadlineMs: number;
  readonly startedCallerAt: number | undefined;
  readonly callerAnchorValid: boolean;
  readonly removed: TempSweepRemoved[];
  skipped: number;
  failed: number;
  readonly errors: ErrorCode[];
  truncated: boolean;
  depthTruncated: boolean;
  readonly depthTruncatedRoots: string[];
  depthRoot: string | undefined;
  entries: number;
  readonly deadlineAt: number | undefined;
  readonly monotonicNow: (() => number) | undefined;
  readonly startedPerfAt: number;
  clockFailureCounted: boolean;
}

// Sweeps every root. A root that does not bind is counted and skipped; it never aborts the sweep.
export function sweepOrphanTempFiles(roots: readonly string[], options: TempSweepOptions): TempSweepResult {
  const state: SweepState = {
    options,
    procFdDir: options.procFdDir ?? PROC_FD_DIR,
    maxEntries: options.maxEntries ?? DEFAULT_SWEEP_MAX_ENTRIES,
    maxDepth: options.maxDepth ?? Number.POSITIVE_INFINITY,
    // F-7: canonicalize exclusions so a symlink-spelled excluded directory
    // matches child paths built from a bounded root's pinned real path.
    excludeDirs: new Set(
      (options.excludeDirs ?? []).flatMap((dir) => {
        try {
          return [dir, realpathSync(dir)];
        } catch {
          // Absent dir: resolve the longest existing ancestor and keep the
          // remaining segments literal, so a symlinked ancestor spells the
          // same place the walk's pinned realPath childPath will name.
          let rest = basename(dir);
          let cur = dirname(dir);
          for (;;) {
            try {
              // F-11: resolve() normalizes any `..`/`.` segments from a
              // relative or `..`-bearing excluded dir, so the fallback
              // spelling can match childPath built from the pinned root.
              return [dir, resolve(join(realpathSync(cur), rest))];
            } catch {
              const parent = dirname(cur);
              if (parent === cur) return [dir];
              rest = join(basename(cur), rest);
              cur = parent;
            }
          }
        }
      }),
    ),
    deadlineMs: options.deadlineMs ?? DEFAULT_SWEEP_DEADLINE_MS,
    // F-7: anchor the caller's clock only when an absolute deadlineAt on
    // that clock was supplied. A caller that passes monotonicNow without
    // deadlineAt never has that clock read here (a throwing/non-finite
    // one cannot silently re-anchor deadlineMs on performance.now while
    // later reads truncate); deadlineMs is then enforced on
    // performance.now alone (startedPerfAt, enforced in pastDeadline).
    ...((): { startedCallerAt: number | undefined; callerAnchorValid: boolean } => {
      if (options.deadlineAt === undefined) return { startedCallerAt: undefined, callerAnchorValid: false };
      try {
        const anchored = (options.monotonicNow ?? ((): number => performance.now()))();
        return Number.isFinite(anchored)
          ? { startedCallerAt: anchored, callerAnchorValid: true }
          : { startedCallerAt: undefined, callerAnchorValid: false };
      } catch {
        return { startedCallerAt: undefined, callerAnchorValid: false };
      }
    })(),
    removed: [],
    skipped: 0,
    failed: 0,
    errors: [],
    truncated: false,
    depthTruncated: false,
    depthTruncatedRoots: [],
    depthRoot: undefined,
    entries: 0,
    deadlineAt: options.deadlineAt,
    monotonicNow: options.monotonicNow,
    startedPerfAt: (() => { try { return performance.now(); } catch { return Number.NaN; } })(),
    clockFailureCounted: false,
  };
  // F-12: a throwing/non-finite caller clock that anchored an absolute
  // deadline truncates the sweep with no other code; count it once in
  // errors so startup accounting does not silently swallow it (mirrors
  // startup's own spent-budget synthesis).
  if (state.deadlineAt !== undefined && !state.callerAnchorValid) {
    state.clockFailureCounted = true;
    state.failed += 1;
    state.errors.push("STARTUP_BUDGET_EXCEEDED");
  }
  const unfinishedRoots: string[] = [];
  for (const root of roots) {
    if (sweepTruncated(state)) {
      unfinishedRoots.push(root);
      continue;
    }
    // F-2: a spent budget truncates before binding, so a root that would
    // fail to bind/pin/open (never reaching walk's deadline check) is still
    // unfinished instead of silently finished.
    if (pastDeadline(state)) {
      state.truncated = true;
      unfinishedRoots.push(root);
      continue;
    }
    sweepRoot(root, state);
    if (sweepTruncated(state)) {
      unfinishedRoots.push(root);
    }
  }
  return {
    removed: state.removed,
    skipped: state.skipped,
    failed: state.failed,
    errors: state.errors,
    truncated: state.truncated,
    depthTruncated: state.depthTruncated,
    depthTruncatedRoots: state.depthTruncatedRoots,
    unfinishedRoots,
  };
}

// A function call, not a property read, so the compiler does not keep the narrowing from the check before sweepRoot ran.
function sweepTruncated(state: SweepState): boolean {
  return state.truncated;
}

// F-12: count a throwing/non-finite in-force clock once, with a code, so a
// clock-truncated sweep is never reported with an empty errors list.
function noteClockFailure(state: SweepState): void {
  if (state.clockFailureCounted) return;
  state.clockFailureCounted = true;
  state.failed += 1;
  state.errors.push("STARTUP_BUDGET_EXCEEDED");
}

function pastDeadline(state: SweepState): boolean {
  // F-11: exactly one clock governs deadlineMs. When the caller supplied
  // deadlineAt on its own monotonic clock, that clock alone enforces both
  // deadlineAt and deadlineMs (from its own anchor), so the caller's
  // half-budget split is honoured deterministically; performance.now must
  // not veto independently (it may run fast/slow vs the injected clock).
  // Without deadlineAt, performance.now alone enforces deadlineMs, and a
  // monotonicNow supplied without deadlineAt is never read. A throwing/
  // non-finite clock that IS in force is past-deadline, never propagated.
  if (state.deadlineAt !== undefined) {
    if (!state.callerAnchorValid || state.startedCallerAt === undefined) return true;
    const monotonicNow = state.monotonicNow ?? ((): number => performance.now());
    let current: number;
    try {
      current = monotonicNow();
    } catch {
      noteClockFailure(state);
      return true;
    }
    if (!Number.isFinite(current)) { noteClockFailure(state); return true; }
    if (current >= state.deadlineAt) return true;
    if (current - state.startedCallerAt >= state.deadlineMs) return true;
    return false;
  }
  let perfNow: number;
  try {
    perfNow = performance.now();
  } catch {
    return true;
  }
  if (!Number.isFinite(perfNow) || !Number.isFinite(state.startedPerfAt)) return true;
  if (perfNow - state.startedPerfAt >= state.deadlineMs) return true;
  return false;
}

// The catalogue code a caught error carries. A raw Node error carries none, so the site's fallback code is used.
function codeOfError(error: unknown, fallback: ErrorCode): ErrorCode {
  return error instanceof RealmError ? error.code : fallback;
}

// Records one failure as an audit line. The caller moves the count of the failure itself. A sink that throws leaves that
// failure counted and surfaces AUDIT_WRITE_FAILED; the call returns false in that case.
function recordFailure(state: SweepState, outcome: ErrorCode, path: string, bytes: number): boolean {
  try {
    state.options.audit({ tool: "temp-sweep", outcome, path, bytes });
    return true;
  } catch {
    state.errors.push("AUDIT_WRITE_FAILED");
    return false;
  }
}

// Counts one failure in `failed` and pushes its code to `errors`, then audits it under that code. A refused audit line is a
// failure of its own: it is counted in `failed` too, and recordFailure has already put AUDIT_WRITE_FAILED in `errors`.
function countFailure(state: SweepState, code: ErrorCode, path: string, bytes: number): void {
  state.failed += 1;
  state.errors.push(code);
  if (!recordFailure(state, code, path, bytes)) {
    state.failed += 1;
  }
}

// Audits a design exclusion (a symlink, another device, a root re-checked and changed, a subdirectory whose pin check fails):
// the line is attempted and the candidate is skipped; the caller moves `skipped`. A refused line is a failure of its own:
// it is counted in `failed` and AUDIT_WRITE_FAILED is pushed to `errors`.
function recordExclusion(state: SweepState, outcome: ErrorCode, path: string, bytes: number): void {
  try {
    state.options.audit({ tool: "temp-sweep", outcome, path, bytes });
  } catch {
    state.failed += 1;
    state.errors.push("AUDIT_WRITE_FAILED");
  }
}

function sweepRoot(root: string, state: SweepState): void {
  let realPath: string;
  let dev: number;
  let ino: number;
  try {
    const pinned = bindRoot(root);
    realPath = pinned.realPath;
    dev = pinned.dev;
    ino = pinned.ino;
  } catch (error: unknown) {
    state.skipped += 1;
    recordExclusion(state, codeOfError(error, "POLICY_DENIED"), root, 0);
    return;
  }
  if (state.excludeDirs.has(realPath)) return;
  let fd: number;
  try {
    fd = pinDirectory(realPath, state.procFdDir);
  } catch (error: unknown) {
    countFailure(state, codeOfError(error, "PATH_ESCAPE"), realPath, 0);
    return;
  }
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== dev || opened.ino !== ino) {
      state.skipped += 1;
      recordExclusion(state, "PATH_ESCAPE", realPath, 0);
      return;
    }
    state.depthRoot = root;
    walk(fd, realPath, dev, state, 0);
  } catch (error: unknown) {
    countFailure(state, codeOfError(error, "PATH_ESCAPE"), realPath, 0);
  } finally {
    closeSync(fd);
  }
}

// Visits one directory held open as fd, whose real path is dirPath. depth is the directory's
// level below its root (the root is 0); a directory at the state's depth bound is read for its
// files but its subdirectories are not entered.
function walk(fd: number, dirPath: string, rootDev: number, state: SweepState, depth: number): void {
  const viaDir = join(state.procFdDir, String(fd));
  let dir: Dir;
  try {
    dir = opendirSync(viaDir, { bufferSize: DIR_READ_BATCH });
  } catch (error: unknown) {
    countFailure(state, codeOfError(error, "CLEANUP_FAILED"), dirPath, 0);
    return;
  }
  try {
    // Both budgets are checked between reads, so a directory with millions of entries is never
    // loaded whole and the walk stops soon after a budget is spent.
    while (!state.truncated) {
      if (pastDeadline(state)) {
        state.truncated = true;
        return;
      }
      let entry: Dirent | null;
      try {
        entry = dir.readSync();
      } catch (error: unknown) {
        countFailure(state, codeOfError(error, "CLEANUP_FAILED"), dirPath, 0);
        return;
      }
      if (entry === null) {
        return;
      }
      state.entries += 1;
      if (state.entries > state.maxEntries) {
        state.truncated = true;
        return;
      }
      if (entry.isDirectory()) {
        if (depth < state.maxDepth) {
          enterDirectory(viaDir, dirPath, entry.name, rootDev, state, depth);
        } else if (Number.isFinite(state.maxDepth) && !state.excludeDirs.has(join(dirPath, entry.name))) {
          // An excluded directory at the bound is walked by the covering
          // (full) scope, so it is not depth-truncated residue of this walk.
          state.depthTruncated = true;
          if (state.depthRoot !== undefined && !state.depthTruncatedRoots.includes(state.depthRoot)) state.depthTruncatedRoots.push(state.depthRoot);
        }
      } else if (entry.isFile() && TEMP_NAME_PATTERN.test(entry.name)) {
        considerFile(viaDir, dirPath, entry.name, state);
      }
    }
  } finally {
    dir.closeSync();
  }
}

// Opens the child with O_NOFOLLOW|O_DIRECTORY through the parent descriptor. A symlink fails the
// open and is never entered. The child must be on the root's device and must be the directory the
// kernel names childPath.
function enterDirectory(viaDir: string, dirPath: string, name: string, rootDev: number, state: SweepState, depth: number): void {
  const childPath = join(dirPath, name);
  // F-4: match exclusions under either spelling: the walk's child paths
  // descend from the pinned real root, while excludeDirs may carry a
  // symlink-spelled root (and vice versa), so a spelling mismatch must
  // not bypass the exclusion into a double unlink in the other scope.
  if (state.excludeDirs.has(childPath)) return;
  { let canonChild: string | null = null; try { canonChild = realpathSync(childPath); } catch { canonChild = null; } if (canonChild !== null && state.excludeDirs.has(canonChild)) return; }
  let fd: number;
  try {
    fd = openSync(
      join(viaDir, name),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (error: unknown) {
    state.skipped += 1;
    recordExclusion(state, codeOfError(error, "PATH_ESCAPE"), childPath, 0);
    return;
  }
  try {
    let enter = false;
    try {
      assertDirectoryPinned(fd, childPath, state.procFdDir);
      const device = fstatSync(fd).dev;
      enter = device === rootDev;
      if (!enter) {
        recordExclusion(state, "PATH_ESCAPE", childPath, 0);
      }
    } catch (error: unknown) {
      enter = false;
      recordExclusion(state, codeOfError(error, "PATH_ESCAPE"), childPath, 0);
    }
    if (!enter) {
      state.skipped += 1;
      return;
    }
    walk(fd, childPath, rootDev, state, depth + 1);
  } finally {
    closeSync(fd);
  }
}

function considerFile(viaDir: string, dirPath: string, name: string, state: SweepState): void {
  const { options } = state;
  const via = join(viaDir, name);
  const path = join(dirPath, name);
  let stats: Stats;
  try {
    stats = lstatSync(via);
  } catch (error: unknown) {
    countFailure(state, codeOfError(error, "CLEANUP_FAILED"), path, 0);
    return;
  }
  if (!stats.isFile() || stats.uid !== options.ownerUid || options.now - stats.mtimeMs < options.minAgeMs) {
    return;
  }
  try {
    options.audit({ tool: "temp-sweep", outcome: "ok", path, bytes: stats.size, dev: stats.dev, ino: stats.ino });
  } catch {
    // The removal is not recorded, so the file is kept. The refused line is an audit write failure: it is counted in failed
    // and recorded in errors, and the candidate is kept.
    state.failed += 1;
    state.errors.push("AUDIT_WRITE_FAILED");
    return;
  }
  try {
    unlinkSync(via);
  } catch {
    // The unlink failed. The failure is counted with its CLEANUP_FAILED line; a refused line is counted as one more failure.
    countFailure(state, "CLEANUP_FAILED", path, stats.size);
    return;
  }
  state.removed.push({ path, bytes: stats.size, dev: stats.dev, ino: stats.ino });
}
