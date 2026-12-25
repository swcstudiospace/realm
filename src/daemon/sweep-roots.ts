// The sweep roots the startup maintenance walks (split from startup.ts for the
// module-size ratchet): which roots, bound through the root pin, deduplicated by
// canonical spelling, with the catalogue code of each failure met on the way.

import { lstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCode } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import { bindRoot, isInsideRoot, type PinnedRoot } from "../fs/root.js";
import { sessionsDirOf } from "../session/paths.js";
import { codeOf } from "./sessions.js";

// The roots the orphan sweep walks (D-1401): the policy's workspace roots, the sessions directory, the runtime directory and
// the audit directory (where a kill during the atomic write of the reconciliation's progress record leaves a temp file).
// A root that lies inside an earlier one is dropped only when that earlier root's walk reaches it, that is when both are on
// the same device: the walk never crosses into another device, so a root on its own mount (for example /projects/ssd under
// /projects) is kept. When either device cannot be read the root is kept too, because walking a directory twice costs time
// and dropping one that is not covered costs the cleanup. A root that does not exist yet (for example the runtime directory, which
// is created only when a session writes its policy) has nothing to sweep: it is skipped and is not a failure. A root that exists but
// does not bind is passed on as it is: the sweep counts it as skipped and walks nothing. Both failures are returned with their
// catalogue codes. `deviceOf` is the stat seam.
export function sweepRootsOf(
  workspaceRoots: readonly string[],
  stateDir: string,
  deviceOf: ((path: string) => number) | undefined = (path) => statSync(path).dev,
  includeStateRoots = true,
): SweepRoots {
  const effectiveDeviceOf: (path: string) => number = deviceOf;
  const rawCandidates = includeStateRoots
    ? [...workspaceRoots, sessionsDirOf(stateDir), join(stateDir, "runtime"), join(stateDir, "audit")]
    : [...workspaceRoots];
  // F-3: deduplicate roots by canonical spelling before the loop, keeping the
  // first spelling, so duplicate roots (same realPath via another spelling)
  // never produce duplicate bound/failure entries that the retroactive-drop
  // splices (keyed on realPath) could drop belonging to a different root.
  const seenCandidates = new Set<string>();
  const candidates = rawCandidates.filter((candidate) => {
    // F-6: only a resolvable candidate dedupes by canonical spelling. An
    // absent/unresolvable candidate keeps its own spelling as its key, so
    // distinct absent roots (whose canonicalOr fallback via parent+basename
    // can collide through a final-element symlink) never collapse, and each
    // spelling's bind failure is counted under that spelling.
    const canonical = tryCanonical(candidate);
    // F-5: a candidate that is itself a symlink keys by its own spelling,
    // not its canonical target: bindRoot on the symlink spelling pins/fails
    // differently from the target spelling, so canon-deduping it would
    // silently drop its failureByRoot entry (failureCodes under-report).
    // Unresolvable candidates likewise key by their own spelling
    // (namespaced so it cannot collide with a resolvable candidate's
    // canonical spelling), never by canonicalOr's parent+basename fallback,
    // which two distinct absent roots through different symlinked parents
    // can share.
    let candidateIsSymlink: boolean;
    try { candidateIsSymlink = lstatSync(candidate).isSymbolicLink(); } catch { candidateIsSymlink = false; }
    // F-3: raw keys use the un-normalized spelling: normalize() collapses
    // `..` segments lexically, so distinct candidates ('/x/../y' vs '/y',
    // different places when /x is a symlink) would share a key and one
    // would be dropped before its failure code is ever recorded.
    const key = canonical !== null && !candidateIsSymlink ? `canon:${canonical}` : `raw:${candidate}`;
    if (seenCandidates.has(key)) return false;
    seenCandidates.add(key);
    return true;
  });
  // F-9: memoize canonicalization per distinct spelling: the retroactive
  // loops called realpathSync per entry per root (O(n^2) stats on large
  // recorded sets). One syscall per distinct root string instead.
  const canonCache = new Map<string, string | null>();
  const canonOf = (path: string): string | null => {
    if (canonCache.has(path)) return canonCache.get(path) ?? null;
    const resolved = tryCanonical(path);
    canonCache.set(path, resolved);
    return resolved;
  };
  const bound: PinnedRoot[] = [];
  const roots: string[] = [];
  const failureCodes: ErrorCode[] = [];
  const failureByRoot: { readonly root: string; readonly code: ErrorCode }[] = [];
  for (const candidate of candidates) {
    if (isAbsent(candidate)) {
      continue;
    }
    let pinned: PinnedRoot;
    try {
      pinned = bindRoot(candidate);
    } catch (error: unknown) {
      const canonicalResolved = tryCanonical(candidate);
      const canonical = canonicalResolved ?? candidate;
      let coveredByBound = false;
      for (const earlier of canonicalResolved === null ? [] : bound) {
        if (!isInsideRoot(earlier, canonical)) continue;
        const relation = deviceRelation(effectiveDeviceOf, earlier.realPath, canonical);
        if (relation.known && relation.same) { coveredByBound = true; break; }
      }
      if (coveredByBound) continue;
      failureCodes.push(codeOf(error));
      // F-58: report/sweep the configured candidate spelling, not its resolved
      // target (canonical is only for the containment/device checks above).
      failureByRoot.push({ root: candidate, code: codeOf(error) });
      roots.push(candidate);
      continue;
    }
    // F-9: re-dedupe at bind time by realPath: a candidate absent at filter
    // time keyed raw: may have been created (or its spelling resolved) by
    // now, giving the same place two spellings the retroactive splices
    // keyed on realPath could double-drop. First bound spelling wins.
    if (bound.some((earlier) => earlier.realPath === pinned.realPath)) continue;
    let covered = false;
    const pendingFailures: { covering: string; code: ErrorCode }[] = [];
    for (const earlier of bound) {
      if (!isInsideRoot(earlier, pinned.realPath)) continue;
      const relation = deviceRelation(effectiveDeviceOf, earlier.realPath, pinned.realPath);
      if (!relation.known) {
        pendingFailures.push({ covering: earlier.realPath, code: relation.failure });
      } else if (relation.same) { covered = true; break; }
    }
    if (covered) {
      // F-6/F-1: same-device coverage by another bound root already reaches this
      // root, so a pending unreadable relation to a different earlier root
      // adds no failure for the covered child: where that earlier root also
      // contains the covering root, its own unreadable relation was already
      // counted against the covering root (D-1401). Recording it again under
      // the child's realPath would count one unreadable relation twice.
      continue;
    }
    // Retroactively drop earlier roots this root covers on same device, with their failures.
    for (const earlier of [...bound]) {
      if (!isInsideRoot(pinned, earlier.realPath)) continue;
      const relation = deviceRelation(effectiveDeviceOf, pinned.realPath, earlier.realPath);
      if (relation.known && relation.same) {
        const idx = bound.indexOf(earlier);
        if (idx >= 0) bound.splice(idx, 1);
        const ridx = roots.indexOf(earlier.realPath);
        if (ridx >= 0) roots.splice(ridx, 1);
        for (let i = failureByRoot.length - 1; i >= 0; i -= 1) {
          // F-5: match canonically: a failure recorded under pinned.realPath or a
          // symlink spelling canonicalizes to earlier.realPath even when its
          // stored spelling differs, so it is dropped with its covered root.
          const entryRoot = failureByRoot[i]?.root;
          // F-6: drop entries nested inside the covered earlier root too, not
          // only entries spelled exactly at it: a covered child's entry is
          // recorded under the child's realPath, and equality alone left its
          // code behind after the earlier root was dropped.
          // F-4: an unresolvable entry (tryCanonical null) is never dropped
          // here, matching the failed-root branch below: its fallback
          // spelling may lexically fall inside the dropped root without
          // naming the same place.
          const entryCanon = entryRoot === undefined ? null : canonOf(entryRoot);
          if (entryCanon !== null && isInsideRoot(earlier, entryCanon) && !bound.some((b) => b !== earlier && b.realPath === entryCanon)) {
            const rel = deviceRelation(effectiveDeviceOf, pinned.realPath, entryCanon);
            // Exact entry for the covered root itself drops unconditionally:
            // the outer relation already proved pinned covers earlier on the
            // same device, so re-proving it (which may be unknown/flaky) must
            // not leave the dropped root's failure double-counted.
            if (entryCanon === earlier.realPath || (rel.known && rel.same)) {
              failureByRoot.splice(i, 1);
              // Drop the nested failed root from roots too: the failed-root
              // retro-drop below iterates failureByRoot, from which this entry
              // is now gone, so it would never remove the roots entry and the
              // covered failed root would leak into the sweep (and its bind
              // failure be counted again).
              for (const spelling of [entryRoot, entryCanon]) { if (spelling === undefined) continue; const nestedRidx = roots.indexOf(spelling); if (nestedRidx >= 0) roots.splice(nestedRidx, 1); }
            }
          }
        }
        // failureCodes stays 1:1 with failureByRoot, in order: rebuild it from the
        // surviving per-root entries instead of deleting the first identical code,
        // which could be another root's.
        failureCodes.splice(0, failureCodes.length, ...failureByRoot.map((failure) => failure.code));
      }
    }
    // Retroactively drop failed roots (never bound, so never in `bound`) this root covers
    // on the same device, with their failures: the covering walk reaches their subtree.
    for (const failure of [...failureByRoot]) {
      // F-66/F-67: equality is coverage (isInsideRoot is inclusive), so a
      // failed root spelling the pinned root itself is dropped like any
      // covered failure. Test the canonical spelling, not the stored
      // candidate spelling (F-58 keeps the candidate for reporting): a
      // failed root named through a symlink or a non-canonical spelling
      // inside this root is covered even though its spelling is not.
      // F-5: an unresolvable failure root has no trustworthy canonical
      // spelling (canonicalOr would fall back to its candidate spelling, whose
      // lexical containment and device stats need not name the same place),
      // so it is never retroactively dropped as covered.
      const canonical = canonOf(failure.root);
      if (canonical === null || !isInsideRoot(pinned, canonical)) continue;
      // Still-bound guard (as in the bound-root drop above): a pending-failure
      // entry for a root that remains bound must not remove that root from
      // `roots` while leaving it in `bound`, which neither sweeps nor counts
      // it. Skipping here also avoids re-evaluating deviceRelation for a pair
      // whose earlier evaluation dropped (or kept) the bound root.
      if (bound.some((b) => b.realPath === canonical)) continue;
      const relation = deviceRelation(effectiveDeviceOf, pinned.realPath, canonical);
      // No dirname fallback: a bind mount at the file itself is on a different
      // device than its parent, so same-device(parent) must never drop this root.
      if (relation.known && relation.same) {
        const ridx = roots.indexOf(failure.root);
        if (ridx >= 0) roots.splice(ridx, 1);
        for (let i = failureByRoot.length - 1; i >= 0; i -= 1) {
          { const er = failureByRoot[i]?.root; if (er === failure.root || (er !== undefined && canonOf(er) === canonical)) failureByRoot.splice(i, 1); }
        }
        failureCodes.splice(0, failureCodes.length, ...failureByRoot.map((entry) => entry.code));
      }
    }
    // One failure per kept root per code, however many earlier roots cover it with an
    // unreadable device relation: the covering root is not part of the identity, so a
    // root inside two earlier roots counts the identical code once, not per ancestor.
    // F-14: a covering root retroactively removed above is no longer bound, so a
    // pending failure recorded against it (this root's relation to it was
    // unreadable) must not be counted against the covering root that remains.
    const stillBound = new Set(bound.map((entry) => entry.realPath));
    const recordedCodes = new Set(failureByRoot.filter((f) => f.root === pinned.realPath || canonOf(f.root) === pinned.realPath).map((f) => f.code));
    // F-41: also drop a pending failure whose covering root lies inside this root
    // (pinned covers it, equal roots included): pinned's own walk reaches that
    // subtree, so counting the unknown relation against pinned over-counts a
    // failure for a subtree the walk may device-filter, marking maintenance
    // incomplete spuriously. The kept covering root is still walked on its own.
    for (const failure of pendingFailures.filter((entry) => stillBound.has(entry.covering) && !isInsideRoot(pinned, entry.covering))) {
      if (recordedCodes.has(failure.code)) continue;
      recordedCodes.add(failure.code);
      failureCodes.push(failure.code);
      failureByRoot.push({ root: pinned.realPath, code: failure.code });
    }
    bound.push(pinned);
    roots.push(pinned.realPath);
  }
  // F-5: failureCodes/failureByRoot must not diverge from roots: a failure
  // whose root was retroactively dropped (spelling mismatch vs canonical)
  // is dropped with its root, so callers never double-count it.
  const sweptCanon = new Set(roots.map((root) => canonOf(root)).filter((root): root is string => root !== null));
  const rootSpellings = new Set(roots);
  const keptFailures = failureByRoot.filter((failure) => {
    if (rootSpellings.has(failure.root)) return true;
    const canon = canonOf(failure.root);
    return canon !== null && (rootSpellings.has(canon) || sweptCanon.has(canon));
  });
  return { roots, failureCodes: keptFailures.map((failure) => failure.code), failureByRoot: keptFailures };
}

