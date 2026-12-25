// The multi-stack doctor item (SPE-47115). A Realm "stack" is the running gateway, compute
// driver and daemon of one account: the deliberate root/realmdev/realmlive stacks on a host are
// distinct owners and keep running, but two stacks under one account fight (one gateway
// reconciling another's rows away, as in the gateway-store item), so same-account duplication
// fails while distinct-owner coexistence only warns. This item looks for running stacks through
// /proc: it names gateway, driver and daemon processes by their command lines and groups them by
// the store/socket identities their open file descriptors point at. Unlike gateway-store it
// counts foreign accounts too, because the coexistence verdict needs them; a foreign process
// whose descriptors cannot be read falls back to a per-process key, so distinct stacks are never
// merged into a false pass. A descriptor that is a unix socket reads back as `socket:[<inode>]`,
// never as its path, so socket identities are resolved through /proc/net/unix (inode -> bound
// path): without that step a single healthy stack counted as three stacks on the Texas host
// (2026-12-24 doctor: gateway grouped by its store file, driver and daemon each falling back
// to a per-process key, because neither's socket descriptors name a path). A detail names counts only, never a path, username or file content,
// and the check never throws: every failure is a `fail` result carrying a catalogue code. It
// signals no process, dials no socket and retires nothing. A process that exits, or cannot be
// read, while it is being scanned is skipped; only a process directory that cannot be listed at
// all fails the item. Stale state from a dead stack is not a running stack and is not counted.

import { lstat, readdir, readFile, readlink, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { lstatIfPresent } from "../fs/canonicalize.js";
import { DEFAULT_READ_TIMEOUT_MS } from "../host/receipt.js";

export interface MultiStackObservation {
  // The account that owns this stack. Internal only: a detail never names it.
  readonly ownerUid: number;
  // Canonical store/socket identities grouping the stack's processes. Internal only.
  readonly keys: readonly string[];
}

export type MultiStackReading = { readonly stacks: readonly MultiStackObservation[] };
export type MultiStackProbe = () => Promise<MultiStackReading>;

export interface MultiStackCheckResult {
  readonly id: "multi-stack";
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly fix: string | null;
}

export interface MultiStackCheckOptions {
  // DoctorOptions passthrough. Absent, the default read-only /proc probe runs.
  readonly probe?: MultiStackProbe;
  // The bound on the whole probe, in milliseconds (default 5000, the omp-plugin bound).
  readonly probeTimeoutMs?: number;
  // The process directory to scan (default "/proc").
  readonly procDir?: string;
  // The bound on each directory listing, command-line read and link read, in milliseconds (default 10000).
  readonly readTimeoutMs?: number;
  // Test seam: lists a directory (default fs/promises readdir).
  readonly readDir?: (path: string) => Promise<readonly string[]>;
  // Test seam: reads a file as text, for a process command line (default fs/promises readFile as utf8).
  readonly readFile?: (path: string) => Promise<string>;
  // Test seam: reads a symbolic link target (default fs/promises readlink).
  readonly readLink?: (path: string) => Promise<string>;
  // Test seam: stats a pid directory for its owner (default lstatIfPresent).
  readonly statOwner?: (path: string) => { readonly uid: number } | null;
  // The checking account, used only as the owner when a pid directory owner cannot be statted
  // (default: the current process uid, if any). Foreign owners are still counted.
  readonly uid?: number;
}

const GATEWAY_ARGV0 = "openshell-gateway";
const DRIVER_TOKEN_SUFFIX = "/runtime/driver/main.js";
const DAEMON_TOKEN_SUFFIX = "/daemon/main.js";
const STORE_NAME = "openshell.db";
const STORE_NAMES: ReadonlySet<string> = new Set([STORE_NAME, `${STORE_NAME}-wal`, `${STORE_NAME}-shm`]);
const DRIVER_SOCKET_NAME = "driver.sock";
const CONTROL_SOCKET_NAME = "control.sock";
const PID_NAME = /^\d+$/;
const DELETED_SUFFIX = " (deleted)";
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

const FIX_MULTI_OWNER =
  "Confirm each Realm stack is intended by its account owner. Doctor only reports stacks: it signals no process and retires nothing; retirement is the owner's call. Rerun doctor after any change.";
const FIX_SAME_ACCOUNT =
  "Run only one Realm stack per account: stop the extra stack yourself — its gateway, compute driver and daemon share one account — then rerun doctor. Doctor signals no process and stops nothing.";
const FIX_INSPECT_PROC =
  "Inspect the process filesystem without following symlinks and rerun doctor where it is readable. Doctor signals no process.";

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

function readDirOf(options: MultiStackCheckOptions): (path: string) => Promise<readonly string[]> {
  return options.readDir ?? ((path: string): Promise<readonly string[]> => readdir(path));
}

function readLinkOf(options: MultiStackCheckOptions): (path: string) => Promise<string> {
  return options.readLink ?? ((path: string): Promise<string> => readlink(path));
}

function readFileOf(options: MultiStackCheckOptions): (path: string) => Promise<string> {
  return options.readFile ?? ((path: string): Promise<string> => readFile(path, "utf8"));
}

// The pid directory names under procDir. A symlinked, absent or non-directory procDir is PATH_ESCAPE;
// a listing that fails or does not finish in time is a catalogue error.
async function listPidNames(options: MultiStackCheckOptions, procDir: string, readTimeoutMs: number): Promise<readonly string[]> {
  const stats = lstatIfPresent(procDir);
  if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) {
    throw makeRealmError("PATH_ESCAPE");
  }
  let names: readonly string[];
  try {
    names = await withTimeout(readDirOf(options)(procDir), readTimeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      throw error;
    }
    throw makeRealmError("PATH_ESCAPE");
  }
  return names.filter((name) => PID_NAME.test(name));
}

