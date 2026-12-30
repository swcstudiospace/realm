// State-dir inventory (Phase 62). Walks the state directory into per-project usage and
// per-stack byte breakdowns. All filesystem access goes through FsSeams so hermetic tests
// inject fakes or build temp dirs; every async boundary is bounded by the caller (the
// checkpoint gate uses bounded(), the doctor and daemon use withTimeout()).
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkpointSessionDirOf } from "../session/paths.js";
import { makeRealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import type { CheckpointDescriptor } from "./quotas.js";

export interface DirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
}

export interface FileStat {
  readonly bytes: number;
  readonly mtimeMs: number;
}

export interface FsSeams {
  readonly readdir: (dir: string) => Promise<readonly DirEntry[]>;
  readonly stat: (path: string) => Promise<FileStat | undefined>;
  readonly removeDir: (path: string) => Promise<void>;
}

async function readDir(dir: string): Promise<readonly DirEntry[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
}

// A missing path, or one below a non-directory: there is nothing there to count.
function isAbsent(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

// A link is measured as itself, never as its target, which can lie anywhere on the host.
async function statPath(path: string): Promise<FileStat | undefined> {
  try {
    const info = await lstat(path);
    return { bytes: info.size, mtimeMs: info.mtimeMs };
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw error;
  }
}

async function removePath(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

// The production seams over node:fs. A missing path stats as undefined, so absent
// stack directories read as zero bytes instead of failing the inventory.
export const nodeFsSeams: FsSeams = {
  readdir: readDir,
  stat: statPath,
  removeDir: removePath,
};

// One committed checkpoint with its completeness: complete means manifest.json is present.
// Partials belong to recovery, never to eviction.
export interface CheckpointRecord extends CheckpointDescriptor {
  readonly complete: boolean;
}

// How many directory reads one duBytes walk keeps in flight at once. The walk was strictly
// sequential — one awaited readdir/stat per entry — so a tree of ~19k entries cost ~19k
// serial round-trips (~25 s on an idle host, over a minute under load), which is what made
// the daemon's status usage walk outlive every bound around it (SPE-51270). Sixteen in
// flight bounds the pressure on the filesystem layer while collapsing the wall time.
const DU_WALK_CONCURRENCY = 16;

export interface DuOptions {
  // For a walk that enforces a limit: a directory or file that is there but cannot be read is POLICY_DENIED, never zero.
  readonly strict?: boolean;
  // Told of each directory or file that is there but cannot be read, by a walk that counts it as zero.
  readonly onUnreadable?: () => void;
}

// Recursive logical bytes under a directory. A missing directory reads as zero, so absent
// stacks never fail the inventory. Directories are visited by a bounded worker pool
// (DU_WALK_CONCURRENCY); the total is the same sum the sequential walk produced. A
// report walk counts a directory that cannot be read as zero; a strict walk refuses.
export async function duBytes(dir: string, seams: FsSeams = nodeFsSeams, options: DuOptions = {}): Promise<number> {
  const unreadable = (error: unknown): void => {
    if (isAbsent(error)) {
      return;
    }
    if (options.strict === true) {
      throw makeRealmError("POLICY_DENIED");
    }
    options.onUnreadable?.();
  };
  let total = 0;
  const queue: string[] = [dir];
  let active = 0;
  let waiters: (() => void)[] = [];
  const wake = (): void => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) {
      resolve();
    }
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const next = queue.pop();
      if (next === undefined) {
        if (active === 0) {
          return;
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
        continue;
      }
      active += 1;
      try {
        let entries: readonly DirEntry[];
        try {
          entries = await seams.readdir(next);
        } catch (error: unknown) {
          unreadable(error);
          entries = [];
        }
        for (const entry of entries) {
          const path = join(next, entry.name);
          if (entry.isDirectory) {
            queue.push(path);
          } else {
            // The size is read into a local first: `total += await ...` would read total
            // before the await suspends, and a second worker's addition in between would
            // be overwritten on resume — a lost update.
            let bytes = 0;
            try {
              bytes = (await seams.stat(path))?.bytes ?? 0;
            } catch (error: unknown) {
              // A plain report walk rejects, so its caller retries instead of caching a short total.
              if (options.strict !== true && options.onUnreadable === undefined) {
                throw error;
              }
              unreadable(error);
            }
            total += bytes;
          }
        }
      } finally {
        active -= 1;
        wake();
      }
    }
  };
  await Promise.all(Array.from({ length: DU_WALK_CONCURRENCY }, () => worker()));
  return total;
}

// For a report: a path that cannot be inspected reads like a missing one.
async function statIfReadable(seams: FsSeams, path: string): Promise<FileStat | undefined> {
  try {
    return await seams.stat(path);
  } catch {
    return undefined;
  }
}

// For a limit: a path that is there but cannot be inspected is POLICY_DENIED, never absent.
async function statOrRefuse(seams: FsSeams, path: string): Promise<FileStat | undefined> {
  try {
    return await seams.stat(path);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw makeRealmError("POLICY_DENIED");
  }
}

// The committed checkpoints of one session, oldest mtime first. A session without a
// checkpoint directory reports none. Sizes are logical file bytes, not disk blocks.
// The caps are enforced on this list, so anything there but unreadable is POLICY_DENIED.
export async function listCheckpointRecords(
  stateDir: string,
  sessionId: string,
  seams: FsSeams = nodeFsSeams,
): Promise<readonly CheckpointRecord[]> {
  const sessionDir = checkpointSessionDirOf(stateDir, sessionId);
  let entries: readonly DirEntry[];
  try {
    entries = await seams.readdir(sessionDir);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return [];
    }
    throw makeRealmError("POLICY_DENIED");
  }
  const records: CheckpointRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory) {
      continue;
    }
    const dir = join(sessionDir, entry.name);
    const [bytes, manifest] = await Promise.all([
      duBytes(dir, seams, { strict: true }),
      statOrRefuse(seams, join(dir, "manifest.json")),
    ]);
    const dirStat = await statIfReadable(seams, dir);
    records.push({
      id: entry.name,
      bytes,
      mtimeMs: manifest?.mtimeMs ?? dirStat?.mtimeMs ?? 0,
      complete: manifest !== undefined,
    });
  }
  return records.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface SessionInventory {
  readonly sessionId: string;
  readonly bound: boolean;
  readonly recordBytes: number;
  readonly checkpoints: readonly CheckpointRecord[];
  readonly checkpointBytes: number;
}

