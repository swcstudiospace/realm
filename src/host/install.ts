// The installer engine: plan and apply an install or uninstall from a recipe.
//
//  - planHostOperation resolves the config home, reads every target through an lstat walk that
//    refuses a symlink, and asks the pure planner (recipe.ts) what to do. It writes nothing.
//  - applyHostOperation writes. A real operation that changes something is bracketed by an admission
//    and a result audit line; a failed admission append means nothing is written. A dry run writes
//    nothing at all (no host file, no receipt, no audit line) and logs one plan event.
//
// Reads are async and bounded by withTimeout. The writes are synchronous (atomicWriteFile cannot be
// interrupted by a timer), so the write phase is bounded by the file sizes (1 MiB cap per file, 16 MiB for a JSON host file)
// rather than by a clock. No process.env, no Date.now() and no Math.random(): the context carries
// `now` and `newCorrelationId`.

import { Buffer } from "node:buffer";
import { constants, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { errnoOf, lstatIfPresent } from "../fs/canonicalize.js";
import type { Logger, LogFields } from "../observe/logger.js";
import type { AuditOutcome } from "../audit/log.js";
import { recordHostOperation, type HostAuditFn, type HostAuditTool } from "./host-audit.js";
import {
  HostRefusal,
  isSshForcedPath,
  MAX_FILE_BYTES,
  mergeDirs,
  ownedPart,
  planRecipe,
  receiptDirPaths,
  recipeTargetPaths,
  sha256Text,
  type BundleFile,
  type HostOperationKind,
  type PlannedChange,
} from "./recipe.js";
import { readReceipt, removeReceipt, serializeReceipt, writeReceipt, type Receipt, type ReceiptEntry, type ReceiptRead } from "./receipt.js";
import type { HostId, InstallRecipe } from "./types.js";

export type HostOperation = HostOperationKind;

// How far a JSON host file is read: a host's settings file (~/.claude.json) also holds its own state and passes 1 MiB.
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;

export interface HostFileInfo {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
}

// Every async file system read the engine and the adapter do goes through this seam, so a test can
// stall it and prove the timeout. Each method resolves null (or rejects with a RealmError) for a
// missing path; none of them follows a symlink except `stat` and `realpath`.
export interface HostFsReader {
  realpath(path: string): Promise<string | null>;
  lstat(path: string): Promise<HostFileInfo | null>;
  stat(path: string): Promise<HostFileInfo | null>;
  // Reads a regular file without following a symlink. More than maxBytes is a too-large refusal.
  readFile(path: string, maxBytes: number): Promise<Uint8Array>;
  readdir(path: string): Promise<readonly string[]>;
}

function isMissing(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function fileInfo(stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; mode: number }): HostFileInfo {
  return { isFile: stats.isFile(), isDirectory: stats.isDirectory(), isSymbolicLink: stats.isSymbolicLink(), mode: stats.mode };
}

export const defaultHostReader: HostFsReader = Object.freeze({
  async realpath(path: string): Promise<string | null> {
    try {
      return await realpath(path);
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw makeRealmError("PATH_ESCAPE");
    }
  },
  async lstat(path: string): Promise<HostFileInfo | null> {
    try {
      return fileInfo(await lstat(path));
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw makeRealmError("PATH_ESCAPE");
    }
  },
  async stat(path: string): Promise<HostFileInfo | null> {
    try {
      return fileInfo(await stat(path));
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw makeRealmError("PATH_ESCAPE");
    }
  },
  async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error: unknown) {
      throw errnoOf(error) === "ELOOP" ? new HostRefusal("symlink") : makeRealmError("PATH_ESCAPE");
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw makeRealmError("PATH_ESCAPE");
      }
      if (stats.size > maxBytes) {
        throw new HostRefusal("too-large");
      }
      // Sized to the file, with one spare byte that shows it grew since the stat.
      const buffer = Buffer.alloc(stats.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > stats.size) {
        throw new HostRefusal("concurrent-change");
      }
      return new Uint8Array(buffer.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  },
  async readdir(path: string): Promise<readonly string[]> {
    try {
      return await readdir(path);
    } catch {
      throw makeRealmError("PATH_ESCAPE");
    }
  },
});