// The canonical key a descriptor target names, or null when it names no stack identity. The -wal and
// -shm sidecars belong to the same store as the bare database file beside them; driver.sock and
// control.sock are keys in their own right.
// Only realm socket names/prefixes name a stack identity: an unrelated filesystem
// socket (podman.sock, another service's socket) in the same directory as a store
// must not bridge two stacks into one.
function isRealmSocketName(name: string): boolean {
  // F-15/F-35: the stem is exactly driver/control/realm or that word followed by
  // a -, _ or . boundary (driver-renamed.sock). A bare prefix would qualify
  // unrelated sockets such as driver2.sock, realms.sock or controlled.sock --
  // and myrealm.sock -- and bridge two stacks into one.
  if (name === DRIVER_SOCKET_NAME || name === CONTROL_SOCKET_NAME || name === "realm.sock") return true;
  if (!name.endsWith(".sock")) return false;
  const stem = name.slice(0, -".sock".length);
  // F-43: the generic realm- prefix qualified unrelated sockets such as
  // realm-backup.sock left by another tool, bridging that process into this
  // stack by directory and potentially hiding a second stack. Only the exact
  // realm.sock qualifies generically; driver-/control- keep the renamed-socket
  // boundary (driver-renamed.sock), which the directory bridge is for.
  return ["driver", "control"].some(
    (prefix) => stem === prefix || stem.startsWith(`${prefix}-`) || stem.startsWith(`${prefix}_`) || stem.startsWith(`${prefix}.`),
  );
}

function keyOf(target: string, deletedIdentity?: string, resolvedPath?: string): string | null {
  // F-60/F-16/F-64: a deleted target names a since-unlinked inode, and a live
  // file may have been recreated at the same path (un-determinable from the
  // string alone). Keying a deleted store by its path would merge its holder
  // with a live holder of a recreated store -- a false merge hiding a second
  // stack -- so a deleted target of any kind keys nothing and its holder
  // falls back to a per-process key.
  if (target.endsWith(DELETED_SUFFIX)) {
    // Inode-scoped deleted identity: holders of the same unlinked inode share a key, a
    // holder of a recreated live store (store:<path>) never merges with it, and distinct
    // deleted inodes stay distinct. deletedIdentity (dev:ino of the descriptor, from the
    // caller) is absent when it cannot be read, so the stripped path is the fallback scope.
    let stripped = target.slice(0, -DELETED_SUFFIX.length);
    // Kernel shape for a deleted unix socket: `socket:[<inode>] (deleted)`.
    // No path survives in the descriptor. The inode NUMBER in the string is
    // not identity: the kernel recycles socket inodes, so two unrelated
    // deleted sockets can carry the same number. Only the caller's statted
    // descriptor identity (dev:ino) proves two holders share one socket;
    // without it the target keys nothing and each holder falls back to its
    // per-process key (F-10).
    if (/^socket:\[\d+\]$/.test(stripped)) {
      // F-3: never embed the recyclable bracket inode: with the statted
      // descriptor identity, that identity alone scopes the key, stable
      // across scans. Without it, a real bound path resolved through
      // /proc/net/unix still scopes the key below (driver/control/socket-
      // deleted branches, then the caller's per-process unscoped suffix),
      // so holders of one deleted socket can bridge by directory instead
      // of falling back per-process; only with neither keys nothing.
      if (deletedIdentity !== undefined) return `socket-deleted:${deletedIdentity}`;
      if (resolvedPath === undefined) return null;
      stripped = resolvedPath;
    }
    const deletedName = basename(stripped);
    if (STORE_NAMES.has(deletedName)) {
      const storePath = join(dirname(stripped), STORE_NAME);
      return deletedIdentity === undefined ? `store-deleted:${storePath}` : `store-deleted:${storePath}:${deletedIdentity}`;
    }
    // Keep the stripped socket path in the key (as the store branch does), with
    // the inode identity as a suffix: socketDirsOf needs the path to bridge a
    // deleted-socket holder to the live store holder beside it, while the
    // suffix keeps distinct deleted inodes distinct and off a recreated live socket.
    if (deletedName === DRIVER_SOCKET_NAME) return deletedIdentity === undefined ? `driver-deleted:${stripped}` : `driver-deleted:${stripped}:${deletedIdentity}`;
    if (deletedName === CONTROL_SOCKET_NAME) return deletedIdentity === undefined ? `control-deleted:${stripped}` : `control-deleted:${stripped}:${deletedIdentity}`;
    if (isRealmSocketName(deletedName)) return deletedIdentity === undefined ? `socket-deleted:${stripped}` : `socket-deleted:${stripped}:${deletedIdentity}`;
    return null;
  }
  const path = target;
  const name = basename(path);
  if (STORE_NAMES.has(name)) {
    return `store:${join(dirname(path), STORE_NAME)}`;
  }
  if (name === DRIVER_SOCKET_NAME) {
    return `driver:${path}`;
  }
  if (name === CONTROL_SOCKET_NAME) {
    return `control:${path}`;
  }
  if (isRealmSocketName(name)) {
    return `socket:${path}`;
  }
  return null;
}

// Whether a NUL-separated command line is a stack process: a gateway by the basename of argv0, a
// driver or a daemon by a token naming its entry point. All other processes are ignored.
function isStackProcess(tokens: readonly string[]): boolean {
  const [argv0] = tokens;
  if (argv0 !== undefined && argv0 !== "" && basename(argv0) === GATEWAY_ARGV0) {
    return true;
  }
  return tokens.some((token) => token.endsWith(DRIVER_TOKEN_SUFFIX) || token.endsWith(DAEMON_TOKEN_SUFFIX));
}

// The owner uid of one pid directory, or null when the pid is skipped: an owner stat that throws
// skips the process, and a missing owner falls back to the checking account, if one is known.
function ownerUidOf(options: MultiStackCheckOptions, procDir: string, pid: string): number | null {
  let stats: { readonly uid: number } | null;
  try {
    stats = (options.statOwner ?? lstatIfPresent)(join(procDir, pid));
  } catch {
    return null;
  }
  if (stats !== null) {
    return stats.uid;
  }
  return options.uid ?? process.getuid?.() ?? null;
}

// The distinct stack keys one process holds open. A descriptor directory or link that cannot be
// read contributes nothing; the caller then falls back to a per-process key.
const SOCKET_TARGET = /^socket:\[(\d+)\]( \(deleted\))?$/;

