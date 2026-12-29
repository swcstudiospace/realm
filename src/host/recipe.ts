// Pure planning for the six install recipes (json-merge, text-block, toml-table, yaml-map, bundle-copy, ssh-forced-command). Nothing in
// this module touches the file system: the caller reads the current content of every file the
// recipe names and passes it in as PlanState, so the same inputs always give the same plan and
// the same hashes. The installer (install.ts) does every read and every write.
//
// Ownership: Realm changes only what a receipt entry owns. A value, a marker block or a bundle
// file that is not owned and differs from what Realm would write is refused, never overwritten.

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { ReceiptEntry } from "./receipt.js";
import { ownedTomlTablePart, planTomlTableInstall, planTomlTableUninstall } from "./toml-owned.js";
import { ownedYamlMapPart, planYamlMapInstall, planYamlMapUninstall } from "./yaml-owned.js";
import type { InstallRecipe } from "./types.js";

export type HostRefusalReason =
  | "recipe-pending"
  | "not-detected"
  | "foreign-content"
  | "drifted"
  | "symlink"
  | "unparseable" | "too-large"
  | "config-home-missing"
  | "concurrent-change"
  | "extension-unbuilt"
  | "already-loaded"
  | "unsupported-path";

const REFUSAL_CODE: Readonly<Record<HostRefusalReason, ErrorCode>> = Object.freeze({
  "recipe-pending": "POLICY_DENIED",
  "not-detected": "POLICY_DENIED",
  "foreign-content": "POLICY_DENIED",
  drifted: "POLICY_DENIED",
  symlink: "PATH_ESCAPE",
  unparseable: "SCHEMA_INVALID", "too-large": "SCHEMA_INVALID",
  "config-home-missing": "POLICY_DENIED",
  "concurrent-change": "WRITE_NOT_ATOMIC",
  "extension-unbuilt": "POLICY_DENIED",
  "already-loaded": "POLICY_DENIED",
  "unsupported-path": "POLICY_DENIED",
});

// Fixed text per reason. It never carries file content, a key name or a host value.
const HOST_REFUSAL_TEXT: Readonly<Record<HostRefusalReason, string>> = Object.freeze({
  "recipe-pending": "no install recipe exists for this host yet",
  "not-detected": "the host was not detected on this machine",
  "foreign-content": "the host configuration holds content that Realm does not own",
  drifted: "content that Realm owns was changed after it was written",
  symlink: "a symlink lies on the path to a host file",
  unparseable: "a host file cannot be parsed safely", "too-large": "a host file is larger than Realm reads",
  "config-home-missing": "the host config home does not exist",
  "concurrent-change": "a host file changed while the operation ran",
  "extension-unbuilt": "the Realm extension entry is not built; run npm run build in the Realm package",
  "already-loaded": "the host already loads Realm through a plugin link; remove that link first",
  "unsupported-path": "the Realm package path holds a backslash that Node cannot import; move the package to a path without one and build it there",
});

// A catalogue error plus one of twelve fixed reasons. `refusal` names the reason; `reason` stays the
// catalogue text of the code, as on every RealmError. `fix` is a fixed hint, set for `symlink` only.
export class HostRefusal extends RealmError {
  readonly refusal: HostRefusalReason;
  readonly fix: string | undefined;

  constructor(refusal: HostRefusalReason, fix?: string) {
    super(REFUSAL_CODE[refusal]);
    this.name = "HostRefusal";
    this.refusal = refusal;
    this.fix = fix;
    this.message = fix === undefined ? HOST_REFUSAL_TEXT[refusal] : `${HOST_REFUSAL_TEXT[refusal]}; ${fix}`;
  }
}

const BLOCK_BEGIN = "# BEGIN realm host-plugin";
const BLOCK_END = "# END realm host-plugin";
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_BUNDLE_FILES = 256;
const MAX_BLOCK_LINES = 200;
const MAX_KEY_SEGMENTS = 6;
const MAX_JSON_DEPTH = 32;
const KEY_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const PATH_SEGMENT = /^[^\0/\\]{1,255}$/;
const POISON_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

export type HostOperationKind = "install" | "uninstall";

export interface BundleFile {
  // Relative path inside the bundle source, POSIX separators.
  readonly rel: string;
  // UTF-8 text. A bundle file that is not valid UTF-8 is refused by the reader as unparseable.
  readonly content: string;
}

export interface PlanState {
  readonly operation: HostOperationKind;
  // Relative path -> current content, null when the file is absent. Every path the plan may touch
  // (see recipeTargetPaths) must be present.
  readonly files: ReadonlyMap<string, string | null>;
  // Existing directories among the ancestors of those paths, relative to the home; "" is the home.
  readonly dirs: ReadonlySet<string>;
  // Entry names of the directories a receipt marks as created (uninstall only).
  readonly listings: ReadonlyMap<string, readonly string[]>;
  // Receipt entries (empty when there is no receipt).
  readonly receipt: readonly ReceiptEntry[];
  // The files of a bundle-copy install.
  readonly bundle: readonly BundleFile[];
}

export interface PlannedChange {
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly action: "create" | "update" | "noop" | "remove";
  readonly before: string | null;
  readonly after: string | null;
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  // Byte length of the content written, or of the content removed.
  readonly bytes: number;
}

export interface RecipePlan {
  readonly changes: readonly PlannedChange[];
  // The receipt entries Realm owns once the plan is applied (install), [] for uninstall.
  readonly entries: readonly ReceiptEntry[];
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function refuse(reason: HostRefusalReason): never {
  throw new HostRefusal(reason);
}

function invalid(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

// ---- Paths ---------------------------------------------------------------------

// A relative POSIX path of non-empty segments, none of them `.` or `..`.
export function isSafeRelPath(path: string): boolean {
  if (path.length === 0 || path.length > 1024 || path.startsWith("/")) {
    return false;
  }
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".." && PATH_SEGMENT.test(segment));
}

export function isSafeKeySegment(segment: string): boolean {
  return KEY_SEGMENT.test(segment) && !POISON_KEYS.includes(segment);
}

export function requireRelPath(path: string): string {
  if (!isSafeRelPath(path)) {
    invalid();
  }
  return path;
}

function joinRel(dir: string, rel: string): string {
  return `${dir}/${rel}`;
}

// The directories above a file, shallowest first, as relative paths ("a", "a/b").
function ancestorsOf(path: string): string[] {
  const segments = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    out.push(segments.slice(0, i).join("/"));
  }
  return out;
}

