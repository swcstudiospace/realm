// Session record persistence (D-37, RT-07). Records live at
// <stateDir>/sessions/<sessionId>.json, the directory at mode 0700 and each record at
// mode 0600. Every write is validated against the frozen session-record schema and
// goes through the atomic replace without a lock, because the realm owns these files.
//
// D-14 one-way: later phases read these files (reaping in Phase 4 keys off them). A
// change to the field set or the location needs a migration, so the record carries
// exactly the frozen fields and no token, secret, or environment value.

import { existsSync, closeSync, constants, fchmodSync, fsyncSync, fstatSync, futimesSync, linkSync, mkdirSync, openSync, opendirSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { validate, type SessionRecord, type Tenancy } from "../contract/validate.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import {
  atomicWriteFile,
  sha256Hex,
  assertDirectoryPinned,
  pinDirectory,
  syncDirectory,
  WriteNotAtomicError,
} from "../fs/atomic-write.js";
import { errnoOf, lstatIfPresent, openCanonical, PROC_FD_DIR } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId, recordFileName, sessionsDirOf } from "./paths.js";

const DIRECTORY_MODE = 0o700;
const RECORD_SUFFIX = ".json";

// How long a quarantined record is kept before startup prunes it (F8), in milliseconds.
// Exported so startup passes it explicitly (F-6) rather than relying on a
// callee's default-parameter semantics.
export const QUARANTINE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// A stored record paired with the hash of the exact bytes it was read from. The hash
// is the expected prior content for the next save: if another writer lands first, the
// atomic replace's recheck no longer matches and the save fails instead of clobbering.
export interface LoadedSessionRecord {
  readonly record: SessionRecord | null;
  readonly sha256: string | null;
}

export class SessionStore {
  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  // Writes the record only when the target still holds the content the caller observed
  // at its load: expectedPriorSha256 is that observation (from loadWithHash), or null
  // when the caller observed no record. A record written since the load fails the
  // atomic replace's prior-hash recheck as LOCK_CONFLICT; it is never silently
  // overwritten, and expecting no record likewise conflicts with an existing one.
  save(record: SessionRecord, expectedPriorSha256: string | null): void {
    const checked = validate("sessionRecord", record);
    if (!checked.ok) {
      throw checked.error;
    }
    const fileName = recordFileName(record.sessionId);
    const dir = sessionsDirOf(this.stateDir);
    mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
    const root = bindRoot(dir);
    const target = join(root.realPath, fileName);
    const text = `${JSON.stringify(orderedFields(checked.value), null, 2)}\n`;
    atomicWriteFile(target, text, { expectedPriorSha256 });
  }

