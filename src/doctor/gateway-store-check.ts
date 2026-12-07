// The gateway-store doctor item. Two openshell-gateway processes of the same account that open the
// same SQLite store (openshell.db) fight over it: the gateway that does not own a sandbox row
// reconciles it away as an orphan, so Realm sessions die a few minutes after they start. This item
// looks for that sharing through /proc: it names the gateway processes by their argv0 and groups
// them by the store their open file descriptors point at. Only processes owned by the checking
// account count: another account's gateway pair is that account's own doctor result. A detail
// names counts only, never a path or a file content, and the check never throws: every failure is
// a `fail` result carrying a catalogue code. A process that exits, or cannot be read, while it is
// being scanned is skipped; only a process directory that cannot be listed at all fails the item.

import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { lstatIfPresent } from "../fs/canonicalize.js";
import { DEFAULT_READ_TIMEOUT_MS } from "../host/receipt.js";

export interface GatewayStoreCheckResult {
  readonly id: "gateway-store";
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly fix: string | null;
}

export interface GatewayStoreCheckOptions {
  // The process directory to scan (default "/proc").
  readonly procDir?: string;
  // The bound on each directory listing, command-line read and link read, in milliseconds (default 10000).
  readonly readTimeoutMs?: number;
  // Test seam: lists a directory (default fs/promises readdir).
  readonly readDir?: (path: string) => Promise<readonly string[]>;
  // Test seam: reads a symbolic link target (default fs/promises readlink).
  readonly readLink?: (path: string) => Promise<string>;
  // Test seam: reads a file as text, for a process command line (default fs/promises readFile as utf8).
  readonly readFile?: (path: string) => Promise<string>;
  // Only gateway processes owned by this uid count (default: the current process uid, if any).
  readonly uid?: number;
  // Test seam: stats a pid directory for its owner (default lstatIfPresent).
  readonly statOwner?: (path: string) => { readonly uid: number } | null;
}

const GATEWAY_ARGV0 = "openshell-gateway";
const STORE_NAME = "openshell.db";
const STORE_NAMES: ReadonlySet<string> = new Set([STORE_NAME, `${STORE_NAME}-wal`, `${STORE_NAME}-shm`]);
const PID_NAME = /^\d+$/;
const DELETED_SUFFIX = " (deleted)";

const FIX_SHARED_STORE =
  "Pin OPENSHELL_DB_URL to a Realm-owned sqlite file under the state directory for Realm's gateway, and disable the stock openshell-gateway user unit for the account, then rerun doctor.";
const FIX_INSPECT_PROC =
  "Inspect the process filesystem without following symlinks and rerun doctor where it is readable.";

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

function readDirOf(options: GatewayStoreCheckOptions): (path: string) => Promise<readonly string[]> {
  return options.readDir ?? ((path: string): Promise<readonly string[]> => readdir(path));
}

function readLinkOf(options: GatewayStoreCheckOptions): (path: string) => Promise<string> {
  return options.readLink ?? ((path: string): Promise<string> => readlink(path));
}

function readFileOf(options: GatewayStoreCheckOptions): (path: string) => Promise<string> {
  return options.readFile ?? ((path: string): Promise<string> => readFile(path, "utf8"));
}