// The per-stack byte breakdown of one state directory. Stacks absent on disk read as zero.
export interface StateInventory {
  readonly stateDir: string;
  readonly sessions: readonly SessionInventory[];
  readonly stacks: Readonly<Record<string, number>>;
  readonly totalBytes: number;
}

const STACK_DIRS = [
  "sessions",
  "checkpoints",
  "bindings",
  "workspaces",
  "workspace-pins",
  "audit",
  "gateway",
  "sandboxes",
  "secrets",
  "bin",
  "capability",
  "hosts",
  "run",
  "runtime",
] as const;

// The whole state inventory: per-project sessions (record + checkpoints + bound flag from
// the workspace registry) and per-stack bytes. Session ids union the sessions/*.json
// records with directory names directly under checkpoints/ so checkpoints of down
// (record-deleted) sessions still surface per-project usage. Never throws for absent
// directories; a missing sessions, checkpoints, or workspaces directory reads as empty.
export async function collectStateInventory(
  stateDir: string,
  seams: FsSeams = nodeFsSeams,
): Promise<StateInventory> {
  const sessionsDir = join(stateDir, "sessions");
  const checkpointsDir = join(stateDir, "checkpoints");
  const workspacesDir = join(stateDir, "workspaces");
  let sessionFiles: readonly DirEntry[];
  try {
    sessionFiles = await seams.readdir(sessionsDir);
  } catch {
    sessionFiles = [];
  }
  let checkpointDirs: readonly DirEntry[];
  try {
    checkpointDirs = await seams.readdir(checkpointsDir);
  } catch {
    checkpointDirs = [];
  }
  const recordIds = new Set<string>();
  for (const file of sessionFiles) {
    if (file.isDirectory || !file.name.endsWith(".json")) {
      continue;
    }
    recordIds.add(file.name.slice(0, -".json".length));
  }
  const sessionIds = new Set<string>(recordIds);
  for (const entry of checkpointDirs) {
    sessionIds.add(entry.name);
  }
  const sessions: SessionInventory[] = [];
  for (const sessionId of sessionIds) {
    const checkpoints = await listCheckpointRecords(stateDir, sessionId, seams);
    const checkpointBytes = await duBytes(checkpointSessionDirOf(stateDir, sessionId), seams);
    if (recordIds.has(sessionId)) {
      const [record, binding] = await Promise.all([
        statIfReadable(seams, join(sessionsDir, `${sessionId}.json`)),
        statIfReadable(seams, join(workspacesDir, `${sessionId}.json`)),
      ]);
      sessions.push({
        sessionId,
        bound: binding !== undefined,
        recordBytes: record?.bytes ?? 0,
        checkpoints,
        checkpointBytes,
      });
    } else {
      sessions.push({
        sessionId,
        bound: false,
        recordBytes: 0,
        checkpoints,
        checkpointBytes,
      });
    }
  }
  sessions.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  const stacks: Record<string, number> = {};
  for (const stack of STACK_DIRS) {
    stacks[stack] = await duBytes(join(stateDir, stack), seams);
  }
  return {
    stateDir,
    sessions,
    stacks,
    totalBytes: await duBytes(stateDir, seams),
  };
}

// One tenant's committed checkpoint usage over the whole inventory (Phase 79, U3). Counts
// and bytes cover complete records only; partials belong to recovery, never to quotas.
export interface TenantUsage {
  readonly tenant: string;
  readonly sessionIds: readonly string[];
  readonly checkpointCount: number;
  readonly checkpointBytes: number;
}

// Groups the inventory's sessions by tenant key, using only the caller-supplied
// session-id to tenant-key map (from the session records): quota code never reads a
// store to resolve tenancy. Sessions absent from the map belong to no tenant and are
// excluded, so a sibling tenant's usage never leaks into a runaway tenant's total.
// Sorted by tenant key for deterministic reports.
export function groupInventoryByTenant(
  inventory: StateInventory,
  tenantOf: ReadonlyMap<string, string>,
): readonly TenantUsage[] {
  const groups = new Map<string, { sessionIds: string[]; checkpointCount: number; checkpointBytes: number }>();
  for (const session of inventory.sessions) {
    const tenant = tenantOf.get(session.sessionId);
    if (tenant === undefined) {
      continue;
    }
    const committed = session.checkpoints.filter((checkpoint) => checkpoint.complete);
    const group = groups.get(tenant) ?? { sessionIds: [], checkpointCount: 0, checkpointBytes: 0 };
    group.sessionIds.push(session.sessionId);
    group.checkpointCount += committed.length;
    group.checkpointBytes += committed.reduce((sum, checkpoint) => sum + checkpoint.bytes, 0);
    groups.set(tenant, group);
  }
  return [...groups.entries()]
    .map(([tenant, group]) => ({
      tenant,
      sessionIds: [...group.sessionIds].sort(),
      checkpointCount: group.checkpointCount,
      checkpointBytes: group.checkpointBytes,
    }))
    .sort((a, b) => (a.tenant < b.tenant ? -1 : a.tenant > b.tenant ? 1 : 0));
}