export function tryCanonical(candidate: string): string | null {
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
}

// Whether nothing is at the path. Only ENOENT counts: any other stat failure is left to bindRoot, which counts it as before.
function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error: unknown) {
    return errnoOf(error) === "ENOENT";
  }
}

// The sweep roots, and the catalogue code of each failure met while finding them.
export interface SweepRoots {
  readonly roots: readonly string[];
  readonly failureCodes: readonly ErrorCode[];
  // Each failureCode with the root it belongs to, so a caller walking overlapping root
  // scopes can count a shared root's failure only once.
  readonly failureByRoot: readonly { readonly root: string; readonly code: ErrorCode }[];
}

// Whether two roots lie on one device. A device that cannot be read gives an unknown relation, carrying the code of the failed stat.
type DeviceRelation = { readonly known: true; readonly same: boolean } | { readonly known: false; readonly failure: ErrorCode };

function deviceRelation(deviceOf: (path: string) => number, covering: string, nested: string): DeviceRelation {
  try {
    return { known: true, same: deviceOf(covering) === deviceOf(nested) };
  } catch (error: unknown) {
    // The root is kept and walked on its own, the conservative answer to an unreadable device; the caller counts the code.
    return { known: false, failure: codeOf(error) };
  }
}

// The notice text (D-1404): present only when the startup maintenance destroyed a container or a session record, or adopted a
// session. The destroyed and the adopted sessions are two sentences, joined by a space.