// The pid directory names under procDir. A symlinked, absent or non-directory procDir is PATH_ESCAPE;
// a listing that fails or does not finish in time is a catalogue error.
async function listPidNames(options: GatewayStoreCheckOptions, procDir: string, readTimeoutMs: number): Promise<readonly string[]> {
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

// The canonical store a descriptor target names, or null when it names no gateway store. The -wal and
// -shm sidecars belong to the same store as the bare database file beside them.
function storeOf(target: string): string | null {
  const path = target.endsWith(DELETED_SUFFIX) ? target.slice(0, -DELETED_SUFFIX.length) : target;
  if (!STORE_NAMES.has(basename(path))) {
    return null;
  }
  return join(dirname(path), STORE_NAME);
}

// Whether the process is an openshell-gateway, by the basename of argv0 in its NUL-separated command
// line. A process whose command line cannot be read is not counted as a gateway.
async function isGateway(options: GatewayStoreCheckOptions, procDir: string, pid: string, readTimeoutMs: number): Promise<boolean> {
  let cmdline: string;
  try {
    cmdline = await withTimeout(readFileOf(options)(join(procDir, pid, "cmdline")), readTimeoutMs, "TOOL_TIMEOUT");
  } catch {
    return false;
  }
  const [argv0] = cmdline.split("\0");
  return argv0 !== undefined && argv0 !== "" && basename(argv0) === GATEWAY_ARGV0;
}

// Whether the process belongs to the checking account. The owner of the pid directory is the
// process owner; without a uid to compare (non-POSIX host), every process counts. An owner stat
// that fails skips the process, like an unreadable command line: the check never throws for one pid.
function isOwnProcess(options: GatewayStoreCheckOptions, procDir: string, pid: string): boolean {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) {
    return true;
  }
  let stats: { readonly uid: number } | null;
  try {
    stats = (options.statOwner ?? lstatIfPresent)(join(procDir, pid));
  } catch {
    return false;
  }
  return stats !== null && stats.uid === uid;
}

// The distinct gateway stores one process holds open. A descriptor directory or link that cannot be
// read contributes nothing.
async function storesOf(options: GatewayStoreCheckOptions, procDir: string, pid: string, readTimeoutMs: number): Promise<readonly string[]> {
  const fdDir = join(procDir, pid, "fd");
  let fds: readonly string[];
  try {
    fds = await withTimeout(readDirOf(options)(fdDir), readTimeoutMs, "TOOL_TIMEOUT");
  } catch {
    return [];
  }
  const stores = new Set<string>();
  for (const fd of fds) {
    let target: string;
    try {
      target = await withTimeout(readLinkOf(options)(join(fdDir, fd)), readTimeoutMs, "TOOL_TIMEOUT");
    } catch {
      continue;
    }
    const store = storeOf(target);
    if (store !== null) {
      stores.add(store);
    }
  }
  return [...stores];
}

function processPhrase(count: number): string {
  return `${String(count)} gateway process${count === 1 ? "" : "es"}`;
}

export async function gatewayStoreCheck(options: GatewayStoreCheckOptions = {}): Promise<GatewayStoreCheckResult> {
  const procDir = options.procDir ?? "/proc";
  const readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  let pids: readonly string[];
  try {
    pids = await listPidNames(options, procDir, readTimeoutMs);
  } catch (error: unknown) {
    return {
      id: "gateway-store",
      status: "fail",
      detail: `the process directory cannot be read (${codeOf(error)})`,
      fix: FIX_INSPECT_PROC,
    };
  }
  const gateways: string[] = [];
  const byStore = new Map<string, Set<string>>();
  for (const pid of pids) {
    if (!isOwnProcess(options, procDir, pid) || !(await isGateway(options, procDir, pid, readTimeoutMs))) {
      continue;
    }
    gateways.push(pid);
    for (const store of await storesOf(options, procDir, pid, readTimeoutMs)) {
      const holders = byStore.get(store) ?? new Set<string>();
      holders.add(pid);
      byStore.set(store, holders);
    }
  }
  if (gateways.length === 0) {
    return { id: "gateway-store", status: "pass", detail: "no gateway process found", fix: null };
  }
  const shared = [...byStore.values()].filter((holders) => holders.size >= 2);
  if (shared.length > 0) {
    const sharing = new Set(shared.flatMap((holders) => [...holders]));
    return {
      id: "gateway-store",
      status: "fail",
      detail: `${processPhrase(gateways.length)} found, ${String(sharing.size)} of them share ${String(shared.length)} gateway store${shared.length === 1 ? "" : "s"}`,
      fix: FIX_SHARED_STORE,
    };
  }
  return {
    id: "gateway-store",
    status: "pass",
    detail: `${processPhrase(gateways.length)} found, no gateway store is shared`,
    fix: null,
  };
}