export type HostEngineStage = "after-pending-receipt" | "after-change";

export interface HostEngineContext {
  readonly stateDir: string;
  readonly logger: Logger;
  readonly audit: HostAuditFn;
  readonly now: () => Date;
  readonly newCorrelationId: () => string;
  readonly readTimeoutMs: number;
  readonly reader: HostFsReader;
  // Test seam: called after the pending receipt and after each applied change. No production caller.
  readonly stageHook?: (stage: HostEngineStage, path: string) => void;
}

export interface HostOperationRequest {
  readonly op: HostOperation;
  readonly hostId: HostId;
  // The recipe, or null when the host has none. Install then refuses recipe-pending, and so does an
  // uninstall that has a receipt to undo (the recipe says how).
  readonly recipe: InstallRecipe | null;
  // The config home to install into (not yet resolved). An uninstall uses the home in the receipt.
  readonly home: string;
  // The files of a bundle-copy install; [] for the other kinds.
  readonly bundle: readonly BundleFile[];
  // Install-time values of an ssh-forced-command recipe: the planner context that binds the
  // forced command to this workspace and key. Absent, the recipe's own (table) values stand,
  // which the shipped table leaves empty, so planning then refuses SCHEMA_INVALID.
  readonly workspace?: string;
  readonly keyLine?: string;
  // The resolved absolute agent path for an ssh-forced-command install (the adapter
  // resolves the recipe's bare agent name through PATH before planning, so the forced
  // line and the receipt entry record the absolute path the confined spawn execs).
  readonly resolvedAgent?: string;
  // The resolved absolute realm CLI path for the same install.
  readonly resolvedCommand?: string;
}

export interface HostPlan {
  readonly op: HostOperation;
  readonly hostId: HostId;
  readonly recipeKind: InstallRecipe["kind"] | null;
  // The real path of the home the paths are relative to; null when an uninstall has no receipt.
  readonly configHome: string | null;
  readonly changes: readonly PlannedChange[];
  // The receipt entries Realm owns after an install.
  readonly entries: readonly ReceiptEntry[];
  readonly prior: ReceiptRead | null;
  // What the prior receipt owns on disk now; a pending receipt carries it until the install finishes.
  readonly owned: readonly ReceiptEntry[];
}

// A change without its content: what dry runs, logs and the CLI may show.
export interface ChangeSummary {
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly action: PlannedChange["action"];
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  readonly bytes: number;
}

export interface HostOperationOutcome {
  readonly status: "planned" | "noop" | "installed" | "removed";
  readonly dryRun: boolean;
  readonly actions: readonly ChangeSummary[];
}

export interface ApplyOptions {
  readonly dryRun: boolean;
}

function bounded<T>(ctx: HostEngineContext, work: Promise<T>): Promise<T> {
  return withTimeout(work, ctx.readTimeoutMs, "TOOL_TIMEOUT");
}

// The home itself is already resolved, so a symlinked directory below it has no --config-home remedy: naming its target
// would apply the same relative path a second time. A symlinked final file gets no hint.
const SYMLINKED_DIR_FIX = "replace the symlinked directory with a real one";

// Reads the regular file at home/rel, walking each directory with lstat so a symlink anywhere below the home
// is refused. Existing directories seen on the way are added to `dirs`. null: the file does not exist.
export async function readHostFile(
  ctx: HostEngineContext,
  home: string,
  rel: string,
  dirs: Set<string>,
): Promise<string | null> {
  const segments = rel.split("/");
  let current = home;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i] ?? "");
    const info = await bounded(ctx, ctx.reader.lstat(current));
    if (info === null) {
      return null;
    }
    if (info.isSymbolicLink) {
      throw new HostRefusal("symlink", SYMLINKED_DIR_FIX);
    }
    if (!info.isDirectory) {
      throw new HostRefusal("foreign-content");
    }
    dirs.add(segments.slice(0, i + 1).join("/"));
  }
  const target = join(current, segments[segments.length - 1] ?? "");
  if (!target.startsWith(`${home}${sep}`)) {
    throw makeRealmError("PATH_ESCAPE");
  }
  const info = await bounded(ctx, ctx.reader.lstat(target));
  if (info === null) {
    return null;
  }
  if (info.isSymbolicLink) {
    throw new HostRefusal("symlink");
  }
  if (!info.isFile) {
    throw new HostRefusal("foreign-content");
  }
  // A JSON merge target is the host's whole settings file, which can grow far past what Realm itself writes (~/.claude.json).
  const bytes = await bounded(ctx, ctx.reader.readFile(target, target.endsWith(".json") ? MAX_JSON_FILE_BYTES : MAX_FILE_BYTES));
  try {
    // ignoreBOM keeps a leading U+FEFF in the text (the default decoder drops it), so a BOM file is never rewritten without it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new HostRefusal("unparseable");
  }
}