// The bound paths of the realm socket names, by socket inode, from /proc/net/unix: one line per
// socket, whitespace-separated fields, the inode in field 7 and the bound path (when the socket
// is bound to a filesystem path) in field 8. Abstract sockets (path starting with @) and unnamed
// sockets name no stack identity and are skipped. An unreadable table gives an empty map: the
// probe then groups by descriptor paths alone, exactly as it did before this resolution existed.
async function unixSocketPaths(options: MultiStackCheckOptions, procDir: string, pid: string, readTimeoutMs: number, namespaceKey?: string, hostNamespaceKey?: string): Promise<ReadonlyMap<string, string>> {
  let text: string;
  try {
    text = await withTimeout(readFileOf(options)(join(procDir, pid, "net", "unix")), readTimeoutMs, "TOOL_TIMEOUT");
  } catch {
    // F-4: fail closed for non-host namespaces: the root table is the
    // reader's (host) namespace, so resolving a foreign net:[...] (or, when
    // the host key is known, unscoped:<pid>) inode through it can assign a
    // wrong bound path. Only the proven host namespace may fall back; when
    // no host key is readable, only the legacy unscoped fixture shape may.
    const allowRootFallback = hostNamespaceKey !== undefined ? namespaceKey === hostNamespaceKey : namespaceKey === undefined || namespaceKey.startsWith("unscoped:");
    if (!allowRootFallback) return new Map();
    // Fall back to the table at the proc root: this check enumerates the
    // host's own processes through the host's /proc, where a pid's net/unix
    // and the root net/unix are the same per-namespace table. The doctor
    // tests pin this (a fixture provides the table only at the root).
    try {
      text = await withTimeout(readFileOf(options)(join(procDir, "net", "unix")), readTimeoutMs, "TOOL_TIMEOUT");
    } catch {
      return new Map();
    }
  }
  const paths = new Map<string, string>();
  // F-44/F-70: join continuation lines first (a bound path containing a newline spans
  // lines here; a line that does not start a record extends the previous path),
  // then take the path as the remainder after exactly one separator following
  // the inode, so a leading space in the path is preserved instead of failing
  // the \S start. A record start is the full /proc/net/unix shape -- a hex
  // address ending in ':' followed by the five hex fields and the decimal
  // inode (fields 2-7) -- never merely a token ending in ': ', which a
  // continuation line of a path containing ': ' can begin with. A loose
  // token-colon test would split such a path at the continuation and resolve
  // the inode to the truncated first fragment, which can keyOf to a real
  // socket path in another tree and bridge two stacks.
  // F-4: only the kernel-canonical shape starts a record (16-hex-digit address, then the
  // fixed-width hex fields): a continuation fragment of a path containing a newline that
  // merely resembles a record (short address, variable-width fields) is joined to the
  // previous path instead of splitting it into a truncated fake record.
  // F-2: the address width is not guaranteed (32-bit kernels and %pK printing
  // pad differently), so accept 1-16 hex digits; requiring exactly 16 made
  // every real record a continuation of the header and collapsed resolution.
  // F-8: kernel addresses are pointer-width (8 hex digits on 32-bit, 16 on
  // 64-bit; %pK zero-pads to the same width) at column 0 -- a short-address
  // fragment such as "abc: 1 2 3 4 5 6 7 /path" in a newline-containing
  // bound path is a continuation, never a fake record start.
  const unixLines = text.split("\n");
  // Width consistency, generalized: the first record-like line (after the
  // header, so a real record, never a continuation) fixes this table's field
  // widths -- address and every hex field -- and only records at exactly
  // those widths start records. The widths are read from the table itself
  // rather than assumed (16/8 address, 8/8/8/4/2 fields): a kernel/config
  // printing a field at a different width made every real record a
  // continuation under fixed widths, collapsing socket resolution.
  const LOOSE_START = /^([0-9a-fA-F]+): ([0-9a-fA-F]+) ([0-9a-fA-F]+) ([0-9a-fA-F]+) ([0-9a-fA-F]+) ([0-9a-fA-F]+) +\d+(?:\s|$)/;
  // F-5: never fix widths from an arbitrary first loose match, which may be a
  // continuation fragment of a newline-containing bound path. Prefer the
  // line right after the header (the first real record); otherwise take the
  // most common width tuple among loose matches (earliest wins ties).
  // F-2: the header is the canonical column line, matched once here; a bound
  // path containing a newline can carry a " Num junk" fragment that is not it.
  const headerIdx = unixLines.findIndex((l) => /^\s*Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path(?:\s|$)/.test(l));
  const afterHeader = headerIdx >= 0 && headerIdx + 1 < unixLines.length ? LOOSE_START.exec(unixLines[headerIdx + 1] ?? "") : null;
  // F-11: never let a flood of fake continuation fragments out-vote the
  // table's own frame: widths come from the line after the header, else
  // the first loose match after the header (the first real record), else
  // majority among after-header matches only -- pre-header garbage and
  // later continuations cannot fix the widths.
  const looseMatches = unixLines.map((l, idx) => ({ idx, match: LOOSE_START.exec(l) })).filter((e) => e.match !== null);
  const afterHeaderMatches = headerIdx >= 0 ? looseMatches.filter((e) => e.idx > headerIdx) : looseMatches;
  const widthCounts = new Map<string, number>();
  for (const e of afterHeaderMatches) { const k = e.match?.slice(1).map((s) => s.length).join(",") ?? ""; widthCounts.set(k, (widthCounts.get(k) ?? 0) + 1); }
  const bestWidths = [...widthCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const majorityMatch = bestWidths === undefined ? undefined : afterHeaderMatches.find((e) => e.match?.slice(1).map((s) => s.length).join(",") === bestWidths)?.match;
  const firstMatch = headerIdx >= 0 ? (afterHeader ?? afterHeaderMatches[0]?.match ?? majorityMatch) : (majorityMatch ?? looseMatches[0]?.match);
  // F-7: accept every width tuple the table itself repeats (plus the
  // after-header tuple), not one chosen width: a first/majority tuple from
  // an abstract/odd record must not make later records continuations.
  // Single-occurrence tuples from attacker continuations are not admitted.
  const tupleOf = (m: RegExpExecArray | null | undefined): string => (m == null ? "" : m.slice(1).map((s) => s.length).join(","));
  const admittedTuples = new Set<string>();
  // F-7: admit the after-header tuple and every tuple the table repeats
  // (>=2 among after-header matches), never a lone first-match fragment:
  // a 1-occurrence continuation tuple must not collapse real records.
  // F-12: admit only the single after-header tuple exclusively (majority
  // below only when there is no header record): admitting every repeated
  // tuple lets a crafted bound path with two fake newline fragments forge
  // a second admitted shape alongside the real one.
  if (afterHeader != null) admittedTuples.add(tupleOf(afterHeader));
  // F-5: never learn widths from a majority/first loose match: when there
  // is no header record those are chosen from attacker-controlled
  // newline fragments of bound paths (repeated >=2 times, or before the
  // first real record) and collapse/forges inode resolution. Without a
  // proven after-header record, admit only the kernel-canonical widths
  // (pointer-width address 16 or 8, fields 8,8,8,4,2).
  if (admittedTuples.size === 0) { admittedTuples.add("16,8,8,8,4,2"); admittedTuples.add("8,8,8,4,2"); }
  void majorityMatch; void firstMatch;
  const hexAt = (w: number | undefined): string => `[0-9a-fA-F]{${String(w ?? 8)}}`;
  const shapes = [...admittedTuples].map((tuple) => { const widths = tuple.split(",").map(Number); return `${hexAt(widths[0])}: ${widths.slice(1).map(hexAt).join(" ")}`; });
  const RECORD_STARTS = shapes.map((shape) => new RegExp(`^${shape} +\\d+(?:\\s|$)`));
  const RECORD_PARSES = shapes.map((shape) => new RegExp(`^${shape} +(\\d+) ([\\s\\S]*)$`));
  // F-2: no loose fallback. A continuation line of a multi-line bound path can
  // itself look like a 7-field record whose remainder is a realm socket path;
  // treating it as a record start splits the previous path and resolves its
  // inode to a truncated fragment that can bridge two stacks. Only the strict
  // kernel shape (RECORD_START) starts a record.
  const records: string[] = [];
  const lines = unixLines;
  for (const [index, line] of lines.entries()) {
    // F-2: only the single header line (headerIdx) starts a non-record here;
    // any later " Num ..." line continues the previous record's bound path.
    if (RECORD_STARTS.some((r) => r.test(line)) || index === headerIdx) {
      records.push(line);
    } else if (records.length === 0) {
      // F-2: leading garbage before the first header/record is not a record;
      // seeding a fake record with it let its field 7 be taken as an inode.
      continue;
    } else if (line !== "" || index < lines.length - 1) {
      // F-3: an empty continuation line is still part of the path (a path with
      // consecutive newlines, or one ending in a newline before the next
      // record); dropping it truncated the path at the first newline. Only
      // the final empty fragment after a trailing newline is not a line.
      const last = records[records.length - 1];
      if (last !== undefined) records[records.length - 1] = `${last}\n${line}`;
    }
  }
  const ambiguousInodes = new Set<string>();
  for (const line of records) {
    // Greedy remainder after exactly one separator: trailing spaces in the
    // path are preserved, and a path joined from continuation lines is used
    // whole (exact inode match), not truncated to its first fragment.
    // F-8: parse with the same strict kernel shape that starts a record
    // (8/16-hex address, hex fields, decimal inode, one separator), never a
    // loose \S+ token scan that a newline fragment of a bound path can satisfy.
    const match = RECORD_PARSES.map((r) => r.exec(line)).find((m) => m !== null) ?? null;
    const inode = match?.[1];
    const path = match?.[2];
    // F-3: a newline-joined path resolves by its exact inode to the whole
    // joined path; skipping it split one stack into per-process fallbacks.
    // Truncated-fragment bridging is prevented by the strict RECORD_START
    // joining above, not by dropping newline paths.
    if (inode === undefined || path === undefined || path === "" || path.startsWith("@")) {
      continue;
    }
    if (ambiguousInodes.has(inode)) continue;
    if (paths.has(inode)) {
      paths.delete(inode);
      ambiguousInodes.add(inode);
      continue;
    }
    // F-2: a deleted bound socket's table entry carries its path (cleaned
    // of the deleted suffix here; keysOf re-appends it), so the holder can
    // bridge by directory instead of falling back bare.
    paths.set(inode, path.endsWith(DELETED_SUFFIX) ? path.slice(0, -DELETED_SUFFIX.length) : path);
  }
  return paths;
}

async function keysOf(
  options: MultiStackCheckOptions,
  procDir: string,
  pid: string,
  readTimeoutMs: number,
  unixPaths: ReadonlyMap<string, string>,
): Promise<readonly string[]> {
  const fdDir = join(procDir, pid, "fd");
  let fds: readonly string[];
  try {
    fds = await withTimeout(readDirOf(options)(fdDir), readTimeoutMs, "TOOL_TIMEOUT");
  } catch {
    return [];
  }
  const keys = new Set<string>();
  for (const fd of fds) {
    let target: string;
    try {
      target = await withTimeout(readLinkOf(options)(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT");
    } catch {
      continue;
    }
    const socket = SOCKET_TARGET.exec(target);
    const socketDeleted = socket?.[2] !== undefined;
    const resolved = socket?.[1] === undefined ? undefined : unixPaths.get(socket[1]);
    // A deleted socket resolved through net/unix keeps its deleted scope, so
    // keyOf reaches the driver/control/socket-deleted branches for the real
    // kernel shape; unresolved, keyOf keys the bare socket inode.
    let resolvedTarget = resolved === undefined ? target : socketDeleted ? `${resolved}${DELETED_SUFFIX}` : resolved;
    let deletedIdentity: string | undefined;
    // Deleted target (including a bare socket:[inode]): identity comes from statting the
    // descriptor. The parsed socket inode must not stand in for it: distinct deleted
    // sockets can reuse one inode number during the scan, and an unstatable descriptor
    // must fall back to the per-process unscoped key below instead of merging holders.
    if (resolvedTarget.endsWith(DELETED_SUFFIX)) {
      try {
        const descriptorStat = await withTimeout(stat(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT");
        // F-3: the statted descriptor identity stands alone; the bracket
        // socket inode is a different namespace (and recyclable), so a
        // stat ino unequal to it is still this holder's identity, shared
        // by every holder of the same deleted socket.
        // F-8: dev:ino alone groups holders; ctime/birthtime vary between
        // stat calls on some filesystems and would split one inode.
        deletedIdentity = `${String(descriptorStat.dev)}:${String(descriptorStat.ino)}`;
        // Descriptor reuse/race guard: the fd must still name the target
        // read above and the statted kind must match it, and a path target
        // whose live/recreated file now carries the statted identity is
        // not the deleted inode. Any mismatch drops the identity so the
        // holder falls back to its per-process unscoped key.
        const reread = await withTimeout(readLinkOf(options)(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT").catch(() => null);
        const isSocketTarget = socket !== null;
        if (reread !== target || (isSocketTarget ? !descriptorStat.isSocket() : !descriptorStat.isFile())) {
          deletedIdentity = undefined;
        } else if (!isSocketTarget) {
          const strippedPath = resolvedTarget.slice(0, -DELETED_SUFFIX.length);
          const live = await withTimeout(lstat(strippedPath), readTimeoutMs, "TOOL_TIMEOUT").catch((error: unknown) => {
            if (error instanceof RealmError) throw error;
            return null;
          });
          if (live !== null && live.dev === descriptorStat.dev && live.ino === descriptorStat.ino) deletedIdentity = undefined;
        }
      } catch {
        deletedIdentity = undefined;
      }
    }
    // F-5: a live resolved socket is trusted only when the bound file at the
    // resolved path is the descriptor's socket (inode match, socket kind,
    // link unchanged; no dev match -- an fd stat reports sockfs dev 0 while
    // lstat of the bound path reports the filesystem device). A
    // newline-forged /proc/net/unix fragment resolving to a victim
    // driver.sock fails this and falls back to the bare socket target
    // (keys nothing), so two stacks cannot be directory-bridged.
    if (resolved !== undefined && !socketDeleted) {
      try {
        const descriptorStat = await withTimeout(stat(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT");
        const reread = await withTimeout(readLinkOf(options)(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT").catch(() => null);
        const bound = await withTimeout(lstat(resolved), readTimeoutMs, "TOOL_TIMEOUT").catch(() => null);
        if (reread !== target || !descriptorStat.isSocket() || bound === null || !bound.isSocket() || bound.ino !== descriptorStat.ino) {
          resolvedTarget = target;
        }
      } catch {
        // F-10: any validation failure (stat/readlink timeout or error)
        // fails closed to the bare socket target regardless of procDir
        // spelling: a bind-mounted/containerized /proc view at another
        // path must not bridge two stacks on unverified inode resolution.
        resolvedTarget = target;
      }
    }
    let key = keyOf(resolvedTarget, deletedIdentity, resolved);
    // No inode identity: scope the deleted key per-process so two distinct
    // deleted inodes at the same path never merge (directory bridging still
    // works via dirname of the stripped path).
    if (key !== null && resolvedTarget.endsWith(DELETED_SUFFIX) && deletedIdentity === undefined) {
      key = `${key}:unscoped:${pid}`;
    }
    if (key !== null) {
      keys.add(key);
    }
  }
  return [...keys];
}

// Groups processes sharing any key into one stack (union by key). Two processes also group when
// their keys name files in the same directory: one stack's gateway holds only its store, its
// driver only the driver socket beside that store, and its daemon the driver and control
// sockets, so no single key is held by all three — the directory the store and the sockets
// share is the identity that joins them (the gateway/ directory of a state root, joined to the
// daemon through the driver's socket directory). A second stack's store and sockets live in
// its own directories, so it never merges. A group formed across accounts
// keeps the first process's owner; grouping alone then decides the count, as the sharing damage
// itself is the gateway-store item's verdict.
function groupStacks(processes: readonly MultiStackObservation[]): readonly MultiStackObservation[] {
  const parent = processes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) {
      const next = parent[root];
      if (next === undefined) {
        break;
      }
      root = next;
    }
    // F-10: path compression, so every later find in the same double loop sees
    // the same root for a process instead of a stale intermediate parent.
    let cur = index;
    while (parent[cur] !== root) {
      const next = parent[cur];
      if (next === undefined) break;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (x: number, y: number): void => {
    const a = find(x);
    const b = find(y);
    if (a !== b) {
      parent[Math.max(a, b)] = Math.min(a, b);
    }
  };
  const byKey = new Map<string, number>();
  processes.forEach((process, index) => {
    for (const key of process.keys) {
      const seen = byKey.get(key);
      if (seen === undefined) {
        byKey.set(key, index);
      } else {
        union(seen, index);
      }
    }
  });
  // Directory bridge, cross-kind only: a store beside a socket in the same directory joins
  // its gateway to that socket's holder. Two sockets merely sharing a directory (two stacks
  // reusing one run directory under different socket names) never merge on directory alone.
  const storeDirs = processes.map((process) => storeDirsOf(process.keys));
  // Renamed sockets never bridge by directory, even when >=2 processes hold
  // the same one: holder count does not authenticate a shared stack, and a
  // foreign shared socket beside a store would hide a second stack. Exact
  // socket: keys still group holders of that same socket.
  const socketDirs = processes.map((process) => socketDirsOf(process.keys));
  // Completeness counts every socket key a process holds, including a renamed
  // `socket:` key that socketDirsOf excludes from the directory bridge: a group
  // holding a store plus its exact-grouped renamed socket is already complete.
  const hasSocketKey = processes.map((process) =>
    process.keys.some((key) => {
      const kind = key.slice(0, key.indexOf(":"));
      return kind === "driver" || kind === "control" || kind === "socket" || kind === "driver-deleted" || kind === "control-deleted" || kind === "socket-deleted";
    }),
  );
  const hasControlKey = processes.map((process) =>
    process.keys.some((key) => {
      const kind = key.slice(0, key.indexOf(":"));
      return kind === "control" || kind === "control-deleted";
    }),
  );
  const hasDriverKey = processes.map((process) =>
    process.keys.some((key) => {
      const kind = key.slice(0, key.indexOf(":"));
      return kind === "driver" || kind === "driver-deleted";
    }),
  );
  // F-2: snapshot the exact-key groups (before any directory bridge) so a
  // control holder that joined its group via exact keys can be told apart
  // from one that joined only by directory.
  const exactGroupSize = new Map<number, number>();
  processes.forEach((_p, i) => {
    const root = find(i);
    exactGroupSize.set(root, (exactGroupSize.get(root) ?? 0) + 1);
  });
  const viaExactControlHolder = processes.map(
    (_p, i) => hasControlKey[i] === true && (exactGroupSize.get(find(i)) ?? 0) > 1,
  );
  const groupHas = (root: number, flags: readonly boolean[]): boolean =>
    processes.some((_p, i) => find(i) === root && flags[i] === true);
  // F-8/F-10: bridge only incomplete groups (store-only with socket-only, by exact-key group);
  // two already-complete stacks reusing one directory never merge on directory alone. Group
  // flags are kept per union-find root and merged on each bridge, so a pair reads the current
  // flags in O(1) instead of rescanning every process (a snapshot taken before the loop goes
  // stale after the first merge, letting a third socket-only process bridge transitively).
  // Only pairs sharing a directory cross-kind can bridge, so candidate pairs are indexed by
  // directory (in the original pair order) and processes holding no store/socket directory
  // are never visited: the phase is no longer an all-pairs scan of the host's processes.
  // Flags are always recomputed from the current union-find roots: exact-key
  // unions and path compression change roots without any bridge update, so a
  // cached per-root snapshot goes stale and can bridge a second complete stack.
  const rawFlagsOf = (root: number): { readonly hasStore: boolean; readonly hasSocket: boolean } => {
    let hasStore = false;
    let hasSocket = false;
    processes.forEach((_p, i) => {
      if (find(i) === root) {
        if ((storeDirs[i]?.size ?? 0) > 0) hasStore = true;
        if (hasSocketKey[i] === true) hasSocket = true;
      }
    });
    return { hasStore, hasSocket };
  };
  const flagsOf = (root: number): { readonly storeOnly: boolean; readonly socketOnly: boolean } => {
    const { hasStore, hasSocket } = rawFlagsOf(root);
    return { storeOnly: hasStore && !hasSocket, socketOnly: hasSocket && !hasStore };
  };
  // F-3: a group that already bridged by directory in this phase never bridges
  // again: pair order must not let a store-only group absorb a second
  // socket-only stack (or a newly complete group bridge to a second complete
  // stack) reusing the same directory. Tracked by current root, updated on union.
  const bridgedMembers = new Set<number>();
  const groupBridged = (root: number): boolean => processes.some((_p, i) => find(i) === root && bridgedMembers.has(i));
  // F-3: a bridged group may absorb ONE further incomplete group via
  // bridgedBridge; after that absorption it never bridges again, so a second
  // stack reusing the same directory is not absorbed and hidden.
  const bridgeExhausted = new Set<number>();
  const groupBridgeExhausted = (root: number): boolean => processes.some((_p, i) => find(i) === root && bridgeExhausted.has(i));
  // F-10: candidates are every pair, recomputed against current group
  // aggregates inside the loop (groupDirs below): a pair sharing a
  // directory only through group aggregates is considered, and passes
  // repeat until no union lands, so an enabling earlier union is seen.
  // Stack processes are few (gateway/driver/daemon instances), so the
  // all-pairs pass is cheap; non-bridging pairs skip on flags/dirs.
  // Recompute candidates from current group aggregates on every pass:
  // an intermediate union can create a group-level directory intersection
  // that no original per-process pair shared. All unordered pairs are
  // candidates; the bridge tests below decide on current aggregates.
  const computeCandidatePairs = (): readonly string[] => {
    // F-8: index by directory instead of enumerating all O(n^2) pairs (the
    // per-pair group rescans made this O(n^3)): only processes sharing a
    // store/socket directory can bridge, and a group-aggregate intersection
    // is always witnessed by such a member pair unioning the two groups.
    const byDir = new Map<string, number[]>();
    processes.forEach((_p, i) => {
      for (const dir of [...(storeDirs[i] ?? new Set<string>()), ...(socketDirs[i] ?? new Set<string>())]) {
        const list = byDir.get(dir) ?? [];
        list.push(i);
        byDir.set(dir, list);
      }
    });
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const list of byDir.values()) {
      for (let a = 0; a < list.length; a += 1) {
        for (let b = a + 1; b < list.length; b += 1) {
          const code = `${String(list[a])}:${String(list[b])}`;
          if (!seen.has(code)) { seen.add(code); pairs.push(code); }
        }
      }
    }
    return pairs;
  };
  // F-11: candidate pairs derive from static per-process directories;
  // compute them once instead of rebuilding the byDir index on every
  // fixpoint pass (the recomputation defeated the indexing).
  const candidatePairs = computeCandidatePairs();
  let changedInPass = true;
  while (changedInPass) {
    changedInPass = false;
  for (const pairCode of candidatePairs) {
    const [index = -1, other = -1] = pairCode.split(":").map(Number);
      const aStore = storeDirs[index];
      const bStore = storeDirs[other];
      const aSocket = socketDirs[index];
      const bSocket = socketDirs[other];
      if (aStore === undefined || bStore === undefined || aSocket === undefined || bSocket === undefined) {
        continue;
      }
      const ra = find(index);
      const rb = find(other);
      if (ra === rb) continue;
      const a = flagsOf(ra);
      const b = flagsOf(rb);
      const crossOnly = (a.storeOnly && b.socketOnly) || (b.storeOnly && a.socketOnly);
      // F-5: two already-complete groups (e.g. combined gateway+driver
      // processes holding both a store and a socket, so neither is
      // storeOnly/socketOnly) also bridge only when one directory holds a
      // store and a canonical socket of BOTH groups (F-1): a directory shared
      // only via one group's store, or only via one group's socket while the
      // other's socket lives elsewhere, is a second stack reusing a directory,
      // not the same stack.
      // F-1: a complete-bridge directory must also be the pairwise intersection
      // of these two processes: aggregate group sets alone merged two complete
      // stacks whose processes shared no directory, hiding a second stack.
      // Two already-complete groups are two distinct stacks even when they
      // cross-share one directory by store/socket: never bridge them, so only
      // a cross bridge can union a pair here.
      // F-2: crossOnly bridges on the groups' aggregate directories in the
      // crossOnly direction itself (a.storeOnly group's store directories
      // against b.socketOnly group's socket directories, and vice versa), not
      // the iterated pair's own directories: in a multi-process group the
      // intersecting members need not be the pair being visited, and a
      // pairwise-only test false-splits groups that share a directory through
      // other members. The direction check keeps a shared directory in the
      // opposite direction from bridging, and a storeOnly group holds no
      // sockets (a socketOnly group no stores), so the aggregate sets cannot
      // smuggle in the opposite direction.
      // F-7: bridge on the GROUPS' aggregate directories, not the iterated
      // pair's own: in a multi-process group the intersecting members need
      // not be the pair being visited. Aggregates are recomputed from the
      // current roots, so an earlier union in this loop is seen.
      const groupDirs = (root: number, perProcess: readonly ReadonlySet<string>[]): ReadonlySet<string> => {
        const dirs = new Set<string>();
        processes.forEach((_p, i) => {
          if (find(i) === root) perProcess[i]?.forEach((dir) => dirs.add(dir));
        });
        return dirs;
      };
      const raStore = groupDirs(ra, storeDirs);
      const raSocket = groupDirs(ra, socketDirs);
      const rbStore = groupDirs(rb, storeDirs);
      const rbSocket = groupDirs(rb, socketDirs);
      const crossBridge =
        crossOnly &&
        ((a.storeOnly && intersects(raStore, rbSocket)) ||
          (b.storeOnly && intersects(rbStore, raSocket)));
      // A directory-bridged complete group may still take in one more
      // incomplete (store-only/socket-only) group sharing its directory
      // cross-kind: a one-stack daemon holding only its control socket in
      // the gateway directory (no exact socket key shared with the driver)
      // bridges to the already-bridged gateway+driver group only this way.
      // Two bridged groups, or a bridged group and a complete unbridged
      // group, never merge on directory alone.
      const aBridged = groupBridged(ra);
      const bBridged = groupBridged(rb);
      // Only a socket-only group may be absorbed: a bridged group already
      // holds a store, so absorbing a second store-only group would merge
      // two gateways -- e.g. via a socket directory (control.sock in D_B)
      // that the just-absorbed socket group brought with it, not the
      // directory the bridged group itself was formed on.
      // F-2: a bridged group that already holds a control-socket holder via
      // exact keys is a complete stack with its daemon; absorbing a further
      // socket-only group (e.g. a second daemon holding only control.sock in
      // the store directory) would hide that second stack. The same block
      // applies when both sides hold control, or the bridged side already
      // holds both driver and control sockets.
      const aHasControl = groupHas(ra, hasControlKey);
      const bHasControl = groupHas(rb, hasControlKey);
      const aAbsorbBlocked =
        groupHas(ra, viaExactControlHolder) || (aHasControl && bHasControl) || (aHasControl && groupHas(ra, hasDriverKey));
      const bAbsorbBlocked =
        groupHas(rb, viaExactControlHolder) || (bHasControl && aHasControl) || (bHasControl && groupHas(rb, hasDriverKey));
      const bridgedBridge =
        aBridged !== bBridged &&
        ((aBridged && !aAbsorbBlocked && !groupBridgeExhausted(ra) && !a.storeOnly && !a.socketOnly && b.socketOnly && intersects(raStore, rbSocket)) ||
          (bBridged && !bAbsorbBlocked && !groupBridgeExhausted(rb) && !b.storeOnly && !b.socketOnly && a.socketOnly && intersects(rbStore, raSocket)));
      if (!crossBridge && !bridgedBridge) continue;
      if (crossBridge && (aBridged || bBridged)) continue;
      // F-10: union by the roots resolved for this pair, not by raw indices
      // whose root may have changed during earlier inner-loop unions.
      const curRa = find(index);
      const curRb = find(other);
      if (curRa === curRb) continue;
      union(curRa, curRb);
      changedInPass = true;
      const bridgedRoot = find(index);
      processes.forEach((_p, i) => { if (find(i) === bridgedRoot) bridgedMembers.add(i); });
      // F-3: an absorption via bridgedBridge exhausts the merged group's one
      // directory bridge; a crossBridge-created group is not yet exhausted.
      if (bridgedBridge && !crossBridge) {
        processes.forEach((_p, i) => { if (find(i) === bridgedRoot) bridgeExhausted.add(i); });
      }
  }
  }
  const groups = new Map<number, MultiStackObservation[]>();
  processes.forEach((process, index) => {
    const root = find(index);
    const group = groups.get(root) ?? [];
    group.push(process);
    groups.set(root, group);
  });
  return [...groups.values()].map((group) => {
    const first = group[0];
    const keys = [...new Set(group.flatMap((entry) => [...entry.keys]))];
    return { ownerUid: first?.ownerUid ?? 0, keys };
  });
}

// The directories holding a process's store keys, and those holding its socket keys.
function storeDirsOf(keys: readonly string[]): ReadonlySet<string> {
  // A deleted store bridges by directory under its own inode-scoped kind: it never
  // exact-merges with a live recreated store, but a sole stack whose gateway holds the
  // unlinked store still joins its driver socket in the same directory.
  return new Set([...dirsOfKind(keys, "store"), ...dirsOfKind(keys, "store-deleted")]);
}

function socketDirsOf(keys: readonly string[]): ReadonlySet<string> {
  // F-5: the directory bridge requires the same socket identity, not mere
  // co-location: only the canonical socket names bridge a store to a socket
  // holder. A renamed/foreign socket beside a store (an attacker socket in the
  // gateway directory, or a second stack reusing the directory under a
  // different socket name) never bridges by directory alone; it still groups
  // by exact socket key with whoever holds that same socket. The bridge stays
  // cross-kind (store <-> socket), so two sockets sharing a directory still
  // never merge alone.
  const dirs = new Set<string>();
  for (const key of keys) {
    const kind = key.slice(0, key.indexOf(":"));
    const path = key.slice(key.indexOf(":") + 1);
    if (kind === "driver" || kind === "control" || kind === "driver-deleted" || kind === "control-deleted" || kind === "socket-deleted") {
      // A deleted-socket key carries a trailing :dev:ino identity suffix after
      // the path; strip it when the suffixed basename is not a realm socket name.
      let effectivePath = path;
      let name = basename(effectivePath);
      if (!isRealmSocketName(name)) {
        const strippedPath = path.replace(/:(?:\d+:\d+(?::\d+){0,2}|unscoped:\d+)$/, "");
        if (strippedPath !== path && isRealmSocketName(basename(strippedPath))) {
          effectivePath = strippedPath;
          name = basename(effectivePath);
        }
      }
      // F-4: a live generic realm.sock never bridges by directory; only the
      // canonical driver/control sockets do. A deleted canonical realm.sock
      // (socket-deleted kind) does bridge: its holder is socketOnly yet
      // would otherwise contribute no socket directory and split one stack.
      // A deleted renamed socket (socket-deleted kind, e.g. driver-renamed.sock)
      // does not bridge either, exactly like its live `socket:` equivalent:
      // only the exact canonical names, plus the deleted realm.sock case above.
      if (name === DRIVER_SOCKET_NAME || name === CONTROL_SOCKET_NAME || (kind === "socket-deleted" && name === "realm.sock")) {
        const dir = dirname(effectivePath);
        if (dir !== effectivePath) dirs.add(dir);
      }
    }
  }
  return dirs;
}

function dirsOfKind(keys: readonly string[], wanted: string): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const key of keys) {
    const separator = key.indexOf(":");
    if (separator <= 0 || key.slice(0, separator) !== wanted) {
      continue;
    }
    // F-8: strip deleted-identity / unscoped suffixes (as socketDirsOf
    // does) so store/socket deleted holders bridge by the same directory.
    const rawPath = key.slice(separator + 1);
    const path = wanted.endsWith("-deleted") ? rawPath.replace(/:(?:\d+:\d+(?::\d+){0,2}|unscoped:\d+)$/, "") : rawPath;
    const dir = dirname(path);
    if (dir !== path) {
      dirs.add(dir);
    }
  }
  return dirs;
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const dir of a) {
    if (b.has(dir)) {
      return true;
    }
  }
  return false;
}

// The default probe: a read-only /proc scan. A per-pid read failure skips that pid; a process with
// no readable descriptor key (typical across accounts) is its own stack by a (ownerUid, pid) key.
async function defaultProbe(options: MultiStackCheckOptions, procDir: string, readTimeoutMs: number): Promise<MultiStackReading> {
  const pids = await listPidNames(options, procDir, readTimeoutMs);
  const processes: MultiStackObservation[] = [];
  // Read and parse the unix table once per net namespace per probe, keyed by the pid's
  // net link (net:[ino]); pids whose link cannot be read share the fallback scope.
  const unixCache = new Map<string, Promise<ReadonlyMap<string, string>>>();
  let hostNamespaceKeyPromise: Promise<string | undefined> | undefined;
  const hostNamespaceKeyOf = (): Promise<string | undefined> => {
    hostNamespaceKeyPromise ??= withTimeout(readLinkOf(options)(join(procDir, "self", "net")), readTimeoutMs, "TOOL_TIMEOUT").catch(() => undefined);
    return hostNamespaceKeyPromise;
  };
  const unixPathsForPid = (pid: string): Promise<ReadonlyMap<string, string>> => {
    const load = async (): Promise<ReadonlyMap<string, string>> => {
      let namespaceKey: string;
      try {
        namespaceKey = await withTimeout(readLinkOf(options)(join(procDir, pid, "net")), readTimeoutMs, "TOOL_TIMEOUT");
      } catch {
        namespaceKey = `unscoped:${pid}`;
      }
      const hostNamespaceKey = await hostNamespaceKeyOf();
      let pending = unixCache.get(namespaceKey);
      if (pending === undefined) {
        pending = unixSocketPaths(options, procDir, pid, readTimeoutMs, namespaceKey, hostNamespaceKey);
        unixCache.set(namespaceKey, pending);
      }
      return pending;
    };
    return load();
  };
  for (const pid of pids) {
    let cmdline: string;
    try {
      cmdline = await withTimeout(readFileOf(options)(join(procDir, pid, "cmdline")), readTimeoutMs, "TOOL_TIMEOUT");
    } catch {
      continue;
    }
    const tokens = cmdline.split("\0").filter((token) => token !== "");
    if (!isStackProcess(tokens)) {
      continue;
    }
    const ownerUid = ownerUidOf(options, procDir, pid);
    if (ownerUid === null) {
      continue;
    }
    const unixPaths = await unixPathsForPid(pid);
    const keys = await keysOf(options, procDir, pid, readTimeoutMs, unixPaths);
    processes.push({ ownerUid, keys: keys.length > 0 ? keys : [`pid:${String(ownerUid)}:${pid}`] });
  }
  return { stacks: groupStacks(processes) };
}

// The verdict over one reading. Counts only: a detail never names an owner, a path or a process.
function verdict(reading: MultiStackReading): MultiStackCheckResult {
  const stacks = reading.stacks;
  if (stacks.length === 0) {
    return { id: "multi-stack", status: "pass", detail: "no Realm stack found", fix: null };
  }
  if (stacks.length === 1) {
    return { id: "multi-stack", status: "pass", detail: "1 Realm stack found", fix: null };
  }
  const perOwner = new Map<number, number>();
  for (const stack of stacks) {
    perOwner.set(stack.ownerUid, (perOwner.get(stack.ownerUid) ?? 0) + 1);
  }
  const largestSameOwner = Math.max(...perOwner.values());
  if (largestSameOwner >= 2) {
    return {
      id: "multi-stack",
      status: "fail",
      detail: `${String(stacks.length)} Realm stacks found, ${String(largestSameOwner)} of them share one account`,
      fix: FIX_SAME_ACCOUNT,
    };
  }
  return {
    id: "multi-stack",
    status: "warn",
    detail: `${String(stacks.length)} Realm stacks found across ${String(perOwner.size)} accounts`,
    fix: FIX_MULTI_OWNER,
  };
}

export async function multiStackCheck(options: MultiStackCheckOptions = {}): Promise<MultiStackCheckResult> {
  const procDir = options.procDir ?? "/proc";
  const readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probe: MultiStackProbe = options.probe ?? ((): Promise<MultiStackReading> => defaultProbe(options, procDir, readTimeoutMs));
  let reading: MultiStackReading;
  try {
    reading = await withTimeout(probe(), probeTimeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    return {
      id: "multi-stack",
      status: "fail",
      detail: `multi-stack state could not be read (${codeOf(error)})`,
      fix: FIX_INSPECT_PROC,
    };
  }
  return verdict(reading);
}