  // The stored record paired with the hash of the bytes it was read from, or a null
  // record and a null hash when the session has no record. The hash is taken over the
  // text just read through the canonical descriptor, not a fresh observation of the
  // path, so the pair can never name a newer file than the record came from.
  loadWithHash(sessionId: string): LoadedSessionRecord {
    const fileName = recordFileName(sessionId);
    const dir = sessionsDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return { record: null, sha256: null };
    }
    const opened = openCanonical(bindRoot(dir), fileName);
    if (opened.status === "absent") {
      return { record: null, sha256: null };
    }
    let text: string;
    try {
      text = readFileSync(opened.fd, "utf8");
    } finally {
      closeSync(opened.fd);
    }
    return { record: parseRecord(text), sha256: sha256Hex(text) };
  }

  // The stored record, or null when the session has no record.
  load(sessionId: string): SessionRecord | null {
    return this.loadWithHash(sessionId).record;
  }

  // The session ids of the record files, sorted (D-85). A name is taken only when it is a regular file
  // ending in .json whose stem passes isSessionId. No file is opened or parsed, so a corrupt record is
  // still listed and can be deleted. An absent sessions directory lists nothing.
  list(): string[] {
    const dir = sessionsDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return [];
    }
    const ids: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(RECORD_SUFFIX)) {
        continue;
      }
      const sessionId = entry.name.slice(0, -RECORD_SUFFIX.length);
      if (isSessionId(sessionId)) {
        ids.push(sessionId);
      }
    }
    return ids.sort();
  }

  // Quarantining a record that does not exist is a no-op; an existing record is moved, byte for byte,
  // to <sessions>/quarantine/<sessionId>.json (mode 0600 under a 0700 directory), from where a
  // later start or an operator can restore it by moving it back. The startup reap quarantines
  // instead of deleting when a record's container is simply gone (F2): the record is the only
  // durable trace of the session, and its container may have been removed by the compute
  // driver's adoption in the same boot, which is a driver verdict, not a session verdict.
  quarantine(sessionId: string): void {
    const fileName = recordFileName(sessionId);
    const dir = sessionsDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return;
    }
    const root = bindRoot(dir);
    const opened = openCanonical(root, fileName);
    if (opened.status === "absent") {
      return;
    }
    const quarantineDir = join(root.realPath, "quarantine");
    let sessionsFd: number;
    try {
      sessionsFd = pinDirectory(root.realPath, PROC_FD_DIR);
    } catch (error: unknown) {
      closeSync(opened.fd);
      throw error;
    }
    // The quarantine directory is reached relative to the pinned sessions fd (with
    // O_NOFOLLOW), never by pathname, so a symlink swapped in at sessions/quarantine
    // after the check cannot redirect the move.
    const quarantineViaSessions = join(PROC_FD_DIR, String(sessionsFd), "quarantine");
    const existing = lstatIfPresent(quarantineViaSessions);
    let createdQuarantineDir = false;
    if (existing === null) {
      try {
        mkdirSync(quarantineViaSessions, { mode: DIRECTORY_MODE });
        createdQuarantineDir = true;
      } catch (error: unknown) {
        if (errnoOf(error) !== "EEXIST") {
          closeSync(sessionsFd);
          closeSync(opened.fd);
          throw error;
        }
      }
    } else if (!existing.isDirectory() || existing.isSymbolicLink()) {
      closeSync(sessionsFd);
      closeSync(opened.fd);
      throw makeRealmError("PATH_ESCAPE");
    }
    let quarantineFd: number | undefined;
    try {
      quarantineFd = openSync(quarantineViaSessions, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const openedDir = fstatSync(quarantineFd);
      const namedDir = lstatIfPresent(quarantineViaSessions);
      if (!openedDir.isDirectory() || namedDir === null || namedDir.isSymbolicLink() || !namedDir.isDirectory() || openedDir.dev !== namedDir.dev || openedDir.ino !== namedDir.ino) {
        throw makeRealmError("PATH_ESCAPE");
      }
      // The opened quarantine dir must be the one inside the pinned sessions root, not a swapped-in dir elsewhere.
      if (realpathSync(quarantineViaSessions) !== quarantineDir) throw makeRealmError("PATH_ESCAPE");
    } catch (error: unknown) {
      if (quarantineFd !== undefined) { try { closeSync(quarantineFd); } catch { /* keep the failure */ } }
      closeSync(sessionsFd);
      closeSync(opened.fd);
      if (error instanceof RealmError) throw error;
      throw makeRealmError("PATH_ESCAPE");
    }
    try {
      assertDirectoryPinned(quarantineFd, quarantineDir, PROC_FD_DIR);
      assertDirectoryPinned(sessionsFd, root.realPath, PROC_FD_DIR);
      const sourceStat = fstatSync(opened.fd);
      if (!sourceStat.isFile()) {
        throw makeRealmError("PATH_ESCAPE");
      }
      // F-9: session records are small JSON; refuse an oversize planted
      // file before any whole-record buffering (hash/copy reads below).
      if (sourceStat.size > 1_048_576) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const sourceMode = sourceStat.mode & 0o777;
      // F-4: a failed mode restore is surfaced (CLEANUP_FAILED), never
      // silently swallowed leaving the live record at 0600 unreported.
      const restoreSourceMode = (): void => { try { fchmodSync(opened.fd, sourceMode); } catch { throw makeRealmError("CLEANUP_FAILED"); } };
      const sourceVia = join(PROC_FD_DIR, String(sessionsFd), fileName);
      const named = lstatIfPresent(sourceVia);
      if (named === null || named.isSymbolicLink() || !named.isFile() || named.dev !== sourceStat.dev || named.ino !== sourceStat.ino) {
        throw makeRealmError("PATH_ESCAPE");
      }
      // F-7/F-5: tighten only a quarantine directory this call itself created
      // (mkdir succeeded here), never one another process created concurrently
      // (EEXIST race) or an existing dir an operator may have loosened.
      if (createdQuarantineDir) fchmodSync(quarantineFd, DIRECTORY_MODE);
      const stem = fileName.slice(0, -RECORD_SUFFIX.length);
      const MAX_QUARANTINE_ATTEMPTS = 100;
      let destVia = "";
      // The bytes of the EXDEV fallback copy, captured once (the descriptor is at EOF after
      // the first read, so a retry after an EEXIST must reuse them, never re-read empty).
      let copiedBytes: Buffer | undefined;
      // The identity of the destination this attempt created (the source inode for a
      // hard link, the new inode for an EXDEV copy), so a later cleanup unlinks only
      // that copy -- never a replacement trace another quarantine left at destVia.
      let destIdentity: { readonly dev: number; readonly ino: number } | undefined;
      const readAllOpened = (): Buffer => { const chunks: Buffer[] = []; let off = 0; for (;;) { const chunk = Buffer.alloc(65_536); const n = readSync(opened.fd, chunk, 0, chunk.length, off); if (n <= 0) break; chunks.push(chunk.subarray(0, n)); off += n; if (off > 1_048_576) throw makeRealmError("SCHEMA_INVALID"); } return Buffer.concat(chunks); };
      // F-5: recomputed per successful link attempt below: a retry after
      // EEXIST may link a source that changed since a pre-loop hash.
      let sourceHashAtLink = "";
      for (let attempt = 0; attempt < MAX_QUARANTINE_ATTEMPTS; attempt += 1) {
        // The retry separator is '~', outside the session-id charset, so a retry
        // trace can never be mistaken for a legitimate id ending in -<digits>.
        const destName = attempt === 0 ? fileName : `${stem}~${String(attempt)}${RECORD_SUFFIX}`;
        destVia = join(PROC_FD_DIR, String(quarantineFd), destName);
        // A retry (after an EEXIST) must never inherit the previous attempt's
        // dest identity: cleanup for this attempt unlinks only its own copy.
        destIdentity = undefined;
        try {
          // F-6: hash the source BEFORE linkSync, so a concurrent in-place
          // rewrite after the link cannot hash to itself and pass: the
          // post-link re-read below compares against this pre-link hash
          // (the EXDEV path already compares against its captured bytes).
          sourceHashAtLink = sha256Hex(readAllOpened());
          linkSync(sourceVia, destVia);
          // F-3: the dest link now exists but its mode is not yet tightened
          // (the inner block below does that), so a hash-read failure here
          // (source grown past the limit, or a read error) must drop our
          // link -- only while it still names the source inode -- before
          // the failure propagates, or a duplicate trace leaks. The shared
          // inode's mode was not touched yet, so no mode restore is owed.
          // Bind hash-failure cleanup to the inode destVia actually names
          // now (the linked identity): if sourceVia was swapped between
          // the lstat check and linkSync, destVia names the replacement,
          // and unlinking by the source identity would strand that link.
          const linkedDest = lstatIfPresent(destVia);
          const hashCleanupIdentity =
            linkedDest !== null && linkedDest.isFile() && !linkedDest.isSymbolicLink()
              ? { dev: linkedDest.dev, ino: linkedDest.ino }
              : { dev: sourceStat.dev, ino: sourceStat.ino };
          try {
            if (sha256Hex(readAllOpened()) !== sourceHashAtLink) throw makeRealmError("LOCK_CONFLICT");
          } catch (hashError: unknown) {
            try { unlinkIfIdentity(destVia, hashCleanupIdentity.dev, hashCleanupIdentity.ino); } catch { /* keep the hash failure */ }
            throw hashError;
          }
          // F-5: identity of the inode our link actually created at destVia,
          // captured before any mismatch check: if sourceVia was swapped
          // between the lstat check and linkSync, destVia names the
          // replacement inode, and cleanup below must unlink by THAT
          // identity (unlinking by the source identity can never remove
          // it, stranding our dest link with the replacement's loose mode).
          let linkedIdentity: { readonly dev: number; readonly ino: number } | undefined;
          // F-12: bind dest identity to the inode actually linked, opened
          // through destVia, and require it to be the source inode before
          // fchmodding or retaining it: a destination name swapped between
          // linkSync and this open must fail closed here (its inode is not
          // ours to chmod, keep, or unlink, and the source stays live),
          // because the source-only recheck below cannot see a dest swap.
          try {
            const destFdNow = openSync(destVia, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
              const destNow = fstatSync(destFdNow);
              linkedIdentity = { dev: destNow.dev, ino: destNow.ino };
              if (!destNow.isFile() || destNow.dev !== sourceStat.dev || destNow.ino !== sourceStat.ino) throw makeRealmError("LOCK_CONFLICT");
              destIdentity = { dev: destNow.dev, ino: destNow.ino };
              fchmodSync(destFdNow, 0o600);
            } finally { closeSync(destFdNow); }
          } catch {
            // Unlink by identity, never by name: a name swapped in between
            // an lstat check and a by-name unlink is not ours to delete.
            // Restore the source mode only once our dest link is gone (or
            // the name no longer names our inode); while it survives, keep
            // the shared inode tightened at 0600.
            // F-5: unlink the copy our link created (linkedIdentity),
            // falling back to the source identity when the dest could not
            // be opened at all (our link to the source inode may still be
            // the name's identity then).
            // F-7: when openSync(destVia) itself failed, linkedIdentity is
            // unknown here, but the dest hard link just created must not be
            // stranded: bind cleanup to the post-link lstat identity (as
            // the hash-failure path above does) and unlink by it.
            const postLink = linkedIdentity === undefined ? lstatIfPresent(destVia) : null;
            const cleanupIdentity =
              linkedIdentity ??
              (postLink !== null && postLink.isFile() && !postLink.isSymbolicLink()
                ? { dev: postLink.dev, ino: postLink.ino }
                : undefined);
            const dropped =
              cleanupIdentity === undefined ? postLink === null : unlinkIfIdentity(destVia, cleanupIdentity.dev, cleanupIdentity.ino);
            const namedNow = lstatIfPresent(destVia);
            if (dropped || cleanupIdentity === undefined || namedNow === null || namedNow.dev !== cleanupIdentity.dev || namedNow.ino !== cleanupIdentity.ino) {
              restoreSourceMode();
            } else {
              try { fchmodSync(opened.fd, 0o600); } catch { /* best effort */ }
            }
            throw makeRealmError("CLEANUP_FAILED");
          }
          break;
        } catch (error: unknown) {
          const code = errnoOf(error);
          if (code === "EEXIST") {
            if (attempt === MAX_QUARANTINE_ATTEMPTS - 1) throw makeRealmError("CLEANUP_FAILED");
            continue;
          }
          if (code === "EXDEV") {
            // F-17: create exclusively and pin the new file's identity, so the
            // partial-copy cleanup below can unlink only the file this attempt
            // created -- never a concurrent quarantine's trace at the same name.
            // F-3: the copy is built under a unique `.prune-*` temp name (never
            // a `.json` trace name) and only published to destVia by an
            // exclusive link once its identity and bytes are proved, so a
            // failed copy can neither masquerade as a restorable trace in
            // listQuarantined() nor block the primary dest name.
            const tempName = `.prune-${randomUUID()}`;
            const tempVia = join(PROC_FD_DIR, String(quarantineFd), tempName);
            let tempCreated = false;
            let created: { readonly dev: number; readonly ino: number } | undefined;
            try {
              if (copiedBytes === undefined) {
                // F-7: read from absolute position 0 on the pinned fd; the
                // offset may have advanced (header read / prior attempt), so
                // a sequential readFileSync(fd) could capture a truncated copy.
                // F-5: read to EOF in chunks instead of allocating the
                // stale initial size, so growth is captured (and then
                // rejected by the size rechecks) rather than silently
                // truncated into a torn copy that can pass them.
                const chunks: Buffer[] = [];
                let readOff = 0;
                for (;;) {
                  const chunk = Buffer.alloc(65_536);
                  const n = readSync(opened.fd, chunk, 0, chunk.length, readOff);
                  if (n <= 0) break;
                  chunks.push(chunk.subarray(0, n));
                  readOff += n;
                  if (readOff > 1_048_576) throw makeRealmError("SCHEMA_INVALID");
                }
                copiedBytes = Buffer.concat(chunks);
                // Re-stat after the read: a size change under the copy fails
                // the comparison below (LOCK_CONFLICT) rather than unlinking
                // the source over a short copy.
                if (copiedBytes.length !== fstatSync(opened.fd).size) throw makeRealmError("LOCK_CONFLICT");
              }
              const destFd = openSync(tempVia, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
              tempCreated = true;
              try {
                let made: ReturnType<typeof fstatSync>;
                try {
                  made = fstatSync(destFd);
                } catch (fstatError: unknown) {
                  // F-4: bind the identity to this open descriptor via its
                  // /proc/self/fd path, never to the destVia name alone: if
                  // our file was unlinked and replaced, the fd still names
                  // our (now unlinked) inode, so unlinkIfIdentity below finds
                  // a different inode at the name and unlinks nothing.
                  const viaFd = statSync(join(PROC_FD_DIR, String(destFd)));
                  created = { dev: viaFd.dev, ino: viaFd.ino };
                  throw fstatError;
                }
                created = { dev: made.dev, ino: made.ino };
                // Pin the dest identity as soon as it is known, not after the
                // write loop, so cleanup can never act on a stale identity.
                destIdentity = created;
                // A single write may be short on a large record: loop until every byte is
                // written, then fsync before close so the comparison below reads the
                // durable copy and the source is never unlinked over a partial one.
                let offset = 0;
                while (offset < copiedBytes.length) {
                  const written = writeSync(destFd, copiedBytes, offset, copiedBytes.length - offset);
                  if (written <= 0) throw makeRealmError("CLEANUP_FAILED");
                  offset += written;
                }
                fsyncSync(destFd);
                destIdentity = created;
              } finally {
                closeSync(destFd);
              }
              // Publish under the trace name only now that the copy's identity
              // and bytes are proved; the link is exclusive, so an EEXIST here
              // retries at the next dest name and never overwrites a trace.
              linkSync(tempVia, destVia);
              destIdentity = created;
              try {
                unlinkIfIdentity(tempVia, created.dev, created.ino);
              } catch { /* stranded .prune-* temp is pruned past retention; dest is published */ }
            } catch (copyError: unknown) {
              // Drop only this attempt's temp copy: by identity when bound, else
              // by its unguessable unique name (F-3) -- never destVia, whose name
              // may now carry a concurrent quarantine's trace. The partial copy
              // was never published to a `.json` trace name either way.
              if (tempCreated) {
                if (created !== undefined) { try { unlinkIfIdentity(tempVia, created.dev, created.ino); } catch { /* pruned past retention */ } }
                else { try { unlinkSync(tempVia); } catch { /* pruned past retention */ } }
              }
              if (errnoOf(copyError) === "EEXIST") {
                if (attempt === MAX_QUARANTINE_ATTEMPTS - 1) throw makeRealmError("CLEANUP_FAILED");
                continue;
              }
              throw copyError;
            }
            break;
          }
          throw error;
        }
      }
      if (destVia === "") throw makeRealmError("CLEANUP_FAILED");
      // Unlink destVia only while it is still the copy this attempt created.
      const unlinkDestIfOurs = (): boolean => {
        if (destIdentity === undefined) {
          // F-4: no dest identity bound yet -- the dest name is ours-gone
          // when it no longer names the source inode, so mode restore
          // must not be skipped (and 0600 re-tightened) on this path.
          const namedDest = lstatIfPresent(destVia);
          return namedDest === null || namedDest.dev !== sourceStat.dev || namedDest.ino !== sourceStat.ino;
        }
        // Only unlink while still our inode (opened O_NOFOLLOW); never fall back
        // to an unconditional by-name unlink on a transient identity failure.
        if (unlinkIfIdentity(destVia, destIdentity.dev, destIdentity.ino)) return true;
        const nowNamed = lstatIfPresent(destVia);
        return nowNamed === null || nowNamed.dev !== destIdentity.dev || nowNamed.ino !== destIdentity.ino;
      };
      // Pre-source-unlink failures drop the dest link, but on the hard-link
      // path dest and source share an inode whose mode was tightened to
      // 0600: once the dest name is gone, restore the source mode (mirroring
      // the stamp-failure restore). If the dest name survives, keep 0600.
      const dropDestAndRestoreSourceMode = (): void => {
        const dropped = unlinkDestIfOurs();
        // Hard-link dest shares the source inode tightened to 0600: restore
        // the live source's original mode only once the dest name is gone.
        // If it survives, keep the shared inode tightened at 0600 so the
        // quarantine copy is not loosened beside the failed quarantine.
        if (copiedBytes === undefined) {
          if (dropped) restoreSourceMode();
          // F-5: best-effort only: throwing here would mask the caller's
          // LOCK_CONFLICT; the surviving dest keeps its inode at 0600.
          else { try { fchmodSync(opened.fd, 0o600); } catch { /* keep the original failure */ } }
        }
      };
      if (copiedBytes !== undefined) {
        // The copy is not atomic like the link: prove it holds exactly the source bytes
        // captured above, and that the source itself did not change under the copy,
        // before the source is unlinked below. On any mismatch drop the copy and fail,
        // leaving the original (the only recoverable trace) in place.
        let destBytes: Buffer;
        try {
          const destFd = openSync(destVia, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const destStat = fstatSync(destFd);
            if (destIdentity !== undefined && (destStat.dev !== destIdentity.dev || destStat.ino !== destIdentity.ino)) throw makeRealmError("LOCK_CONFLICT");
            destBytes = readFileSync(destFd);
          } finally { closeSync(destFd); }
        } catch {
          unlinkDestIfOurs();
          throw makeRealmError("LOCK_CONFLICT");
        }
        // Re-read source bytes now: catches same-size in-place rewrites that
        // restored mtime/ctime would otherwise hide from the stat checks.
        try {
          // F-5: re-read to EOF too, so a source grown past the fstat size
          // used for a fixed allocation cannot hash-match the copy.
          const chunks: Buffer[] = [];
          let off = 0;
          for (;;) { const chunk = Buffer.alloc(65_536); const n = readSync(opened.fd, chunk, 0, chunk.length, off); if (n <= 0) break; chunks.push(chunk.subarray(0, n)); off += n; if (off > 1_048_576) { unlinkDestIfOurs(); throw makeRealmError("LOCK_CONFLICT"); } }
          if (sha256Hex(Buffer.concat(chunks)) !== sha256Hex(copiedBytes)) { unlinkDestIfOurs(); throw makeRealmError("LOCK_CONFLICT"); }
        } catch (e: unknown) { if (e instanceof RealmError) throw e; unlinkDestIfOurs(); throw makeRealmError("LOCK_CONFLICT"); }
        const sourceAgain = fstatSync(opened.fd);
        if (
          destBytes.length !== copiedBytes.length ||
          sha256Hex(destBytes) !== sha256Hex(copiedBytes) ||
          copiedBytes.length !== sourceStat.size ||
          sourceAgain.size !== sourceStat.size ||
          sourceAgain.mtimeMs !== sourceStat.mtimeMs
          // No ctimeMs check (F-1): sourceStat predates the first read, which
          // can itself bump atime/ctime under relatime; content is already
          // proved by the hash re-read above.
        ) {
          unlinkDestIfOurs();
          throw makeRealmError("LOCK_CONFLICT");
        }
      }
      if (copiedBytes === undefined) {
        let verificationFailed = false;
        try {
          const nowStat = fstatSync(opened.fd);
          verificationFailed = sha256Hex(readAllOpened()) !== sourceHashAtLink || nowStat.size !== sourceStat.size || nowStat.mtimeMs !== sourceStat.mtimeMs;
        } catch (error: unknown) {
          // F-5: the dest hard link already exists; drop it (and restore the
          // source mode) before the verification error propagates.
          try { dropDestAndRestoreSourceMode(); } catch { /* keep the verification failure */ }
          throw error;
        }
        if (verificationFailed) {
          dropDestAndRestoreSourceMode();
          throw makeRealmError("LOCK_CONFLICT");
        }
      }
      const recheck = lstatIfPresent(sourceVia);
      const destRecheck = destIdentity === undefined ? null : lstatIfPresent(destVia);
      if (
        recheck === null || recheck.dev !== sourceStat.dev || recheck.ino !== sourceStat.ino ||
        destIdentity !== undefined && (destRecheck === null || destRecheck.dev !== destIdentity.dev || destRecheck.ino !== destIdentity.ino)
      ) {
        dropDestAndRestoreSourceMode();
        throw makeRealmError("LOCK_CONFLICT");
      }
      // F-69: for a hard link, destVia and sourceVia are the same inode, so
      // stamping the dest also rewrites the live source record's times. If the
      // quarantine then fails and drops the dest link, restore the source's
      // original times so it does not look freshly written. An EXDEV copy is a
      // separate inode and never touches the source times.
      // F-7: make the dest link/copy durable BEFORE unlinking the source, and
      // stamp AFTER unlinking the source. For a hard link dest and source share
      // an inode, so stamping before the unlink would rewrite the live record's
      // times; if a later step then failed (and a persistent futimesSync
      // failure made restoring them impossible) the live record would keep the
      // stamp. Stamping after the unlink cannot corrupt a live record: the
      // source name is already gone and the dest (synced) holds the trace.
      try {
        fsyncSync(quarantineFd);
      } catch {
        dropDestAndRestoreSourceMode();
        throw makeRealmError("CLEANUP_FAILED");
      }
      // F-47: if the source unlink fails, drop this attempt's dest copy before
      // failing, so no duplicate trace survives beside the live record. The
      // source was never stamped, so its times are intact.
      // F-4: rename-and-reprove unlink, so a record replaced at sourceVia
      // after the recheck above is never unlinked in place of the examined
      // inode the dest copy was proved against.
      let sourceUnlinked = false;
      try { sourceUnlinked = unlinkIfIdentity(sourceVia, sourceStat.dev, sourceStat.ino); } catch { sourceUnlinked = false; }
      if (!sourceUnlinked) {
        try { dropDestAndRestoreSourceMode(); } catch { /* keep the CLEANUP_FAILED below */ }
        throw makeRealmError("CLEANUP_FAILED");
      }
      try {
        fsyncSync(sessionsFd);
        fsyncSync(quarantineFd);
      } catch {
        // The move itself is complete; stamp below still attempts retention times.
      }
      // Retention runs from the quarantine time, not the record's original
      // mtime (a hard link carries the original mtime): stamp the retained
      // file now, retrying a transient futimesSync failure. A persistent
      // failure leaves the (durable, synced) trace in place unstamped rather
      // than unlinking it and losing the only trace; the throw reports it.
      let stamped = false;
      for (let attempt = 0; attempt < 3 && !stamped; attempt += 1) {
        let destFd: number | undefined;
        try {
          const stamp = new Date();
          destFd = openSync(destVia, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const destNow = fstatSync(destFd);
          if (!destNow.isFile() || destIdentity === undefined || destNow.dev !== destIdentity.dev || destNow.ino !== destIdentity.ino) throw makeRealmError("LOCK_CONFLICT");
          futimesSync(destFd, stamp, stamp);
          fsyncSync(destFd);
          stamped = true;
        } catch { /* retry; persistent failure handled below */ } finally {
          if (destFd !== undefined) { try { closeSync(destFd); } catch { /* keep dest */ } }
        }
      }
      // A persistent stamp failure after the source unlink leaves the durable trace in
      // place unstamped, where its original mtime would make the next startup's prune
      // drop a just-quarantined record: throw so the failure is reported, leaving the
      // trace itself in place rather than unlinking the only copy.
      try { fsyncSync(quarantineFd); } catch { /* trace already durable from earlier sync */ }
      if (!stamped) {
        // Restore the live record where possible, so the unstamped trace is not
        // left in quarantine to be pruned as long-expired at the next startup
        // and the reap counts a failure (the record is back in the live store).
        // For a hard link, link the dest name back to the source name (same
        // inode) and drop the dest name; for an EXDEV copy, recreate the source
        // from the captured bytes. Any restore failure leaves the trace in place.
        try {
          if (copiedBytes === undefined) {
            const destNowNamed = lstatIfPresent(destVia);
            if (destIdentity === undefined || destNowNamed === null || destNowNamed.dev !== destIdentity.dev || destNowNamed.ino !== destIdentity.ino) throw makeRealmError("LOCK_CONFLICT");
            if (lstatIfPresent(sourceVia) !== null) throw makeRealmError("LOCK_CONFLICT");
            linkSync(destVia, sourceVia);
            // F-12: source and dest share an inode, so loosening the mode
            // before dropping the dest name would leave a surviving
            // duplicate trace world-readable. Drop the dest name first;
            // only then restore the source mode and original times. If the
            // drop fails, re-tighten the shared inode to 0600 instead.
            if (unlinkDestIfOurs()) {
              try { futimesSync(opened.fd, sourceStat.atime, sourceStat.mtime); } catch { /* times best effort */ }
              restoreSourceMode();
            } else {
              try { fchmodSync(opened.fd, 0o600); } catch { /* best effort */ }
            }
          } else {
            let restoredFd: number | undefined;
            try {
              restoredFd = openSync(sourceVia, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
              let offset = 0;
              while (offset < copiedBytes.length) {
                const written = writeSync(restoredFd, copiedBytes, offset, copiedBytes.length - offset);
                if (written <= 0) throw makeRealmError("CLEANUP_FAILED");
                offset += written;
              }
              fchmodSync(restoredFd, sourceMode);
              fsyncSync(restoredFd);
            } catch (restoreError: unknown) {
              // Never unlink sourceVia by name: if the exclusive create failed
              // (e.g. EEXIST) that name is not a partial copy of ours. Leaving
              // a partial restore preserves information; dest trace also stays.
              if (restoredFd !== undefined) { try { closeSync(restoredFd); } catch { /* keep failure */ } restoredFd = undefined; }
              throw restoreError;
            }
            closeSync(restoredFd);
            try { fsyncSync(sessionsFd); } catch { /* restored name already linked */ }
            unlinkDestIfOurs();
          }
          try { fsyncSync(sessionsFd); } catch { /* restored name already linked */ }
          try { fsyncSync(quarantineFd); } catch { /* trace already durable from earlier sync */ }
        } catch { /* leave the durable trace in place; the throw below reports it */ }
        throw makeRealmError("CLEANUP_FAILED");
      }
    } finally {
      // Guard each close: a throwing close must neither mask the computed
      // result nor skip the remaining closes and leak those descriptors.
      try { closeSync(quarantineFd); } catch { /* keep the result */ }
      try { closeSync(sessionsFd); } catch { /* keep the result */ }
      try { closeSync(opened.fd); } catch { /* keep the result */ }
    }
  }

  // The session ids held in quarantine, sorted and deduplicated across re-quarantines.
  // Operators restore one by moving its file back to the sessions directory.
  listQuarantined(): string[] {
    const dir = join(sessionsDirOf(this.stateDir), "quarantine");
    const stats = lstatIfPresent(dir);
    if (stats === null) {
      return [];
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw makeRealmError("PATH_ESCAPE");
    }
    let fd: number;
    try { fd = pinDirectory(dir, PROC_FD_DIR); } catch { throw makeRealmError("PATH_ESCAPE"); }
    try {
      // Bind the pinned fd to the inode lstat named above, not only to the pathname
      // again: a directory swapped in between the lstat and the pin passes the
      // pathname check against itself, so only the initial inode closes that window.
      const opened = fstatSync(fd);
      if (opened.dev !== stats.dev || opened.ino !== stats.ino) throw makeRealmError("PATH_ESCAPE");
      assertDirectoryPinned(fd, dir, PROC_FD_DIR);
      const via = join(PROC_FD_DIR, String(fd));
      const stems: string[] = [];
      for (const entry of readdirSync(via, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(RECORD_SUFFIX)) continue;
        stems.push(entry.name.slice(0, -RECORD_SUFFIX.length));
      }
      // A retry suffix (~1..~99) is stripped exactly once: quarantine adds
      // exactly one ~<attempt> to the stem, and '~' is outside the session-id
      // charset, so session-1~1 is a retry of session-1, never of session.
      // Legacy `-<attempt>` traces are listed whole: stripping them cannot
      // tell a retry of session from a first trace of session-1, and listing
      // whole never omits a legitimate id (F-48).
      const ids = new Set<string>();
      for (const stem of stems) {
        let sessionId = stem;
        const digits = /~(\d+)$/.exec(sessionId)?.[1];
        if (digits !== undefined) {
          const attemptNumber = Number(digits);
          const base = sessionId.slice(0, sessionId.length - digits.length - 1);
          if (String(attemptNumber) === digits && attemptNumber >= 1 && attemptNumber <= 99) {
            sessionId = base;
          }
        }
        if (isSessionId(sessionId)) ids.add(sessionId);
      }
      return [...ids].sort();
    } catch (error: unknown) { if (error instanceof RealmError) throw error; throw makeRealmError("PATH_ESCAPE"); } finally { try { closeSync(fd); } catch { /* a failed close must not discard the listing */ } }
  }

  // F-4: removes `.prune-*` traces stranded in the sessions directory
  // itself past retention: unlinkIfIdentity renames the live source to
  // `.prune-<uuid>` in that directory during quarantine, and a failed
  // move-back strands it there, where neither the quarantine-dir scan
  // nor listing ever looks. Pinned and identity-bound like the
  // quarantine scan, under the caller's remaining entry/deadline bound;
  // a fresh trace is retained. A lost pin race (absent, swapped or
  // unpinnable directory) skips the sweep instead of failing the prune.
  private pruneStrandedSessionsTraces(
    nowMs: number,
    maxAgeMs: number,
    budget: { readonly maxEntries?: number; readonly isPastDeadline?: () => boolean; readonly onTruncated?: () => void } | undefined,
    startedAt: number,
    examinedSoFar: number,
  ): { readonly removed: number; readonly examined: number; readonly truncated: boolean } {
    const sessionsDir = sessionsDirOf(this.stateDir);
    const stats = lstatIfPresent(sessionsDir);
    if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) {
      return { removed: 0, examined: examinedSoFar, truncated: false };
    }
    const maxEntries = budget?.maxEntries ?? 10_000;
    let fd: number | undefined;
    let pinned = false;
    try {
      fd = pinDirectory(sessionsDir, PROC_FD_DIR);
      const opened = fstatSync(fd);
      pinned = opened.dev === stats.dev && opened.ino === stats.ino;
      if (pinned) assertDirectoryPinned(fd, sessionsDir, PROC_FD_DIR);
    } catch {
      pinned = false;
    }
    if (!pinned || fd === undefined) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort close */ } }
      return { removed: 0, examined: examinedSoFar, truncated: false };
    }
    let removed = 0;
    let examined = examinedSoFar;
    let truncated = false;
    try {
      const viaDir = join(PROC_FD_DIR, String(fd));
      const dirHandle = opendirSync(viaDir, { bufferSize: 1 });
      try {
        for (;;) {
          const entry = dirHandle.readSync();
          if (entry === null) break;
          { let callerPast = false; if (budget?.isPastDeadline !== undefined) { try { callerPast = budget.isPastDeadline(); } catch { callerPast = true; } } const pastDeadline = callerPast || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000); if (pastDeadline) { truncated = true; break; } }
          if (examined >= maxEntries) { truncated = true; break; }
          examined += 1;
          if (!entry.isFile() || !entry.name.startsWith(".prune-")) continue;
          const via = join(viaDir, entry.name);
          const stale = lstatIfPresent(via);
          if (stale === null || !stale.isFile() || stale.isSymbolicLink()) continue;
          if (nowMs - stale.mtimeMs > maxAgeMs) {
            let pastNow = false;
            if (budget?.isPastDeadline !== undefined) { try { pastNow = budget.isPastDeadline(); } catch { pastNow = true; } }
            if (pastNow || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000)) { truncated = true; break; }
            if (unlinkIfIdentity(via, stale.dev, stale.ino, stale.mtimeMs, stale.ctimeMs)) removed += 1;
          }
        }
      } finally { try { dirHandle.closeSync(); } catch { /* keep the removed count */ } }
    } catch {
      truncated = true;
    } finally { try { closeSync(fd); } catch { /* keep the removed count */ } }
    return { removed, examined, truncated };
  }

  // Removes quarantined records older than the retention bound, so quarantine does not
  // accumulate without limit across boots (F8). Returns how many were removed.
  pruneQuarantine(
    nowMs: number = Date.now(),
    maxAgeMs: number = QUARANTINE_RETENTION_MS,
    budget?: { readonly maxEntries?: number; readonly isPastDeadline?: () => boolean; readonly onTruncated?: () => void },
  ): number {
    const dir = join(sessionsDirOf(this.stateDir), "quarantine");
    const stats = lstatIfPresent(dir);
    if (stats === null) {
      // F-4: no quarantine directory yet, but a `.prune-*` trace stranded
      // in the sessions directory by a failed quarantine still falls to
      // this retention prune; sweep for it before reporting nothing.
      const stranded = this.pruneStrandedSessionsTraces(nowMs, maxAgeMs, budget, performance.now(), 0);
      if (stranded.truncated) { try { budget?.onTruncated?.(); } catch { /* count still returned */ } }
      return stranded.removed;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw makeRealmError("PATH_ESCAPE");
    }
    // Bounded like the other sweeps (F-38): entries examined and wall time are both
    // capped, checked between batched reads, so a stale-trace flood cannot stall
    // startup past its budget after the single pre-check. Work past the bound is
    // left for the next start; the count returned is what this call removed.
    const maxEntries = budget?.maxEntries ?? 10_000;
    const startedAt = performance.now();
    const isPastDeadline = budget?.isPastDeadline ?? ((): boolean => performance.now() - startedAt >= 2_000);
    // Best-effort (F-49): a directory deleted or replaced between the lstat
    // above and the pin/binding checks is a lost race, not a maintenance
    // failure. Nothing has been unlinked yet, so returning 0 fails safe, as
    // listQuarantined does.
    let fd: number | undefined;
    try {
      fd = pinDirectory(dir, PROC_FD_DIR);
      // Bind the pinned fd to the inode lstat named above (F-40): a swapped-in
      // directory passes assertDirectoryPinned against the pathname (itself), so
      // compare against the initial inode before any unlink through the fd.
      const opened = fstatSync(fd);
      if (opened.dev !== stats.dev || opened.ino !== stats.ino) throw makeRealmError("PATH_ESCAPE");
      assertDirectoryPinned(fd, dir, PROC_FD_DIR);
    } catch (error: unknown) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort close */ } }
      if (errnoOf(error) === "ENOENT") return 0;
      // F-4: pinDirectory/assertDirectoryPinned wrap ENOENT as PATH_ESCAPE, so
      // errnoOf never sees it. A directory deleted between the lstat above and
      // the pin is the lost race this best-effort path tolerates: if the path
      // is now absent, return 0 instead of a spurious startup failure.
      if (error instanceof RealmError && error.code === "PATH_ESCAPE") {
        const nowNamed = lstatIfPresent(dir);
        if (nowNamed === null) return 0;
        if (!nowNamed.isSymbolicLink() && nowNamed.isDirectory() && nowNamed.dev === stats.dev && nowNamed.ino === stats.ino) return 0;
        throw makeRealmError("PATH_ESCAPE");
      }
      throw makeRealmError("PATH_ESCAPE");
    }
    let removed = 0;
    try {
      const viaDir = join(PROC_FD_DIR, String(fd));
      let examined = 0;
      const dirHandle = opendirSync(viaDir, { bufferSize: 1 });
      let deadlineTruncated = false;
      try {
        for (;;) {
          const entry = dirHandle.readSync();
          if (entry === null) break;
          // F-10: the internal 2s cap applies only when the caller supplied
          // no deadline; with a caller deadline it must not truncate inside
          // the caller's share. F-6: ANY truncation (caller deadline,
          // entry bound, internal cap) reports through onTruncated.
          // Checked after the EOF read above, like the entry bound below:
          // a deadline passing after the last entry was processed is a
          // completed scan, not a truncation.
          { let callerPast = false; if (budget?.isPastDeadline !== undefined) { try { callerPast = isPastDeadline(); } catch { callerPast = true; } } const pastDeadline = callerPast || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000); if (pastDeadline) { deadlineTruncated = true; break; } }
          // F-13/F-6: truncation only when a further entry exists beyond the bound;
          // exactly maxEntries entries ends on null above, not spurious.
          if (examined >= maxEntries) { deadlineTruncated = true; break; }
          examined += 1;
          // A stranded `.prune-*` file (a crash between unlinkIfIdentity's
          // rename and its unlink/rename-back) is examined like any other
          // entry: the stale check below removes it past retention instead
          // of leaking it invisibly forever, while a fresh one is retained.
          if (!entry.isFile() || !(entry.name.endsWith(RECORD_SUFFIX) || entry.name.startsWith(".prune-"))) continue;
          const via = join(viaDir, entry.name);
          const stale = lstatIfPresent(via);
          if (stale === null || !stale.isFile() || stale.isSymbolicLink()) continue;
          if (nowMs - stale.mtimeMs > maxAgeMs) {
            // Re-check the caller deadline before each entry's unlink work, not only per read batch.
            let pastNow = false;
            if (budget?.isPastDeadline !== undefined) { try { pastNow = isPastDeadline(); } catch { pastNow = true; } }
            if (pastNow || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000)) { deadlineTruncated = true; break; }
            if (unlinkIfIdentity(via, stale.dev, stale.ino, stale.mtimeMs, stale.ctimeMs)) removed += 1;
          }
        }
      } finally { try { dirHandle.closeSync(); } catch { /* keep the removed count */ } }
      // F-4: also sweep the sessions directory itself for a `.prune-*`
      // trace stranded there (unlinkIfIdentity's trash for the live source
      // during quarantine, which the quarantine-dir scan below never
      // looks at), under the same remaining bound, so the trace the
      // fallback paths leave "for the retention prune" is reached here.
      // F-8: run the sessions-dir stranded sweep even when the quarantine
      // scan truncated; it bounds itself per entry by the same deadline.
      {
        const stranded = this.pruneStrandedSessionsTraces(nowMs, maxAgeMs, budget, startedAt, examined);
        removed += stranded.removed;
        if (stranded.truncated) deadlineTruncated = true;
      }
      // F-8: a caller-deadline-truncated prune is distinguishable from a complete
      // one only through this callback; the removed count alone cannot say so.
        if (deadlineTruncated) { try { budget?.onTruncated?.(); } catch { /* count still returned */ } }
      return removed;
    } catch (error: unknown) {
      // F-6: a quarantine dir swapped mid-scan must surface PATH_ESCAPE, not
      // a partial count read as a successful truncated prune.
      if (error instanceof RealmError && error.code === "PATH_ESCAPE") throw error;
      const nowNamed = lstatIfPresent(dir);
      if (nowNamed === null || nowNamed.isSymbolicLink() || !nowNamed.isDirectory() || nowNamed.dev !== stats.dev || nowNamed.ino !== stats.ino) throw makeRealmError("PATH_ESCAPE");
      // A mid-scan failure must not lose the count of removals already made
      // (they stay made): return what this call removed and report the
      // incomplete scan through onTruncated, so startup counts both the
      // partial prune and its failure instead of understating it as a
      // complete prune of 0. The next prune counts the rest.
      try { budget?.onTruncated?.(); } catch { /* count still returned */ }
      return removed;
    } finally { try { closeSync(fd); } catch { /* a failed close must not discard the count */ } }
  }

  // Removing a record that does not exist is a no-op.
  delete(sessionId: string): void {
    const fileName = recordFileName(sessionId);
    const dir = sessionsDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return;
    }
    const realPath = bindRoot(dir).realPath;
    rmSync(join(realPath, fileName), { force: true });
    try {
      syncDirectory(realPath);
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        throw error;
      }
      throw new WriteNotAtomicError(true);
    }
  }
}