async function listCreatedDir(ctx: HostEngineContext, home: string, rel: string): Promise<readonly string[] | undefined> {
  let current = home;
  for (const segment of rel.split("/")) {
    current = join(current, segment);
    const info = await bounded(ctx, ctx.reader.lstat(current));
    if (info === null) {
      return undefined;
    }
    if (info.isSymbolicLink) {
      throw new HostRefusal("symlink", SYMLINKED_DIR_FIX);
    }
    if (!info.isDirectory) {
      return undefined;
    }
  }
  return bounded(ctx, ctx.reader.readdir(current));
}

function summarizeChange(change: PlannedChange): ChangeSummary {
  return {
    path: change.path,
    kind: change.kind,
    action: change.action,
    beforeSha256: change.beforeSha256,
    afterSha256: change.afterSha256,
    bytes: change.bytes,
  };
}

function emptyPlan(request: HostOperationRequest, prior: ReceiptRead | null): HostPlan {
  return { op: request.op, hostId: request.hostId, recipeKind: request.recipe?.kind ?? null, configHome: null, changes: [], entries: [], prior, owned: [] };
}

// A pending receipt names what an install meant to write (`recorded`) and what the receipt before it owned
// (`previous`). Per path, the entry whose owned part is on disk is the one Realm owns now. The directories either
// entry created are kept.
function ownedOnDisk(
  recipe: InstallRecipe,
  files: ReadonlyMap<string, string | null>,
  recorded: readonly ReceiptEntry[],
  previous: readonly ReceiptEntry[],
): readonly ReceiptEntry[] {
  if (previous.length === 0) {
    return recorded;
  }
  const onDisk = (entry: ReceiptEntry): boolean => {
    const content = files.get(entry.path) ?? null;
    return content !== null && ownedPart(recipe, content, entry.ownedSha256).sha256 === (entry.ownedSha256 ?? entry.afterSha256);
  };
  const unmatched = new Map(previous.map((entry) => [entry.path, entry]));
  const merged = recorded.map((entry) => {
    const before = unmatched.get(entry.path);
    if (before === undefined) {
      return entry;
    }
    unmatched.delete(entry.path);
    const kept = !onDisk(entry) && onDisk(before) ? before : entry;
    const createdDirs = mergeDirs([...(entry.createdDirs ?? []), ...(before.createdDirs ?? [])]);
    return createdDirs.length === 0 ? kept : { ...kept, createdDirs };
  });
  return [...merged, ...unmatched.values()];
}