export function missingDirsFor(paths: readonly string[], dirs: ReadonlySet<string>): string[][] {
  const missing = new Set<string>();
  for (const path of paths) {
    for (const dir of ancestorsOf(path)) {
      if (!dirs.has(dir)) {
        missing.add(dir);
      }
    }
  }
  return [...missing].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1)).map((dir) => dir.split("/"));
}

// ---- Canonical JSON --------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonical(value: unknown, depth: number): string {
  if (depth > MAX_JSON_DEPTH) {
    return invalid();
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : invalid();
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => canonical(item, depth + 1)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(",")}}`;
  }
  return invalid();
}

// Keys sorted at every level, so two values are equal exactly when their canonical text is.
export function canonicalJson(value: unknown): string {
  return canonical(value, 0);
}

// ---- Entry helpers ---------------------------------------------------------------

type EntryKind = InstallRecipe["kind"];

export function priorEntry(state: PlanState, kind: EntryKind, path: string): ReceiptEntry | undefined {
  return state.receipt.find((entry) => entry.kind === kind && entry.path === path);
}

function hashOrNull(text: string | null): string | null {
  return text === null ? null : sha256Text(text);
}

export function noopChange(path: string, current: string | null): PlannedChange {
  const hash = hashOrNull(current);
  return {
    path,
    kind: "file",
    action: "noop",
    before: current,
    after: current,
    beforeSha256: hash,
    afterSha256: hash,
    bytes: current === null ? 0 : byteLength(current),
  };
}

export function writeChange(path: string, before: string | null, after: string): PlannedChange {
  return {
    path,
    kind: "file",
    action: before === null ? "create" : "update",
    before,
    after,
    beforeSha256: hashOrNull(before),
    afterSha256: sha256Text(after),
    bytes: byteLength(after),
  };
}

export function removeFileChange(path: string, before: string): PlannedChange {
  return {
    path,
    kind: "file",
    action: "remove",
    before,
    after: null,
    beforeSha256: sha256Text(before),
    afterSha256: null,
    bytes: byteLength(before),
  };
}

export function entryFlags(prior: ReceiptEntry | undefined): Partial<ReceiptEntry> {
  const flags: { -readonly [K in keyof ReceiptEntry]?: ReceiptEntry[K] } = {};
  if (prior?.createdFile === true) {
    flags.createdFile = true;
  }
  if (prior?.createdParents !== undefined) {
    flags.createdParents = prior.createdParents;
  }
  if (prior?.createdDirs !== undefined) {
    flags.createdDirs = prior.createdDirs;
  }
  if (prior?.separatorAdded === true) {
    flags.separatorAdded = true;
  }
  if (prior?.supersedeRecord !== undefined) {
    flags.supersedeRecord = prior.supersedeRecord;
  }
  if (prior?.settingsSupersede !== undefined) {
    flags.settingsSupersede = prior.settingsSupersede;
  }
  return flags;
}

export function makeEntry(
  kind: EntryKind,
  path: string,
  before: string | null,
  after: string,
  extra: Partial<ReceiptEntry>,
): ReceiptEntry {
  return {
    path,
    kind,
    beforeSha256: hashOrNull(before),
    afterSha256: sha256Text(after),
    ...extra,
  };
}

export function currentOf(state: PlanState, path: string): string | null {
  const content = state.files.get(path);
  if (content === undefined) {
    return invalid();
  }
  return content;
}

// ---- Receipt resume rule -----------------------------------------------------------

export type ResumeDecision = "done" | "apply" | "conflict";

// current equals the written content: done. Equals the prior content: not applied yet. Anything
// else: a third party changed the file.
export function resumeDecision(
  entry: { readonly beforeSha256: string | null; readonly afterSha256: string },
  currentSha256: string | null,
): ResumeDecision {
  if (currentSha256 === entry.afterSha256) {
    return "done";
  }
  if (currentSha256 === entry.beforeSha256) {
    return "apply";
  }
  return "conflict";
}

// ---- json-merge -----------------------------------------------------------------

interface JsonFormat {
  readonly indent: string;
  readonly eol: string;
  readonly trailingNewline: boolean;
}

const DEFAULT_JSON_FORMAT: JsonFormat = { indent: "  ", eol: "\n", trailingNewline: true };

function detectJsonFormat(text: string): JsonFormat {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const match = /\n([ \t]+)\S/.exec(text);
  let indent = "  ";
  if (match !== null && match[1] !== undefined) {
    const lead = match[1];
    if (lead.startsWith("\t")) {
      indent = "\t";
    } else if (lead.length === 4) {
      indent = "    ";
    }
  }
  return { indent, eol, trailingNewline: text.endsWith("\n") };
}

function serializeJson(doc: Record<string, unknown>, format: JsonFormat): string {
  let text = JSON.stringify(doc, null, format.indent);
  if (format.eol === "\r\n") {
    text = text.replace(/\n/g, "\r\n");
  }
  return format.trailingNewline ? `${text}${format.eol}` : text;
}

// True when a number literal outside a string would not survive a parse and stringify round trip
// (an integer past 2^53, or a value that overflows to Infinity). Re-serializing such a file would
// change the user's data, so it is refused instead.
function hasLossyNumber(text: string): boolean {
  const token = /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const match of text.matchAll(token)) {
    const literal = match[0];
    if (literal.startsWith('"')) {
      continue;
    }
    const value = Number(literal);
    if (!Number.isFinite(value)) {
      return true;
    }
    if (/^-?\d+$/.test(literal) && literal.replace("-", "").length > 15 && BigInt(literal) !== BigInt(value)) {
      return true;
    }
  }
  return false;
}

function parseJsonObject(text: string): Record<string, unknown> {
  if (hasLossyNumber(text)) {
    return refuse("unparseable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse("unparseable");
  }
  if (!isPlainObject(parsed)) {
    return refuse("unparseable");
  }
  return parsed;
}

function validateKeyPath(keyPath: readonly string[]): void {
  if (keyPath.length < 1 || keyPath.length > MAX_KEY_SEGMENTS || !keyPath.every((segment) => isSafeKeySegment(segment))) {
    invalid();
  }
}

const MAX_SEED_MEMBERS = 8;
const MAX_REFUSE_KEYS = 4;

// The json-merge shape, shared by the json-merge recipe kind and the ssh-forced-command
// recipe's optional settings companion (planned through the same core, receipted under
// the ssh kind).
interface JsonMergeShape {
  readonly file: string;
  readonly keyPath: readonly string[];
  readonly value: unknown;
  readonly seed?: Readonly<Record<string, unknown>>;
  readonly refuseIfPresent?: readonly string[];
}

// A bad recipe fails the same way on install and uninstall. No input is echoed.
function validateJsonMembers(recipe: JsonMergeShape): void {
  const first = recipe.keyPath[0];
  const seedKeys: string[] = [];
  if (recipe.seed !== undefined) {
    if (!isPlainObject(recipe.seed)) {
      invalid();
    }
    seedKeys.push(...Object.keys(recipe.seed));
    if (seedKeys.length < 1 || seedKeys.length > MAX_SEED_MEMBERS) {
      invalid();
    }
    for (const key of seedKeys) {
      if (!isSafeKeySegment(key) || key === first) {
        invalid();
      }
      canonicalJson(recipe.seed[key]);
    }
  }
  if (recipe.refuseIfPresent !== undefined) {
    const keys = recipe.refuseIfPresent;
    if (keys.length < 1 || keys.length > MAX_REFUSE_KEYS || new Set(keys).size !== keys.length) {
      invalid();
    }
    for (const key of keys) {
      if (!isSafeKeySegment(key) || key === first || seedKeys.includes(key)) {
        invalid();
      }
    }
  }
}

interface PathLookup {
  readonly found: boolean;
  readonly value: unknown;
}

function lookup(doc: Record<string, unknown>, keyPath: readonly string[]): PathLookup {
  let cursor: unknown = doc;
  for (const segment of keyPath) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[segment];
  }
  return { found: true, value: cursor };
}


// The only members a host rewrite is known to drop from an entry Realm wrote. Dropping any
// other member (an `env` restriction, a `tools` list, a future security-relevant flag) changes
// the entry's semantics, so a copy missing one is foreign content, never a trimmed copy.
const TRIMMED_DROPPABLE_KEYS: readonly string[] = ["type", "required"];

// True when `found` is an entry Realm wrote with members taken out: the same command and arguments, every present
// member Realm's, and every dropped member one a host is known to drop. A host or another tool can rewrite its
// settings file and drop optional members such as `required`, which leaves the entry weaker and, without this,
// beyond repair: rewriting it loses nothing of the owner's. The caller additionally requires the prior receipt's
// owned hash to equal the desired value's hash, so a trimmed copy is repaired only when Realm provably wrote
// this value in full before; prior existence plus command/args equality alone is not ownership.
function isTrimmedCopy(found: unknown, value: unknown): boolean {
  if (!isPlainObject(found) || !isPlainObject(value)) {
    return false;
  }
  const same = (key: string): boolean => Object.hasOwn(value, key) && canonicalJson(found[key]) === canonicalJson(value[key]);
  const dropped = Object.keys(value).filter((key) => !Object.hasOwn(found, key));
  return (
    Object.hasOwn(found, "command") &&
    Object.hasOwn(found, "args") &&
    same("command") &&
    same("args") &&
    Object.keys(found).every(same) &&
    dropped.every((key) => TRIMMED_DROPPABLE_KEYS.includes(key))
  );
}

function planJsonInstall(recipe: JsonMergeShape, state: PlanState): RecipePlan {
  const file = requireRelPath(recipe.file);
  validateKeyPath(recipe.keyPath);
  validateJsonMembers(recipe);
  const desired = canonicalJson(recipe.value);
  const desiredHash = sha256Text(desired);
  const current = currentOf(state, file);
  const prior = priorEntry(state, "json-merge", file);
  const parsedDoc: Record<string, unknown> = current === null ? {} : parseJsonObject(current);
  if (recipe.refuseIfPresent?.some((key) => Object.hasOwn(parsedDoc, key)) === true) {
    return refuse("foreign-content");
  }
  const doc: Record<string, unknown> = current === null && recipe.seed !== undefined ? structuredClone(recipe.seed) : parsedDoc;
  const format = current === null ? DEFAULT_JSON_FORMAT : detectJsonFormat(current);

  // Walk to the parent of the key, creating missing parents.
  const createdParents: string[][] = [];
  let cursor = doc;
  for (let i = 0; i < recipe.keyPath.length - 1; i += 1) {
    const segment = recipe.keyPath[i];
    if (segment === undefined) {
      return invalid();
    }
    if (!Object.hasOwn(cursor, segment)) {
      const child: Record<string, unknown> = {};
      cursor[segment] = child;
      createdParents.push(recipe.keyPath.slice(0, i + 1));
      cursor = child;
      continue;
    }
    const child = cursor[segment];
    if (!isPlainObject(child)) {
      return refuse("foreign-content");
    }
    cursor = child;
  }
  const last = recipe.keyPath[recipe.keyPath.length - 1];
  if (last === undefined) {
    return invalid();
  }
  const owned = (existingCanonical: string): boolean => prior?.ownedSha256 === sha256Text(existingCanonical);
  if (Object.hasOwn(cursor, last)) {
    const existing = canonicalJson(cursor[last]);
    if (existing === desired) {
      return {
        changes: [noopChange(file, current)],
        entries: prior !== undefined && owned(existing) ? [prior] : [],
      };
    }
    if (!owned(existing) && !(prior !== undefined && prior.ownedSha256 === desiredHash && isTrimmedCopy(cursor[last], recipe.value))) {
      return refuse("foreign-content");
    }
  }
  cursor[last] = recipe.value;
  const after = serializeJson(doc, format);
  const newDirs = missingDirsFor([file], state.dirs);
  const flags: Partial<ReceiptEntry> =
    current === null
      ? {
          createdFile: true,
          ...(createdParents.length > 0 ? { createdParents } : {}),
          ...(newDirs.length > 0 ? { createdDirs: newDirs } : {}),
        }
      : prior !== undefined
        ? { ...entryFlags(prior), ...(createdParents.length > 0 ? { createdParents: [...(prior.createdParents ?? []), ...createdParents] } : {}) }
        : { ...(createdParents.length > 0 ? { createdParents } : {}) };
  return {
    changes: [writeChange(file, current, after)],
    entries: [
      makeEntry("json-merge", file, current, after, {
        ownedSha256: desiredHash,
        ...flags,
      }),
    ],
  };
}

function planJsonUninstall(recipe: Extract<InstallRecipe, { kind: "json-merge" }>, state: PlanState): RecipePlan {
  return planJsonUninstallCore(recipe, state, "json-merge");
}

function planJsonUninstallCore(recipe: JsonMergeShape, state: PlanState, entryKind: EntryKind, excludePath?: string): RecipePlan {
  validateKeyPath(recipe.keyPath);
  validateJsonMembers(recipe);
  // For plain json-merge the receipt holds one entry of the kind: it is found by
  // kind alone, and a path that no longer matches the recipe's file is drifted,
  // never a silent no-op. The ssh settings companion shares this core with a
  // second ssh entry in the same receipt, so there the settings entry is the
  // ssh entry that is not the forced line's file (isSshForcedPath, so the legacy
  // "authorized_keys" alias under the old .ssh home is excluded too): it is found
  // by kind excluding that file, and a path that no longer matches is drifted,
  // never a silent no-op. No such entry at all (a legacy receipt written before
  // the companion existed, which holds only the forced line's entry) stays a
  // no-op.
  const desiredPath = requireRelPath(recipe.file);
  const entry =
    entryKind === "json-merge"
      ? state.receipt.find((candidate) => candidate.kind === entryKind)
      : (state.receipt.find((candidate) => candidate.kind === entryKind && candidate.path === desiredPath) ??
        (excludePath === undefined
          ? undefined
          : state.receipt.find((candidate) => candidate.kind === entryKind && !isSshForcedPath(candidate.path, excludePath))));
  if (entry === undefined) {
    return { changes: [], entries: [] };
  }
  if (entry.path !== requireRelPath(recipe.file) || entry.ownedSha256 === undefined) {
    return refuse("drifted");
  }
  const file = entry.path;
  const current = currentOf(state, file);
  if (current === null) {
    return { changes: [noopChange(file, null), ...dirCleanup([entry], new Set(), state)], entries: [] };
  }
  const doc = parseJsonObject(current);
  const found = lookup(doc, recipe.keyPath);
  if (!found.found) {
    return { changes: [noopChange(file, current), ...dirCleanup([entry], new Set(), state)], entries: [] };
  }
  const retired = entryKind === "ssh-forced-command";
  // Muse rewrites the companion to {command, args}: still ours to retire.
  const rewritten =
    retired && canonicalJson(found.value) === canonicalJson({ command: "realm", args: ["mcp", "--host", "muse-ssh"] });
  if (sha256Text(canonicalJson(found.value)) !== entry.ownedSha256 && !rewritten) {
    return refuse("drifted");
  }
  if (retired && entry.settingsSupersede?.priorHostArg === "muse-code") {
    // The companion had replaced the local muse-code entry: put that one back.
    setKey(doc, recipe.keyPath, recipe.value);
  } else {
    removeKey(doc, recipe.keyPath);
  }
  const parents = [...(entry.createdParents ?? [])].sort((a, b) => b.length - a.length);
  for (const parent of parents) {
    const there = lookup(doc, parent);
    if (there.found && isPlainObject(there.value) && Object.keys(there.value).length === 0) {
      removeKey(doc, parent);
    }
  }
  if (entry.createdFile === true && (Object.keys(doc).length === 0 || holdsOnlySeed(doc, recipe.seed))) {
    const removed = new Set([file]);
    return { changes: [removeFileChange(file, current), ...dirCleanup([entry], removed, state)], entries: [] };
  }
  const after = serializeJson(doc, detectJsonFormat(current));
  return { changes: [writeChange(file, current, after), ...dirCleanup([entry], new Set(), state)], entries: [] };
}

// True when the document holds exactly the seed members, each with its seeded value.
function holdsOnlySeed(doc: Record<string, unknown>, seed: Readonly<Record<string, unknown>> | undefined): boolean {
  if (seed === undefined) {
    return false;
  }
  const keys = Object.keys(seed);
  return Object.keys(doc).length === keys.length && keys.every((key) => Object.hasOwn(doc, key) && canonicalJson(doc[key]) === canonicalJson(seed[key]));
}

// Replaces the value at a key path that is known to exist.
function setKey(doc: Record<string, unknown>, keyPath: readonly string[], value: unknown): void {
  const parent = keyPath.length === 1 ? { found: true, value: doc } : lookup(doc, keyPath.slice(0, -1));
  const last = keyPath[keyPath.length - 1];
  if (last !== undefined && isPlainObject(parent.value)) {
    parent.value[last] = value;
  }
}

function removeKey(doc: Record<string, unknown>, keyPath: readonly string[]): void {
  let cursor: unknown = doc;
  for (let i = 0; i < keyPath.length - 1; i += 1) {
    const segment = keyPath[i];
    if (segment === undefined || !isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) {
      return;
    }
    cursor = cursor[segment];
  }
  const last = keyPath[keyPath.length - 1];
  if (last !== undefined && isPlainObject(cursor) && Object.hasOwn(cursor, last)) {
    // Own data property of a parsed object: a plain delete cannot reach a prototype.
    Reflect.deleteProperty(cursor, last);
  }
}

// ---- text-block ------------------------------------------------------------------

function blockLines(block: string): string[] {
  if (block === "") {
    return invalid();
  }
  const lines = block.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length < 1 || lines.length > MAX_BLOCK_LINES) {
    return invalid();
  }
  for (const line of lines) {
    if (line === BLOCK_BEGIN || line === BLOCK_END) {
      return invalid();
    }
  }
  return lines;
}

interface BlockLocation {
  // Offset of the start of the BEGIN line.
  readonly beginStart: number;
  // Offset just past the end of the BEGIN line, its newline included.
  readonly bodyStart: number;
  // Offset of the start of the END line.
  readonly endStart: number;
  // Offset just past the END line, its newline included when it has one.
  readonly endEnd: number;
  // The block text between the markers, joined with "\n", carriage returns removed.
  readonly text: string;
}

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

// null: no markers at all. A throw: any other layout (a lone marker, a reversed pair, more than one pair).
function locateBlock(content: string): BlockLocation | null {
  const lines = content.split("\n");
  let offset = 0;
  const begins: { index: number; start: number }[] = [];
  const ends: { index: number; start: number }[] = [];
  for (const [index, line] of lines.entries()) {
    const plain = stripCr(line);
    if (plain === BLOCK_BEGIN) {
      begins.push({ index, start: offset });
    } else if (plain === BLOCK_END) {
      ends.push({ index, start: offset });
    }
    offset += line.length + 1;
  }
  if (begins.length === 0 && ends.length === 0) {
    return null;
  }
  const begin = begins[0];
  const end = ends[0];
  if (begins.length !== 1 || ends.length !== 1 || begin === undefined || end === undefined || begin.index >= end.index) {
    return refuse("unparseable");
  }
  const between = lines.slice(begin.index + 1, end.index).map(stripCr);
  const endLine = lines[end.index] ?? "";
  const beginLine = lines[begin.index] ?? "";
  return {
    beginStart: begin.start,
    bodyStart: begin.start + beginLine.length + 1,
    endStart: end.start,
    endEnd: Math.min(content.length, end.start + endLine.length + 1),
    text: between.join("\n"),
  };
}

export function detectEol(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function planTextInstall(recipe: Extract<InstallRecipe, { kind: "text-block" }>, state: PlanState): RecipePlan {
  const file = requireRelPath(recipe.file);
  const lines = blockLines(recipe.block);
  const desiredText = lines.join("\n");
  const desiredHash = sha256Text(desiredText);
  const current = currentOf(state, file);
  const prior = priorEntry(state, "text-block", file);
  const location = current === null ? null : locateBlock(current);

  if (current !== null && location !== null) {
    if (location.text === desiredText) {
      return {
        changes: [noopChange(file, current)],
        entries: prior !== undefined && prior.ownedSha256 === desiredHash ? [prior] : [],
      };
    }
    if (prior?.ownedSha256 !== sha256Text(location.text)) {
      return refuse("foreign-content");
    }
    const eol = detectEol(current);
    const after = `${current.slice(0, location.bodyStart)}${lines.join(eol)}${eol}${current.slice(location.endStart)}`;
    return {
      changes: [writeChange(file, current, after)],
      entries: [makeEntry("text-block", file, current, after, { ownedSha256: desiredHash, ...entryFlags(prior) })],
    };
  }

  const eol = current === null ? "\n" : detectEol(current);
  const body = `${[BLOCK_BEGIN, ...lines, BLOCK_END].join(eol)}${eol}`;
  let after: string;
  const flags: { -readonly [K in keyof ReceiptEntry]?: ReceiptEntry[K] } = {};
  if (current === null) {
    after = body;
    flags.createdFile = true;
    const dirs = missingDirsFor([file], state.dirs);
    if (dirs.length > 0) {
      flags.createdDirs = dirs;
    }
  } else if (current === "" || current.endsWith("\n")) {
    after = `${current}${body}`;
  } else {
    after = `${current}${eol}${body}`;
    flags.separatorAdded = true;
  }
  return {
    changes: [writeChange(file, current, after)],
    entries: [makeEntry("text-block", file, current, after, { ownedSha256: desiredHash, ...flags })],
  };
}

function planTextUninstall(recipe: Extract<InstallRecipe, { kind: "text-block" }>, state: PlanState): RecipePlan {
  const entry = state.receipt.find((candidate) => candidate.kind === "text-block");
  if (entry === undefined) {
    return { changes: [], entries: [] };
  }
  if (entry.path !== requireRelPath(recipe.file) || entry.ownedSha256 === undefined) {
    return refuse("drifted");
  }
  const file = entry.path;
  const current = currentOf(state, file);
  if (current === null) {
    return { changes: [noopChange(file, null), ...dirCleanup([entry], new Set(), state)], entries: [] };
  }
  let location: BlockLocation | null;
  try {
    location = locateBlock(current);
  } catch {
    return refuse("drifted");
  }
  if (location === null) {
    return { changes: [noopChange(file, current), ...dirCleanup([entry], new Set(), state)], entries: [] };
  }
  if (sha256Text(location.text) !== entry.ownedSha256) {
    return refuse("drifted");
  }
  let head = current.slice(0, location.beginStart);
  // Text appended after the block needs the separator: without it the two foreign lines join.
  if (entry.separatorAdded === true && location.endEnd === current.length) {
    if (head.endsWith("\r\n")) {
      head = head.slice(0, -2);
    } else if (head.endsWith("\n")) {
      head = head.slice(0, -1);
    }
  }
  const after = `${head}${current.slice(location.endEnd)}`;
  if (entry.createdFile === true && after === "") {
    return { changes: [removeFileChange(file, current), ...dirCleanup([entry], new Set([file]), state)], entries: [] };
  }
  return { changes: [writeChange(file, current, after), ...dirCleanup([entry], new Set(), state)], entries: [] };
}

// ---- bundle-copy -------------------------------------------------------------------

function bundleTargets(recipe: Extract<InstallRecipe, { kind: "bundle-copy" }>, bundle: readonly BundleFile[]): string[] {
  const dest = requireRelPath(recipe.dest);
  return bundle.map((file) => joinRel(dest, requireRelPath(file.rel)));
}

function checkBundleBounds(bundle: readonly BundleFile[]): void {
  if (bundle.length > MAX_BUNDLE_FILES) {
    refuse("unparseable");
  }
  for (const file of bundle) {
    if (byteLength(file.content) > MAX_FILE_BYTES) {
      refuse("unparseable");
    }
  }
}

function planBundleInstall(recipe: Extract<InstallRecipe, { kind: "bundle-copy" }>, state: PlanState): RecipePlan {
  requireRelPath(recipe.source);
  checkBundleBounds(state.bundle);
  const targets = bundleTargets(recipe, state.bundle);
  const byPath = new Map<string, string>();
  for (const [index, file] of state.bundle.entries()) {
    const path = targets[index];
    if (path === undefined || byPath.has(path)) {
      return invalid();
    }
    byPath.set(path, file.content);
  }
  const paths = [...byPath.keys()].sort();
  const changes: PlannedChange[] = [];
  const entries: ReceiptEntry[] = [];
  const created: string[] = [];
  for (const path of paths) {
    const desired = byPath.get(path) ?? "";
    const current = currentOf(state, path);
    const prior = priorEntry(state, "bundle-copy", path);
    if (current === null) {
      changes.push(writeChange(path, null, desired));
      entries.push(makeEntry("bundle-copy", path, null, desired, {}));
      created.push(path);
      continue;
    }
    const currentHash = sha256Text(current);
    const owned = prior !== undefined && resumeDecision(prior, currentHash) !== "conflict";
    if (current === desired) {
      changes.push(noopChange(path, current));
      if (prior !== undefined && owned) {
        entries.push(prior);
      }
      continue;
    }
    if (!owned) {
      return refuse("foreign-content");
    }
    changes.push(writeChange(path, current, desired));
    entries.push(makeEntry("bundle-copy", path, current, desired, {}));
  }
  // A file an earlier install owned that the bundle no longer ships is removed when still unchanged.
  const carriedDirs: string[][] = [];
  for (const prior of state.receipt) {
    if (prior.kind !== "bundle-copy") {
      continue;
    }
    carriedDirs.push(...(prior.createdDirs ?? []).map((segments) => [...segments]));
    const current = state.files.get(prior.path);
    if (!byPath.has(prior.path) && current !== undefined && current !== null && sha256Text(current) === prior.afterSha256) {
      changes.push(removeFileChange(prior.path, current));
    }
  }
  const dirs = mergeDirs([...carriedDirs, ...missingDirsFor(created, state.dirs)]);
  const first = entries[0];
  if (first !== undefined && dirs.length > 0) {
    entries[0] = { ...first, createdDirs: dirs };
  }
  return { changes, entries };
}

export function mergeDirs(dirs: readonly (readonly string[])[]): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const segments of dirs) {
    const key = segments.join("/");
    if (!seen.has(key)) {
      seen.add(key);
      out.push([...segments]);
    }
  }
  return out.sort((a, b) => a.length - b.length || (a.join("/") < b.join("/") ? -1 : 1));
}

function planBundleUninstall(state: PlanState): RecipePlan {
  const owned = state.receipt.filter((entry) => entry.kind === "bundle-copy");
  const changes: PlannedChange[] = [];
  const removed = new Set<string>();
  for (const entry of [...owned].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    requireRelPath(entry.path);
    const current = currentOf(state, entry.path);
    if (current === null) {
      changes.push(noopChange(entry.path, null));
      continue;
    }
    const hash = sha256Text(current);
    if (hash === entry.afterSha256) {
      changes.push(removeFileChange(entry.path, current));
      removed.add(entry.path);
    } else if (hash === entry.beforeSha256) {
      changes.push(noopChange(entry.path, current));
    } else {
      return refuse("drifted");
    }
  }
  return { changes: [...changes, ...dirCleanup(owned, removed, state)], entries: [] };
}

// Directories a receipt marks as created are removed, deepest first, when nothing is left in them
// once the planned removals are applied.
export function dirCleanup(entries: readonly ReceiptEntry[], removedFiles: ReadonlySet<string>, state: PlanState): PlannedChange[] {
  const dirs = mergeDirs(entries.flatMap((entry) => entry.createdDirs ?? [])).reverse();
  const removed = new Set(removedFiles);
  const changes: PlannedChange[] = [];
  for (const segments of dirs) {
    const dir = segments.join("/");
    const names = state.listings.get(dir);
    if (names === undefined || !names.every((name) => removed.has(joinRel(dir, name)))) {
      continue;
    }
    removed.add(dir);
    changes.push({ path: dir, kind: "dir", action: "remove", before: null, after: null, beforeSha256: null, afterSha256: null, bytes: 0 });
  }
  return changes;
}

// ---- ssh-forced-command ------------------------------------------------------------------
//
// The one authorized_keys line Realm owns for a host key: sshd runs the forced command for
// that key only, with forwarding disabled, and any command the peer asked for is ignored.
// Folded into this module (the Phase 89 planner, formerly src/host/ssh-forced-command.ts):
// recipe.ts is its only consumer, through planRecipe and ownedPart below, and a separate
// module here grew the Omp extension's static closure by one module (OMPR-05).

const SSH_FORCED_LINE = /^command="\S+ ssh-session --workspace /;
const SSH_FORCED_OPTIONS = "\",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ";
const SSH_KEY_LINE = /^([A-Za-z0-9][A-Za-z0-9._-]*) ([A-Za-z0-9+/]+={0,2})(?: ([^\r\n"]*))?$/;
// sshd hands the forced command to the login shell, so every word must be one the shell
// reads literally.
const SSH_AGENT_ARG = /^[\p{L}\p{N}_/.,:=@%+-]+$/u;
const SSH_ABSOLUTE_PATH = /^\/[\p{L}\p{N}_/.,:=@%+-]*$/u;
// The forced line's file recorded by receipts written before the home-relative
// file path: under the old ".ssh" home that file was "authorized_keys"; under the
// current "." home it is ".ssh/authorized_keys". It still uninstalls against the
// current path; any other recorded path is drifted.
const LEGACY_SSH_FILE = "authorized_keys";

// True when a receipt path records the forced line's file: exactly the recipe's
// file, or the legacy alias of the migrated ".ssh/authorized_keys". Both the
// forced uninstall (which entry is the line's) and the settings uninstall (which
// entry is not the line's) use this one predicate, so a legacy entry is never
// mistaken for the settings companion (and vice versa).
export function isSshForcedPath(path: string, recipeFile: string): boolean {
  return path === recipeFile || (path === LEGACY_SSH_FILE && recipeFile === ".ssh/authorized_keys");
}

type SshForcedRecipe = {
  readonly kind: "ssh-forced-command";
  readonly file: string;
  readonly command: string;
  readonly workspace: string;
  readonly agent: readonly string[];
  readonly keyLine: string;
  readonly retiredSettings?: JsonMergeShape;
};

function sshKeyId(keyLine: string): string {
  const match = SSH_KEY_LINE.exec(keyLine);
  const keyType = match?.[1];
  const blob = match?.[2];
  if (keyType === undefined || blob === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return keyType + " " + blob;
}

function sshForcedLine(recipe: SshForcedRecipe): { readonly line: string; readonly keyId: string; readonly agent: string } {
  if (
    !SSH_ABSOLUTE_PATH.test(recipe.command) ||
    !SSH_ABSOLUTE_PATH.test(recipe.workspace) ||
    recipe.workspace.length > 1024
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  // The agent's first word is the resolved absolute path (the installer resolves the
  // table's bare name through PATH before planning, exactly as it threads the
  // workspace and key line): a bare name in the sustained line would re-resolve
  // through the session PATH to an ungranted wrapper, so planning refuses it.
  const agentHead = recipe.agent[0];
  if (
    agentHead === undefined ||
    !isAbsolute(agentHead) ||
    recipe.agent.length === 0 ||
    recipe.agent.length > 32 ||
    recipe.agent.some((arg) => !SSH_AGENT_ARG.test(arg))
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const keyId = sshKeyId(recipe.keyLine);
  const line = `command="${recipe.command} ssh-session --workspace ${recipe.workspace} -- ${recipe.agent.join(" ")}${SSH_FORCED_OPTIONS}${recipe.keyLine}`;
  return { line, keyId, agent: agentHead };
}