// F-54/F-9/F-3: unlinks only the inode examined. Node exposes no unlinkat, so
// the checked entry is first renamed (through the pinned directory) to a
// fresh random name only this call knows, its identity re-proved at that
// name through a new O_NOFOLLOW descriptor, and only then unlinked. A writer
// who swaps a replacement over `via` between the first check and the rename
// merely moves the replacement to the random name, where the re-proof fails
// and nothing is unlinked; the examined inode keeps its place under `via`.
function unlinkIfIdentity(via: string, dev: number, ino: number, mtimeMs?: number, ctimeMs?: number, allowStrandedDrop = true): boolean {
  let fd: number;
  try {
    fd = openSync(via, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  let movedAway = false;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== dev || opened.ino !== ino || (mtimeMs !== undefined && opened.mtimeMs !== mtimeMs) || (ctimeMs !== undefined && opened.ctimeMs !== ctimeMs)) {
      return false;
    }
    const named = lstatIfPresent(via);
    if (named === null || named.dev !== dev || named.ino !== ino || named.mtimeMs !== opened.mtimeMs || named.ctimeMs !== opened.ctimeMs) return false;
    const trash = join(dirname(via), `.prune-${randomUUID()}`);
    // On any post-rename failure, put the file back at its original name
    // (when that name is still free) rather than stranding it under the
    // random `.prune-*` name, which listing never sees and the retention
    // prune reaches only past retention (in either directory).
    const moveBack = (): boolean => {
      if (!movedAway) return true;
      try {
        // Exclusive link, never rename: POSIX rename would overwrite a
        // replacement record created at via since the check, destroying it
        // and resurrecting the examined inode. linkSync fails EEXIST instead.
        linkSync(trash, via);
        movedAway = false;
        try { unlinkSync(trash); } catch {
          // F-6: the restored inode's duplicate at trash must not strand
          // either (in the sessions directory no listing/prune sees a
          // .prune-* name): drop it by identity, once.
          if (allowStrandedDrop) { try { unlinkIfIdentity(trash, dev, ino, mtimeMs, undefined, false); } catch { /* left for retention prune */ } }
        }
        return true;
      } catch {
        // F-3: link-back failed (a replacement occupies via). Preserve the
        // examined inode at the random trash name for the operator /
        // retention prune instead of destroying the only trace of the
        // record this call examined; the replacement at via is never
        // adopted silently as proven -- callers see false and fail.
        return false;
      }
    };
    renameSync(via, trash);
    movedAway = true;
    let movedFd: number;
    try {
      movedFd = openSync(trash, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      moveBack();
      return false;
    }
    try {
      const moved = fstatSync(movedFd);
      // No ctime comparison after the rename: renaming a file updates its
      // ctime, so the moved descriptor's ctime never equals the pre-rename
      // one. Device, inode and mtime are rename-invariant and carry the
      // identity proof here.
      if (!moved.isFile() || moved.dev !== dev || moved.ino !== ino || (mtimeMs !== undefined && moved.mtimeMs !== mtimeMs)) {
        moveBack();
        return false;
      }
    } catch {
      moveBack();
      return false;
    } finally {
      try { closeSync(movedFd); } catch { /* best-effort close */ }
    }
    try {
      unlinkSync(trash);
    } catch {
      moveBack();
      return false;
    }
    movedAway = false;
    return true;
  } catch {
    // Boolean contract: callers treat failure as "not unlinked" and decide
    // themselves; a stranded .prune-* trace is left for the retention prune.
    return false;
  } finally {
    try { closeSync(fd); } catch { /* best-effort close */ }
  }
}

// Fixed field order, with containerId written as null until the container exists.
// graphId is written only when bound, after sessionId; tenancy only when bound, after
// graphId; an unbound record omits both.
function orderedFields(record: SessionRecord): Record<string, string | number | null | Tenancy> {
  const fields: Record<string, string | number | null | Tenancy> = {
    realmId: record.realmId,
    sessionId: record.sessionId,
  };
  if (record.graphId !== undefined) {
    fields["graphId"] = record.graphId;
  }
  if (record.tenancy !== undefined) {
    fields["tenancy"] = record.tenancy;
  }
  fields["workspaceRoot"] = record.workspaceRoot;
  fields["state"] = record.state;
  fields["controlSocketPath"] = record.controlSocketPath;
  fields["containerId"] = record.containerId ?? null;
  if (record.generation !== undefined) {
    fields["generation"] = record.generation;
  }
  return fields;
}

function parseRecord(text: string): SessionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const checked = validate("sessionRecord", parsed);
  if (!checked.ok) {
    throw checked.error;
  }
  return checked.value;
}