// Resolves the home and reads every file the recipe and the receipt name. Nothing is written.
export async function planHostOperation(request: HostOperationRequest, ctx: HostEngineContext): Promise<HostPlan> {
  const prior = await readReceipt(ctx.stateDir, request.hostId, ctx.readTimeoutMs);
  const uninstall = request.op === "uninstall";
  if (uninstall && prior === null) {
    return emptyPlan(request, null);
  }
  // The planner context for an ssh-forced-command install: the operator's workspace and key
  // line replace the table's empty placeholders; every other recipe is untouched.
  const declared = request.recipe;
  const recipe =
    declared?.kind === "ssh-forced-command" &&
    (request.workspace !== undefined || request.keyLine !== undefined || request.resolvedAgent !== undefined)
      ? {
          ...declared,
          command: request.resolvedCommand ?? declared.command,
          workspace: request.workspace ?? declared.workspace,
          keyLine: request.keyLine ?? declared.keyLine,
          ...(request.resolvedAgent === undefined
            ? {}
            : { agent: [request.resolvedAgent, ...declared.agent.slice(1)] }),
        }
      : declared;
  if (recipe === null) {
    throw new HostRefusal("recipe-pending");
  }
  if (prior !== null && prior.receipt.recipeKind !== recipe.kind) {
    throw new HostRefusal("drifted");
  }
  const homeInput = uninstall && prior !== null ? prior.receipt.configHome : request.home;
  const home = await bounded(ctx, ctx.reader.realpath(homeInput));
  const homeInfo = home === null ? null : await bounded(ctx, ctx.reader.lstat(home));
  const recorded = prior?.receipt.entries ?? [];
  const previous = prior?.receipt.priorEntries ?? [];
  const named = previous.length === 0 ? recorded : [...recorded, ...previous];
  const files = new Map<string, string | null>();
  const dirs = new Set<string>([""]);
  const listings = new Map<string, readonly string[]>();

  if (home === null || homeInfo === null || !homeInfo.isDirectory) {
    // Realm never creates a host home. An uninstall of a home that is gone has nothing left to remove.
    if (!uninstall) {
      throw new HostRefusal("config-home-missing");
    }
    for (const path of recipeTargetPaths(recipe, "uninstall", [], named)) {
      files.set(path, null);
    }
    const owned = ownedOnDisk(recipe, files, recorded, previous);
    const changes = planRecipe(recipe, { operation: "uninstall", files, dirs, listings, receipt: owned, bundle: [] }).changes;
    return { op: request.op, hostId: request.hostId, recipeKind: recipe.kind, configHome: homeInput, changes, entries: [], prior, owned };
  }
  for (const path of recipeTargetPaths(recipe, request.op, request.bundle, named)) {
    files.set(path, await readHostFile(ctx, home, path, dirs));
  }
  const priorEntries = ownedOnDisk(recipe, files, recorded, previous);

  // Legacy-home supersede (ssh-forced-command only): a prior receipt under the old
  // ".ssh" home names the same absolute file as the new install home when every
  // prior entry maps onto the new home and its owned part is still intact there.
  // Anything else under a different home stays drifted.
  let supersedeForcedAbsPath: string | null = null;
  if (prior !== null && !uninstall) {
    const priorHomeReal =
      (await bounded(ctx, ctx.reader.realpath(prior.receipt.configHome))) ?? prior.receipt.configHome;
    if (priorHomeReal !== home) {
      if (recipe.kind !== "ssh-forced-command" || priorEntries.length === 0) {
        throw new HostRefusal("drifted");
      }
      let eligible = true;
      for (const entry of priorEntries) {
        const newPath = isSshForcedPath(entry.path, recipe.file) ? recipe.file : entry.path;
        if (join(priorHomeReal, entry.path) !== join(home, newPath)) {
          eligible = false;
          break;
        }
        const content = files.get(newPath) ?? null;
        const part = content === null ? null : ownedPart(recipe, content, entry.ownedSha256);
        if (part === null || !part.parsed || part.sha256 !== (entry.ownedSha256 ?? entry.afterSha256)) {
          eligible = false;
          break;
        }
        if (isSshForcedPath(entry.path, recipe.file)) {
          supersedeForcedAbsPath = join(prior.receipt.configHome, entry.path);
        }
      }
      if (!eligible || supersedeForcedAbsPath === null) {
        throw new HostRefusal("drifted");
      }
    }
  }

  if (uninstall) {
    for (const dir of receiptDirPaths(priorEntries)) {
      const names = await listCreatedDir(ctx, home, dir);
      if (names !== undefined) {
        listings.set(dir, names);
      }
    }
  }
  const plan = planRecipe(recipe, {
    operation: request.op,
    files,
    dirs,
    listings,
    receipt: priorEntries,
    bundle: request.bundle,
  });
  const entries =
    supersedeForcedAbsPath !== null && prior !== null && recipe.kind === "ssh-forced-command"
      ? plan.entries.map((entry) =>
          isSshForcedPath(entry.path, recipe.file)
            ? {
                ...entry,
                supersedeRecord: {
                  priorConfigHome: prior.receipt.configHome,
                  priorEntryAbsPath: supersedeForcedAbsPath,
                  newHome: home,
                },
              }
            : entry,
        )
      : plan.entries;
  return {
    op: request.op,
    hostId: request.hostId,
    recipeKind: recipe.kind,
    configHome: home,
    changes: plan.changes,
    entries,
    prior,
    // A superseded legacy home recorded the forced line relative to itself; a pending receipt is relative to the new home.
    owned:
      supersedeForcedAbsPath !== null && recipe.kind === "ssh-forced-command"
        ? priorEntries.map((entry) => (isSshForcedPath(entry.path, recipe.file) ? { ...entry, path: recipe.file } : entry))
        : priorEntries,
  };
}