function sshLineKeyId(line: string): string | null {
  let rest = line;
  if (rest.startsWith("command=\"")) {
    const close = rest.indexOf("\",");
    if (close === -1) {
      return null;
    }
    const after = rest.slice(close + 2);
    const space = after.indexOf(" ");
    if (space === -1) {
      return null;
    }
    rest = after.slice(space + 1);
  } else {
    const space = rest.indexOf(" ");
    if (space === -1) {
      return null;
    }
    if (rest.slice(0, space).includes("=")) {
      rest = rest.slice(space + 1);
    }
  }
  const match = SSH_KEY_LINE.exec(rest);
  const keyType = match?.[1];
  const blob = match?.[2];
  return keyType === undefined || blob === undefined ? null : keyType + " " + blob;
}

interface SshLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function sshLines(content: string): SshLine[] {
  const out: SshLine[] = [];
  let start = 0;
  for (let index = 0; index !== content.length; index += 1) {
    if (content[index] === "\n") {
      out.push({ text: stripCr(content.slice(start, index)), start, end: index });
      start = index + 1;
    }
  }
  if (start !== content.length) {
    out.push({ text: stripCr(content.slice(start)), start, end: content.length });
  }
  return out;
}

function planSshForcedInstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const file = requireRelPath(recipe.file);
  const rendered = sshForcedLine(recipe);
  const desiredHash = sha256Text(rendered.line);
  const current = currentOf(state, file);
  // A legacy receipt records the forced line under the old ".ssh" home
  // ("authorized_keys"); at the new home that same file is the recipe's file.
  const prior = state.receipt.find(
    (entry) => entry.kind === "ssh-forced-command" && isSshForcedPath(entry.path, file),
  );
  const lines = current === null ? [] : sshLines(current);
  // sshd takes the first line that holds the key, whatever its options and spacing, so any non-comment line carrying the
  // blob as a field counts: a false match only refuses.
  const blob = rendered.keyId.slice(rendered.keyId.indexOf(" ") + 1);
  const matches = lines.filter(({ text }) => !text.trimStart().startsWith("#") && text.split(/[ \t]+/).includes(blob));
  if (matches.length > 1) {
    throw new HostRefusal("foreign-content");
  }
  // With no line for this key, the line the receipt owns (another key's) is replaced, so a rotated-out key keeps no access.
  const owned = matches[0] ?? (prior === undefined ? undefined : lines.find(({ text }) => sha256Text(text) === prior.ownedSha256));
  if (owned !== undefined && current !== null) {
    if (owned.text === rendered.line) {
      if (prior !== undefined && prior.ownedSha256 === desiredHash) {
        return { changes: [noopChange(file, current)], entries: [{ ...prior, path: file }] };
      }
      throw new HostRefusal("foreign-content");
    }
    if (prior === undefined || prior.ownedSha256 !== sha256Text(owned.text)) {
      throw new HostRefusal("foreign-content");
    }
    const after = current.slice(0, owned.start) + rendered.line + current.slice(owned.end);
    return {
      changes: [writeChange(file, current, after)],
      entries: [
        makeEntry("ssh-forced-command", file, current, after, { ownedSha256: desiredHash, agent: rendered.agent, ...entryFlags(prior) }),
      ],
    };
  }
  const eol = current === null ? "\n" : detectEol(current);
  const body = rendered.line + eol;
  const flags: { -readonly [K in keyof ReceiptEntry]?: ReceiptEntry[K] } = {};
  let after: string;
  if (current === null) {
    after = body;
    flags.createdFile = true;
    const dirs = missingDirsFor([file], state.dirs);
    if (dirs.length > 0) {
      flags.createdDirs = dirs;
    }
  } else if (current === "" || current.endsWith("\n")) {
    after = current + body;
  } else {
    after = current + eol + body;
    flags.separatorAdded = true;
  }
  return {
    changes: [writeChange(file, current, after)],
    entries: [makeEntry("ssh-forced-command", file, current, after, { ownedSha256: desiredHash, agent: rendered.agent, ...flags })],
  };
}