// ---- Apply ----------------------------------------------------------------------------

function toolOf(op: HostOperation): HostAuditTool {
  return op === "install" ? "host.install" : "host.uninstall";
}

function logFields(plan: HostPlan, changes: readonly ChangeSummary[], dryRun: boolean): LogFields {
  const real = changes.filter((change) => change.action !== "noop");
  return {
    host: plan.hostId,
    recipeKind: plan.recipeKind,
    files: real.length,
    bytes: real.reduce((total, change) => total + change.bytes, 0),
    dryRun,
  };
}

// An error from the write phase as the caller should see it: a changed file is a concurrent-change refusal,
// any other RealmError passes through, anything else is an interrupted write.
function classify(error: unknown): RealmError {
  if (error instanceof HostRefusal) {
    return error;
  }
  if (error instanceof RealmError) {
    return error.code === "WRITE_NOT_ATOMIC" || error.code === "LOCK_CONFLICT" ? new HostRefusal("concurrent-change") : error;
  }
  return makeRealmError("WRITE_NOT_ATOMIC");
}

function realParentOrRefuse(home: string, rel: string, create: boolean): boolean {
  const segments = rel.split("/");
  let current = home;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i] ?? "");
    const stats = lstatIfPresent(current);
    if (stats === null) {
      if (!create) {
        return false;
      }
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error: unknown) {
        if (errnoOf(error) !== "EEXIST") {
          throw makeRealmError("PATH_ESCAPE");
        }
      }
      continue;
    }
    if (stats.isSymbolicLink()) {
      throw new HostRefusal("symlink", SYMLINKED_DIR_FIX);
    }
    if (!stats.isDirectory()) {
      throw new HostRefusal("foreign-content");
    }
  }
  return true;
}