// The composite install: the forced line, plus the removal of a settings companion an
// earlier release recorded in this receipt. Only the forced line stays receipted.
function planSshInstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const forced = planSshForcedInstall(recipe, state);
  if (recipe.retiredSettings === undefined) {
    return forced;
  }
  const retired = planJsonUninstallCore(recipe.retiredSettings, state, "ssh-forced-command", requireRelPath(recipe.file));
  return { changes: [...forced.changes, ...retired.changes], entries: forced.entries };
}

function planSshForcedUninstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const recipeFile = requireRelPath(recipe.file);
  const entry = state.receipt.find(
    (candidate) => candidate.kind === "ssh-forced-command" && candidate.path === recipeFile,
  );
  // A receipt written before the settings companion holds one ssh entry (the
  // forced line's, possibly under the old .ssh home); with both entries the
  // forced line's is the one that is not the settings companion's file. It is
  // located by the exact path first, otherwise by being the sole ssh entry
  // that is not the companion's: any ssh entry left whose recorded path is
  // neither is drifted, never a silent no-op.
  const sshEntries = state.receipt.filter((candidate) => candidate.kind === "ssh-forced-command");
  const settingsFile = recipe.retiredSettings === undefined ? undefined : requireRelPath(recipe.retiredSettings.file);
  const forcedCandidates = sshEntries.filter((candidate) => settingsFile === undefined || candidate.path !== settingsFile);
  const locatedEntry = entry ?? (forcedCandidates.length === 1 ? forcedCandidates[0] : undefined);
  if (locatedEntry === undefined) {
    if (forcedCandidates.length === 0) {
      return { changes: [], entries: [] };
    }
    throw new HostRefusal("drifted");
  }
  if (locatedEntry.ownedSha256 === undefined) {
    throw new HostRefusal("drifted");
  }
  const entryRef = locatedEntry;
  if (!isSshForcedPath(entryRef.path, recipeFile)) {
    throw new HostRefusal("drifted");
  }
  // Legacy receipts store "authorized_keys" relative to the old ".ssh" home; under the
  // new home that file is ".ssh/authorized_keys" (recipe.file). The effective file is the
  // recipe's file, falling back to the entry's own path only when PlanState (built from
  // receipt paths) holds the legacy path instead.
  let file = recipeFile;
  if (!state.files.has(file) && state.files.has(entryRef.path)) {
    file = entryRef.path;
  }
  const current = currentOf(state, file);
  if (current === null) {
    return { changes: [noopChange(file, null), ...dirCleanup([entryRef], new Set(), state)], entries: [] };
  }
  const located = sshLines(current).find((candidate) => sha256Text(candidate.text) === entryRef.ownedSha256);
  if (located === undefined) {
    throw new HostRefusal("drifted");
  }
  let tail = current.slice(located.end);
  if (tail.startsWith("\r\n")) {
    tail = tail.slice(2);
  } else if (tail.startsWith("\n")) {
    tail = tail.slice(1);
  }
  let head = current.slice(0, located.start);
  // A line appended after Realm's needs the separator: without it the two foreign lines join.
  if (entryRef.separatorAdded === true && tail === "") {
    if (head.endsWith("\r\n")) {
      head = head.slice(0, -2);
    } else if (head.endsWith("\n")) {
      head = head.slice(0, -1);
    }
  }
  const after = head + tail;
  if (entryRef.createdFile === true && after === "") {
    return { changes: [removeFileChange(file, current), ...dirCleanup([entryRef], new Set([file]), state)], entries: [] };
  }
  return { changes: [writeChange(file, current, after), ...dirCleanup([entryRef], new Set(), state)], entries: [] };
}