function applyChange(home: string, change: PlannedChange): void {
  const target = join(home, change.path);
  if (!target.startsWith(`${home}${sep}`)) {
    throw makeRealmError("PATH_ESCAPE");
  }
  if (change.kind === "dir") {
    if (realParentOrRefuse(home, change.path, false)) {
      try {
        rmdirSync(target);
      } catch (error: unknown) {
        const code = errnoOf(error);
        if (code !== "ENOTEMPTY" && code !== "ENOENT") {
          throw makeRealmError("CLEANUP_FAILED");
        }
      }
    }
    return;
  }
  if (change.action === "remove") {
    if (realParentOrRefuse(home, change.path, false)) {
      if (observeSha256(target) !== change.beforeSha256) {
        throw makeRealmError("WRITE_NOT_ATOMIC");
      }
      rmSync(target, { force: true });
    }
    return;
  }
  if (change.after === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  realParentOrRefuse(home, change.path, true);
  atomicWriteFile(target, change.after, { expectedPriorSha256: change.beforeSha256 });
}

function buildReceipt(plan: HostPlan, state: Receipt["state"], createdAt: string): Receipt {
  if (plan.configHome === null || plan.recipeKind === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    schemaVersion: 1,
    hostId: plan.hostId,
    recipeKind: plan.recipeKind,
    state,
    configHome: plan.configHome,
    createdAt,
    entries: plan.entries,
    ...(state === "pending" && plan.owned.length > 0 ? { priorEntries: plan.owned } : {}),
  };
}

// Applies a plan. A dry run returns the plan and writes nothing. A plan whose changes are all no-ops
// writes no host file and no audit line. Otherwise: admission line, pending receipt (install), every
// change, final receipt, result line.
export function applyHostOperation(plan: HostPlan, ctx: HostEngineContext, options: ApplyOptions): HostOperationOutcome {
  const actions = plan.changes.map(summarizeChange);
  const event = `host.${plan.op}`;
  if (options.dryRun) {
    ctx.logger.info(`${event}.plan`, logFields(plan, actions, true));
    return { status: "planned", dryRun: true, actions };
  }
  if (plan.changes.every((change) => change.action === "noop")) {
    settleWithoutChange(plan, ctx);
    ctx.logger.info(`${event}.plan`, logFields(plan, actions, false));
    return { status: "noop", dryRun: false, actions };
  }
  const configHome = plan.configHome;
  if (configHome === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const createdAt = ctx.now().toISOString();
  const correlationId = ctx.newCorrelationId();
  const bytes = actions.reduce((total, change) => total + change.bytes, 0);
  const pending = plan.op === "install" ? serializeReceipt(buildReceipt(plan, "pending", createdAt)) : null;
  const audit = { stateDir: ctx.stateDir, audit: ctx.audit };
  const line = (outcome: AuditOutcome, sha256: string | undefined) => ({
    tool: toolOf(plan.op),
    outcome,
    configHome,
    bytes,
    sha256,
    correlationId,
  });

  try {
    recordHostOperation(audit, "admission", line("ok", pending === null ? plan.prior?.sha256 : sha256Text(pending)));
  } catch (error: unknown) {
    const failure = error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    ctx.logger.error(`${event}.audit_failed`, { ...logFields(plan, actions, false), code: failure.code });
    throw failure;
  }

  let finalSha: string | undefined;
  try {
    finalSha = await writeChanges(plan, ctx, createdAt);
  } catch (error: unknown) {
    const failure = classify(error);
    try {
      recordHostOperation(audit, "result", line(failure.code, undefined));
    } catch (auditError: unknown) {
      const auditFailure = auditError instanceof RealmError ? auditError : makeRealmError("AUDIT_WRITE_FAILED");
      ctx.logger.error(`${event}.audit_failed`, { ...logFields(plan, actions, false), code: auditFailure.code });
    }
    ctx.logger.warn(`${event}.refused`, { ...logFields(plan, actions, false), code: failure.code });
    throw failure;
  }

  try {
    recordHostOperation(audit, "result", line("ok", finalSha));
  } catch (error: unknown) {
    const failure = error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    // The change landed and is not rolled back: a retried append could duplicate the line.
    ctx.logger.error(`${event}.audit_failed`, { ...logFields(plan, actions, false), code: failure.code });
    throw makeRealmError("AUDIT_WRITE_FAILED");
  }
  ctx.logger.info(`${event}.applied`, logFields(plan, actions, false));
  return { status: plan.op === "install" ? "installed" : "removed", dryRun: false, actions };
}

// Applies the changes and settles the receipt. Returns the hash of the receipt now on disk (install) or of
// the one that was removed (uninstall).
async function writeChanges(plan: HostPlan, ctx: HostEngineContext, createdAt: string): Promise<string | undefined> {
  const home = plan.configHome;
  if (home === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  let receiptSha = plan.prior?.sha256 ?? null;
  if (plan.op === "install") {
    receiptSha = writeReceipt(ctx.stateDir, buildReceipt(plan, "pending", createdAt), { expectedPriorSha256: receiptSha });
  }
  try {
    if (plan.op === "install") {
      ctx.stageHook?.("after-pending-receipt", "");
    }
    for (const change of plan.changes) {
      if (change.action === "noop") {
        continue;
      }
      applyChange(home, change);
      ctx.stageHook?.("after-change", change.path);
    }
  } catch (error: unknown) {
    // An upgrade that changed nothing leaves the receipt it found. Only the disk proves that: a write can fail after
    // its rename landed.
    if (
      plan.op === "install" &&
      plan.prior !== null &&
      plan.changes.every((change) => isUntouched(home, change))
    ) {
      // A restore that fails as well must not take the place of the failure being reported.
      // Retry the restore against the hash now on disk: the expected-hash write fails when the
      // pending receipt was itself damaged or raced, and leaving that damaged pending receipt
      // behind would make a retry/uninstall read a receipt naming the upgrade, not the prior
      // content still on disk. If the retry also fails, the pending receipt stays; its
      // priorEntries still name what was owned before, and ownedOnDisk picks per path the
      // entry whose owned part is actually on disk, so a retry/uninstall stays safe.
      try {
        writeReceipt(ctx.stateDir, plan.prior.receipt, { expectedPriorSha256: receiptSha });
      } catch {
        // Retry without the expected hash only when no newer valid receipt is on disk: if the
        // current receipt parses and is neither the pending one nor the prior one, a concurrent
        // install landed in between and its ownership record must not be clobbered.
        let clobbersNewer = false;
        try {
          const current = await readReceipt(ctx.stateDir, plan.hostId, ctx.readTimeoutMs);
          clobbersNewer =
            current !== null && current.sha256 !== receiptSha && current.sha256 !== plan.prior.sha256;
        } catch {
          clobbersNewer = false;
        }
        if (!clobbersNewer) {
          try {
            writeReceipt(ctx.stateDir, plan.prior.receipt);
          } catch {
            // Fall through: the original pending receipt (with priorEntries) is the safe remainder.
          }
        }
        throw error;
      }
    }
    throw error;
  }
  if (plan.op === "install") {
    return writeReceipt(ctx.stateDir, buildReceipt(plan, "installed", createdAt), { expectedPriorSha256: receiptSha });
  }
  if (plan.prior !== null) {
    removeReceipt(ctx.stateDir, plan.hostId, plan.prior.sha256);
  }
  return plan.prior?.sha256;
}

// Whether the disk still holds what the plan found. A target that cannot be observed (replaced by a symlink, say) proves
// nothing, and must not replace the failure being reported.
function isUntouched(home: string, change: HostPlan["changes"][number]): boolean {
  if (change.action === "noop") {
    return true;
  }
  try {
    return observeSha256(join(home, change.path)) === change.beforeSha256;
  } catch {
    return false;
  }
}

// Bookkeeping for a plan with nothing to change on disk: it touches no host file and is not audited.
// An uninstall deletes the now-stale receipt. An install whose receipt is still pending finishes it.
function settleWithoutChange(plan: HostPlan, ctx: HostEngineContext): void {
  if (plan.op === "uninstall") {
    if (plan.prior !== null) {
      removeReceipt(ctx.stateDir, plan.hostId, plan.prior.sha256);
    }
    return;
  }
  if (
    plan.prior !== null &&
    plan.entries.length > 0 &&
    (plan.prior.receipt.state === "pending" ||
      (plan.configHome !== null && plan.configHome !== plan.prior.receipt.configHome))
  ) {
    writeReceipt(ctx.stateDir, buildReceipt(plan, "installed", plan.prior.receipt.createdAt), {
      expectedPriorSha256: plan.prior.sha256,
    });
  }
}

// Plan then apply, logging a refusal that stops the operation before anything was attempted.
export async function runHostOperation(
  request: HostOperationRequest,
  ctx: HostEngineContext,
  options: ApplyOptions,
): Promise<HostOperationOutcome> {
  let plan: HostPlan;
  try {
    plan = await planHostOperation(request, ctx);
  } catch (error: unknown) {
    const failure = classify(error);
    ctx.logger.warn(`host.${request.op}.refused`, {
      host: request.hostId,
      recipeKind: request.recipe?.kind ?? null,
      dryRun: options.dryRun,
      code: failure.code,
      ...(failure instanceof HostRefusal ? { reason: failure.refusal } : {}),
    });
    throw failure;
  }
  return applyHostOperation(plan, ctx, options);
}