// The composite uninstall: each owned entry is removed by its own planner core; a
// receipt without a settings companion uninstalls the forced line alone.
function planSshUninstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const forced = planSshForcedUninstall(recipe, state);
  if (recipe.retiredSettings === undefined) {
    return forced;
  }
  const settings = planJsonUninstallCore(recipe.retiredSettings, state, "ssh-forced-command", requireRelPath(recipe.file));
  return { changes: [...forced.changes, ...settings.changes], entries: [] };
}

function ownedSshForcedPart(recipe: SshForcedRecipe, content: string): { readonly parsed: boolean; readonly sha256: string | null } {
  const rendered = sshForcedLine(recipe);
  for (const candidate of sshLines(content)) {
    if (SSH_FORCED_LINE.test(candidate.text) && sshLineKeyId(candidate.text) === rendered.keyId) {
      return { parsed: true, sha256: sha256Text(candidate.text) };
    }
  }
  return { parsed: true, sha256: null };
}
// ---- Entry points -------------------------------------------------------------------

// Every relative file path the plan may read: the recipe's own files plus everything the receipt owns.
export function recipeTargetPaths(
  recipe: InstallRecipe,
  operation: HostOperationKind,
  bundle: readonly BundleFile[],
  receipt: readonly ReceiptEntry[],
): readonly string[] {
  const paths = new Set<string>(receipt.map((entry) => requireRelPath(entry.path)));
  if (recipe.kind === "bundle-copy") {
    if (operation === "install") {
      for (const path of bundleTargets(recipe, bundle)) {
        paths.add(path);
      }
    }
  } else if (recipe.kind === "ssh-forced-command") {
    // Always include the ssh recipe's files so PlanState is built from the new
    // home-relative paths even on uninstall (the ssh file moved from
    // ".ssh/authorized_keys" under the old ".ssh" home to ".ssh/authorized_keys"
    // under "." — legacy entries need the new path).
    paths.add(requireRelPath(recipe.file));
  } else if (operation === "install") {
    paths.add(requireRelPath(recipe.file));
  }
  return [...paths].sort();
}

// The directories whose listing an uninstall needs: every directory a receipt marks as created.
export function receiptDirPaths(receipt: readonly ReceiptEntry[]): readonly string[] {
  return mergeDirs(receipt.flatMap((entry) => entry.createdDirs ?? [])).map((segments) => segments.join("/"));
}

export function planRecipe(recipe: InstallRecipe, state: PlanState): RecipePlan {
  const install = state.operation === "install";
  switch (recipe.kind) {
    case "json-merge":
      return install ? planJsonInstall(recipe, state) : planJsonUninstall(recipe, state);
    case "text-block":
      return install ? planTextInstall(recipe, state) : planTextUninstall(recipe, state);
    case "toml-table":
      return install ? planTomlTableInstall(recipe, state) : planTomlTableUninstall(recipe, state);
    case "yaml-map":
      return install ? planYamlMapInstall(recipe, state) : planYamlMapUninstall(recipe, state);
    case "bundle-copy":
      return install ? planBundleInstall(recipe, state) : planBundleUninstall(state);
    case "ssh-forced-command":
      return install ? planSshInstall(recipe, state) : planSshUninstall(recipe, state);
  }
}

// The part of `content` a receipt entry owns, hashed. json-merge: the canonical value at the key path. text-block: the text
// between the markers. toml-table: the table text. yaml-map: the canonical parsed entry. bundle-copy: the whole file. `parsed` is false when the content cannot be parsed (not a JSON object, or a
// broken marker layout); `sha256` is null when it parsed but the owned part is absent. Used by status against the receipt.
export function ownedPart(recipe: InstallRecipe, content: string, ownedSha256?: string): { readonly parsed: boolean; readonly sha256: string | null } {
  try {
    if (recipe.kind === "bundle-copy") {
      return { parsed: true, sha256: sha256Text(content) };
    }
    if (recipe.kind === "toml-table") {
      return ownedTomlTablePart(recipe, content);
    }
    if (recipe.kind === "yaml-map") {
      return ownedYamlMapPart(recipe, content);
    }
    if (recipe.kind === "text-block") {
      const location = locateBlock(content);
      return { parsed: true, sha256: location === null ? null : sha256Text(location.text) };
    }
    if (recipe.kind === "ssh-forced-command") {
      if (ownedSha256 === undefined) {
        return ownedSshForcedPart(recipe, content);
      }
      if (sshLines(content).some((c) => sha256Text(c.text) === ownedSha256)) {
        return { parsed: true, sha256: ownedSha256 };
      }
      // The settings companion entry verifies by its canonical json-merge value, like
      // a json-merge entry; non-JSON content (the authorized_keys file) simply has no
      // such value.
      if (recipe.retiredSettings !== undefined) {
        try {
          const found = lookup(parseJsonObject(content), recipe.retiredSettings.keyPath);
          if (found.found && sha256Text(canonicalJson(found.value)) === ownedSha256) {
            return { parsed: true, sha256: ownedSha256 };
          }
        } catch {
          // Not a JSON object: no settings value here.
        }
      }
      return { parsed: true, sha256: null };
    }
    const found = lookup(parseJsonObject(content), recipe.keyPath);
    return { parsed: true, sha256: found.found ? sha256Text(canonicalJson(found.value)) : null };
  } catch {
    return { parsed: false, sha256: null };
  }
}
