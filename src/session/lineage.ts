// Checkpoint lineage (Realm 20 E8): the persisted DAG of one session's workspace snapshots. A node stands for a point in
// the workspace's history: a snapshot that was taken (boundary, create), a checkpoint that was adopted into the graph, or
// a restore. An edge is the parent relation. A restore never rewrites history: it appends a new child of the node it
// restored, so the graph only grows.
//
// The graph lives in `lineage.jsonl`, in the session's checkpoint directory beside the checkpoints it describes. The file
// is append-only and hash-chained: each line is one node in canonical JSON, carries the hash of the line before it
// (`prev`, the zero hash for the first) and its own hash over its canonical body, so editing, deleting, reordering or
// inserting a line breaks the chain at a named line. The hash proves self-consistency, not authorship: whoever can write
// the file can rewrite the whole chain, and a truncated tail still chains. A caller that must detect truncation pins the
// head hash (`verify({ expectedHead })`).
//
// The head is anchored outside the directory: every published node also writes an audit line carrying its chain hash
// (lineage-anchor.ts), and verify() reports a lineage that lacks the latest anchored node, or holds another hash at its seq,
// as an `anchor-mismatch`: a lineage that vanished or was cut back is a finding once one existed.
//
// A write publishes the whole new file: the old text plus one line goes to a temporary file in the same directory, is
// synced, then renamed over the file, and the directory is synced. A failure before the rename leaves the old file whole,
// so no torn line and no partial node ever exists. The write holds the session lock of the checkpoint library
// (checkpoint-lock.ts), so it never interleaves with a snapshot or restore of another process.
//
// A node carries the content digest of its checkpoint: the sha256 of the checkpoint's manifest.json, which is the
// content identity of the copy (checkpoint.ts). verify() recomputes it from the disk. A checkpoint that is gone from the
// disk (evicted by a quota) is reported as unavailable, not as a failure, because its node stays valid history. A
// checkpoint id that was created again gets a newer node, and only the latest node of a checkpoint id is compared with
// the disk. The digest covers the manifest, not the copied tree; the tree is checked against the manifest when it is
// restored.
//
// Rotation. A file that would pass its size bound is not refused: it is archived whole as `lineage.archive-<last seq>.jsonl`
// beside it (published atomically, kept, never deleted by Realm), and the live file starts again with a `continuation` node,
// whose seq follows the archived head and whose `prev` is the archived head's chain hash, so the hash chain runs across the
// files. The continuation carries the archived head's checkpoint id and content digest and is the root of the new segment;
// the node that triggered the rotation is its child. The live file alone is queried and extended; verify() also checks that
// the archive named by the continuation exists, verifies as a chain and ends at the hash the continuation names. Both nodes
// are anchored in the audit chain.
//
// Sync node:fs calls only: every operation is a few small reads and writes, with no async boundary to bound.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { errnoOf } from "../fs/canonicalize.js";
import { type ErrorCode, makeRealmError, RealmError } from "../core/errors.js";
import { acquireSessionLock, releaseSessionLock } from "./checkpoint-lock.js";
import { anchorLineageNode, latestLineageAnchor } from "./lineage-anchor.js";
import { checkpointDirOf, checkpointSessionDirOf, isSessionId } from "./paths.js";

const LINEAGE_FILE = "lineage.jsonl";
const MANIFEST_FILE = "manifest.json";
const TEMP_PREFIX = ".lineage.tmp-";
const ARCHIVE_PREFIX = "lineage.archive-";
const LINEAGE_SCHEMA = 1;
const HASH_DOMAIN = "realm-lineage-record";
const GENESIS_PREV = "0".repeat(64);
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
// One lineage file stays under this size; a session that reaches it needs a new lineage, not a slower read.
const MAX_LINEAGE_BYTES = 16 * 1024 * 1024;
const MAX_PARENTS = 16;
const MAX_REPORTED_CYCLE_IDS = 8;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A node id is a checkpoint id (the safe set), the checkpoint id with a colon and the seq when the id was created again,
// or `restore:<seq>`. A colon is outside the checkpoint id set, so a node id never collides with another checkpoint's id.
const NODE_ID = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,127}:[0-9]{1,9}|[A-Za-z0-9][A-Za-z0-9_-]{0,127}|restore:[0-9]{1,9})$/;
const NODE_KEYS: readonly string[] = [
  "schema",
  "seq",
  "prev",
  "id",
  "kind",
  "checkpointId",
  "parents",
  "contentDigest",
  "phase",
  "label",
  "iteration",
  "receiptDigest",
  "createdAt",
  "hash",
];

// What a node records: a boundary snapshot (E2), a plain checkpoint create, a restore, a checkpoint that existed before
// the lineage did and was adopted as a root, or a committed Great Reset (E18): a reset node names the pre-reset snapshot
// it was taken from, carries the reset id as its label and the digest of the new binding receipt. A continuation node starts
// a new segment of a rotated lineage and stands for the archived head (see the module comment).
const LINEAGE_KINDS = ["boundary", "create", "restore", "adopted", "reset", "continuation"] as const;
export type LineageKind = (typeof LINEAGE_KINDS)[number];

export interface LineageNode {
  readonly schema: 1;
  // 1-based position in the chain. Parents always have a lower seq. In a rotated lineage the live file starts at the seq of its
  // continuation node, not at 1.
  readonly seq: number;
  // The hash of the previous line, or the zero hash for the first (a continuation node names the archived head's hash).
  readonly prev: string;
  readonly id: string;
  readonly kind: LineageKind;
  // The checkpoint directory whose content this node stands for. A restore node names the checkpoint it restored.
  readonly checkpointId: string;
  readonly parents: readonly string[];
  // sha256 of the checkpoint's manifest.json.
  readonly contentDigest: string;
  readonly phase?: string;
  readonly label?: string;
  // The explicit iteration key of a boundary: a loop that re-enters a phase under the same label names the attempt, so the
  // boundary is idempotent per (phase, label, iteration) and a new attempt takes a new snapshot.
  readonly iteration?: string;
  // The digest of the binding receipt (src/core/binding-receipt.ts) the loop held when the snapshot was taken.
  readonly receiptDigest?: string;
  readonly createdAt: string;
  readonly hash: string;
}

export interface LineageAddInput {
  readonly kind: LineageKind;
  readonly checkpointId: string;
  readonly contentDigest: string;
  // Omitted: the current head, or none for the first node. An explicit empty list adds a root.
  readonly parents?: readonly string[];
  readonly phase?: string;
  readonly label?: string;
  readonly iteration?: string;
  readonly receiptDigest?: string;
}

export interface LineageAddResult {
  readonly node: LineageNode;
  // A failure after the commit (the lock release, the directory sync): one entry, the stable code and the path.
  readonly warnings: readonly string[];
}

export type LineageIssueKind =
  | "malformed"
  | "bad-sequence"
  | "broken-chain"
  | "bad-hash"
  | "duplicate-id"
  | "dangling-parent"
  | "forward-parent"
  | "cycle"
  | "digest-mismatch"
  | "unreadable-checkpoint"
  | "head-mismatch"
  // The audit chain anchors a node the lineage lacks or holds with another hash (a vanished, truncated or replaced lineage).
  | "anchor-mismatch"
  // The archive a continuation node names is absent, does not verify as a chain, or ends at another hash.
  | "archive-mismatch";

export interface LineageIssue {
  readonly kind: LineageIssueKind;
  readonly seq?: number;
  readonly id?: string;
  // Printable ASCII naming the offending value (a parent id), never file content.
  readonly detail?: string;
}

export interface LineageVerification {
  readonly ok: boolean;
  readonly records: number;
  // The hash of the last record, or null for an empty lineage. A caller pins it to detect truncation.
  readonly head: string | null;
  readonly issues: readonly LineageIssue[];
  // Checkpoint ids whose directory or manifest is absent: evicted history, not a failure.
  readonly unavailable: readonly string[];
}

// The two filesystem effects of a publish. A test replaces them to fail a write part way.
export interface LineageIo {
  // Writes the whole content to a new file, syncs it and closes it. Throws if the file exists.
  readonly writeNew: (path: string, content: string) => void;
  readonly rename: (from: string, to: string) => void;
}

const nodeIo: LineageIo = {
  writeNew(path, content) {
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    try {
      const data = Buffer.from(content, "utf8");
      let written = 0;
      while (written < data.length) {
        written += writeSync(fd, data, written, data.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  rename: renameSync,
};

export interface LineageStoreOptions {
  readonly io?: LineageIo;
  readonly now?: () => Date;
  // The size at which the live file is rotated (default: 16 MiB). A test lowers it.
  readonly maxBytes?: number;
}

// Canonical JSON: keys sorted at every depth, no whitespace. The records hold only strings, integers, arrays and objects,
// so nothing else is serialised. A consumer recomputes a record's hash from its fields with this rule alone.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// A node without its hash: the body the hash covers.
type NodeBody = Omit<LineageNode, "hash">;

function hashOf(body: NodeBody): string {
  return createHash("sha256").update(canonicalJson({ domain: HASH_DOMAIN, record: body }), "utf8").digest("hex");
}

function bodyOf(node: LineageNode): NodeBody {
  return {
    schema: node.schema,
    seq: node.seq,
    prev: node.prev,
    id: node.id,
    kind: node.kind,
    checkpointId: node.checkpointId,
    parents: node.parents,
    contentDigest: node.contentDigest,
    ...(node.phase === undefined ? {} : { phase: node.phase }),
    ...(node.label === undefined ? {} : { label: node.label }),
    ...(node.iteration === undefined ? {} : { iteration: node.iteration }),
    ...(node.receiptDigest === undefined ? {} : { receiptDigest: node.receiptDigest }),
    createdAt: node.createdAt,
  };
}

// A string of at most 200 printable ASCII characters for an issue detail.
function printable(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, "?").slice(0, 200);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && isSessionId(value));
}

function optionalDigest(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && SHA256_HEX.test(value));
}

// One line read from disk is untrusted: every field is checked, and an unknown key makes it malformed.
function parseNode(line: string): LineageNode | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || !Object.keys(raw).every((key) => NODE_KEYS.includes(key))) {
    return undefined;
  }
  const { schema, seq, prev, id, kind, checkpointId, parents, contentDigest, phase, label, iteration, receiptDigest, createdAt, hash } =
    raw;
  if (
    schema !== LINEAGE_SCHEMA ||
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    typeof prev !== "string" ||
    !SHA256_HEX.test(prev) ||
    typeof id !== "string" ||
    !NODE_ID.test(id) ||
    typeof kind !== "string" ||
    !(LINEAGE_KINDS as readonly string[]).includes(kind) ||
    typeof checkpointId !== "string" ||
    !isSessionId(checkpointId) ||
    !Array.isArray(parents) ||
    parents.length > MAX_PARENTS ||
    !parents.every((parent: unknown) => typeof parent === "string" && NODE_ID.test(parent)) ||
    new Set(parents).size !== parents.length ||
    typeof contentDigest !== "string" ||
    !SHA256_HEX.test(contentDigest) ||
    !optionalId(phase) ||
    !optionalId(label) ||
    !optionalId(iteration) ||
    !optionalDigest(receiptDigest) ||
    typeof createdAt !== "string" ||
    !ISO_INSTANT.test(createdAt) ||
    typeof hash !== "string" ||
    !SHA256_HEX.test(hash)
  ) {
    return undefined;
  }
  return {
    schema: LINEAGE_SCHEMA,
    seq,
    prev,
    id,
    kind: kind as LineageKind,
    checkpointId,
    parents: parents as string[],
    contentDigest,
    ...(phase === undefined ? {} : { phase }),
    ...(label === undefined ? {} : { label }),
    ...(iteration === undefined ? {} : { iteration }),
    ...(receiptDigest === undefined ? {} : { receiptDigest }),
    createdAt,
    hash,
  };
}

interface Analysis {
  readonly nodes: readonly LineageNode[];
  readonly issues: readonly LineageIssue[];
}

// Reads the whole text of a lineage file as a chain and a graph, collecting every problem rather than stopping at the
// first. The chain checks (sequence, prev, hash) and the graph checks (duplicate ids, dangling or forward parents, cycles)
// are independent, so a rewritten chain with valid hashes is still caught by the graph checks.
function analyze(text: string): Analysis {
  const issues: LineageIssue[] = [];
  const nodes: LineageNode[] = [];
  const lines = text === "" ? [] : text.split("\n");
  if (lines.length > 0) {
    const last = lines.pop();
    if (last !== "") {
      // The file does not end in a newline: its last line was cut off.
      issues.push({ kind: "malformed", seq: lines.length + 1 });
    }
  }
  let expectedPrev: string | undefined = GENESIS_PREV;
  let firstSeq = 1;
  for (const [index, line] of lines.entries()) {
    const node = parseNode(line);
    if (index === 0 && node?.kind === "continuation") {
      // A rotated lineage: the live file starts at its continuation node, which names the archived head's hash.
      firstSeq = node.seq;
      expectedPrev = node.prev;
    }
    const seq = firstSeq + index;
    if (node === undefined) {
      issues.push({ kind: "malformed", seq });
      expectedPrev = undefined;
      continue;
    }
    if (node.kind === "continuation" && (index !== 0 || node.seq < 2)) {
      issues.push({ kind: "malformed", seq, id: node.id });
    }
    if (node.seq !== seq) {
      issues.push({ kind: "bad-sequence", seq, id: node.id });
    }
    if (expectedPrev !== undefined && node.prev !== expectedPrev) {
      issues.push({ kind: "broken-chain", seq, id: node.id });
    }
    if (hashOf(bodyOf(node)) !== node.hash) {
      issues.push({ kind: "bad-hash", seq, id: node.id });
    }
    expectedPrev = node.hash;
    nodes.push(node);
  }
  issues.push(...graphIssues(nodes));
  return { nodes, issues };
}

function graphIssues(nodes: readonly LineageNode[]): LineageIssue[] {
  const issues: LineageIssue[] = [];
  const positionOf = new Map<string, number>();
  for (const [position, node] of nodes.entries()) {
    if (positionOf.has(node.id)) {
      issues.push({ kind: "duplicate-id", seq: node.seq, id: node.id });
    } else {
      positionOf.set(node.id, position);
    }
  }
  const unresolved = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const [position, node] of nodes.entries()) {
    if (positionOf.get(node.id) !== position) {
      continue;
    }
    let pending = 0;
    for (const parent of node.parents) {
      const parentPosition = positionOf.get(parent);
      if (parentPosition === undefined) {
        issues.push({ kind: "dangling-parent", seq: node.seq, id: node.id, detail: printable(parent) });
        continue;
      }
      if (parentPosition >= position) {
        issues.push({ kind: "forward-parent", seq: node.seq, id: node.id, detail: printable(parent) });
      }
      pending += 1;
      children.set(parent, [...(children.get(parent) ?? []), node.id]);
    }
    unresolved.set(node.id, pending);
  }
  // Peel the nodes with no unresolved parent. What cannot be peeled lies on a cycle or below one.
  const ready = [...unresolved].filter(([, count]) => count === 0).map(([id]) => id);
  let peeled = 0;
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    peeled += 1;
    for (const child of children.get(id) ?? []) {
      const count = (unresolved.get(child) ?? 0) - 1;
      unresolved.set(child, count);
      if (count === 0) {
        ready.push(child);
      }
    }
  }
  if (peeled < unresolved.size) {
    const stuck = [...unresolved].filter(([, count]) => count > 0).map(([id]) => id);
    issues.push({ kind: "cycle", detail: printable(stuck.slice(0, MAX_REPORTED_CYCLE_IDS).join(",")) });
  }
  return issues;
}

// The in-memory graph of a lineage file that passed its chain and graph checks. Every list is in seq order, which is a
// topological order because a parent always precedes its child.
export class LineageGraph {
  readonly #nodes: readonly LineageNode[];
  readonly #byId = new Map<string, LineageNode>();
  readonly #children = new Map<string, LineageNode[]>();

  constructor(nodes: readonly LineageNode[]) {
    this.#nodes = nodes;
    for (const node of nodes) {
      this.#byId.set(node.id, node);
    }
    for (const node of nodes) {
      for (const parent of node.parents) {
        this.#children.set(parent, [...(this.#children.get(parent) ?? []), node]);
      }
    }
  }

  nodes(): readonly LineageNode[] {
    return this.#nodes;
  }

  head(): LineageNode | undefined {
    return this.#nodes[this.#nodes.length - 1];
  }

  get(id: string): LineageNode | undefined {
    return this.#byId.get(id);
  }

  #require(id: string): LineageNode {
    const node = this.#byId.get(id);
    if (node === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return node;
  }

  // The direct parents of a node.
  parents(id: string): readonly string[] {
    return this.#require(id).parents;
  }

  // Every node reachable by following parents, without the node itself.
  ancestors(id: string): readonly string[] {
    return this.#reach(id, (node) => node.parents.map((parent) => this.#byId.get(parent)));
  }

  // Every node that has the node as an ancestor, without the node itself.
  descendants(id: string): readonly string[] {
    return this.#reach(id, (node) => this.#children.get(node.id) ?? []);
  }

  #reach(id: string, next: (node: LineageNode) => readonly (LineageNode | undefined)[]): readonly string[] {
    const start = this.#require(id);
    const seen = new Map<string, LineageNode>();
    const stack: LineageNode[] = [start];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      for (const neighbour of next(node)) {
        if (neighbour !== undefined && neighbour.id !== start.id && !seen.has(neighbour.id)) {
          seen.set(neighbour.id, neighbour);
          stack.push(neighbour);
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.seq - b.seq).map((node) => node.id);
  }

  // The shortest chain of nodes from an ancestor `from` down to its descendant `to`, both included; among equal lengths
  // the one through the earliest children. Undefined when `to` is not a descendant of `from`. A node is its own path.
  path(from: string, to: string): readonly string[] | undefined {
    this.#require(from);
    this.#require(to);
    if (from === to) {
      return [from];
    }
    const via = new Map<string, string>();
    const queue: string[] = [from];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const id = queue[cursor];
      if (id === undefined) {
        break;
      }
      for (const child of this.#children.get(id) ?? []) {
        if (child.id === from || via.has(child.id)) {
          continue;
        }
        via.set(child.id, id);
        if (child.id === to) {
          const chain: string[] = [to];
          for (let step = via.get(to); step !== undefined; step = via.get(step)) {
            chain.unshift(step);
          }
          return chain;
        }
        queue.push(child.id);
      }
    }
    return undefined;
  }
}

// The content digest of a checkpoint: the sha256 of its manifest.json. Undefined when the checkpoint directory or its
// manifest is absent. Any other read failure is a typed refusal, so a checkpoint is never assumed gone.
export function checkpointContentDigest(stateDir: string, sessionId: string, checkpointId: string): string | undefined {
  const path = join(checkpointDirOf(stateDir, sessionId, checkpointId), MANIFEST_FILE);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      return undefined;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

// The lineage file of a session.
export function lineageFileOf(stateDir: string, sessionId: string): string {
  return join(checkpointSessionDirOf(stateDir, sessionId), LINEAGE_FILE);
}

// The archive of a rotated segment: `lineage.archive-<seq of its head>.jsonl`, beside the live file.
function archiveFileOf(sessionDir: string, headSeq: number): string {
  return join(sessionDir, `${ARCHIVE_PREFIX}${String(headSeq)}.jsonl`);
}

function asRealmError(error: unknown, fallback: ErrorCode): RealmError {
  return error instanceof RealmError ? error : makeRealmError(fallback);
}

// A failed cleanup of a failed operation becomes the cause of its error, so it never masks that error.
function withCleanupCause(error: unknown, cleanup: RealmError): RealmError {
  return makeRealmError(asRealmError(error, "WRITE_NOT_ATOMIC").code, cleanup.code);
}

// The latest node that stands for a checkpoint id: not a restore, whose checkpoint id only names what it restored.
function latestNodeOfCheckpoint(nodes: readonly LineageNode[], checkpointId: string): LineageNode | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node !== undefined && node.kind !== "restore" && node.checkpointId === checkpointId) {
      return node;
    }
  }
  return undefined;
}

export class LineageStore {
  readonly #stateDir: string;
  readonly #sessionId: string;
  readonly #sessionDir: string;
  readonly #file: string;
  readonly #io: LineageIo;
  readonly #now: () => Date;
  readonly #maxBytes: number;

  constructor(stateDir: string, sessionId: string, options: LineageStoreOptions = {}) {
    this.#stateDir = stateDir;
    this.#sessionId = sessionId;
    this.#sessionDir = checkpointSessionDirOf(stateDir, sessionId);
    this.#file = lineageFileOf(stateDir, sessionId);
    this.#io = options.io ?? nodeIo;
    this.#now = options.now ?? (() => new Date());
    this.#maxBytes = options.maxBytes ?? MAX_LINEAGE_BYTES;
  }

  // The file's text: empty when there is none. A symlink, a non-regular file, an oversized file or any other failure to
  // read is SCHEMA_INVALID.
  #readText(file: string = this.#file): string {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        return "";
      }
      throw makeRealmError("SCHEMA_INVALID");
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > this.#maxBytes) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return readFileSync(fd, "utf8");
    } catch (error) {
      throw asRealmError(error, "SCHEMA_INVALID");
    } finally {
      closeSync(fd);
    }
  }

  // The graph, refused with SCHEMA_INVALID when the file fails any chain or graph check: a lineage that does not verify
  // is never queried or extended.
  graph(): LineageGraph {
    const { nodes, issues } = analyze(this.#readText());
    if (issues.length > 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return new LineageGraph(nodes);
  }

  list(): readonly LineageNode[] {
    return this.graph().nodes();
  }

  head(): LineageNode | undefined {
    return this.graph().head();
  }

  get(id: string): LineageNode | undefined {
    return this.graph().get(id);
  }

  parents(id: string): readonly string[] {
    return this.graph().parents(id);
  }

  ancestors(id: string): readonly string[] {
    return this.graph().ancestors(id);
  }

  descendants(id: string): readonly string[] {
    return this.graph().descendants(id);
  }

  path(from: string, to: string): readonly string[] | undefined {
    return this.graph().path(from, to);
  }

  // The latest non-restore node of a checkpoint id: the node whose content digest the checkpoint on disk must match.
  nodeOfCheckpoint(checkpointId: string): LineageNode | undefined {
    return latestNodeOfCheckpoint(this.graph().nodes(), checkpointId);
  }

  // The latest boundary node of a phase, label and iteration, the key a boundary snapshot is idempotent on.
  findBoundary(phase: string, label: string | undefined, iteration: string | undefined): LineageNode | undefined {
    const nodes = this.graph().nodes();
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node?.kind === "boundary" && node.phase === phase && node.label === label && node.iteration === iteration) {
        return node;
      }
    }
    return undefined;
  }

  // The reset node of a Great Reset (E18), found by its label, the reset id: the key a resumed reset commit is idempotent on.
  findReset(label: string): LineageNode | undefined {
    return this.graph()
      .nodes()
      .find((node) => node.kind === "reset" && node.label === label);
  }

  // Appends one node. Under the session lock it reads the file, refuses one that does not verify, checks the parents
  // exist, and publishes the old text plus the new line whole. The id is the checkpoint id, or the checkpoint id with the
  // seq when a node already holds it, and `restore:<seq>` for a restore.
  add(input: LineageAddInput): LineageAddResult {
    this.#validate(input);
    try {
      mkdirSync(this.#sessionDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    } catch {
      throw makeRealmError("WRITE_NOT_ATOMIC");
    }
    const lockPath = acquireSessionLock(this.#sessionDir);
    let committed: { readonly node: LineageNode; readonly warnings: readonly string[] };
    try {
      committed = this.#appendLocked(input);
    } catch (error) {
      const release = releaseSessionLock(lockPath);
      throw release.ok ? asRealmError(error, "WRITE_NOT_ATOMIC") : withCleanupCause(error, release.error);
    }
    const release = releaseSessionLock(lockPath);
    const warnings = [...committed.warnings, ...anchorLineageNode(this.#stateDir, this.#sessionId, committed.node)];
    return {
      node: committed.node,
      warnings: release.ok ? warnings : [...warnings, `${release.error.code}: ${lockPath}`],
    };
  }

  #validate(input: LineageAddInput): void {
    const parents = input.parents ?? [];
    if (
      !(LINEAGE_KINDS as readonly string[]).includes(input.kind) ||
      input.kind === "continuation" ||
      !isSessionId(input.checkpointId) ||
      !SHA256_HEX.test(input.contentDigest) ||
      !optionalId(input.phase) ||
      !optionalId(input.label) ||
      !optionalId(input.iteration) ||
      !optionalDigest(input.receiptDigest) ||
      parents.length > MAX_PARENTS ||
      !parents.every((parent) => NODE_ID.test(parent)) ||
      new Set(parents).size !== parents.length
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }

  #appendLocked(input: LineageAddInput): { readonly node: LineageNode; readonly warnings: readonly string[] } {
    const text = this.#readText();
    const { nodes, issues } = analyze(text);
    if (issues.length > 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const graph = new LineageGraph(nodes);
    const head = graph.head();
    const parents = input.parents ?? (head === undefined ? [] : [head.id]);
    if (!parents.every((parent) => graph.get(parent) !== undefined)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const node = this.#nodeOf(input, (head?.seq ?? 0) + 1, head?.hash ?? GENESIS_PREV, parents, (id) => graph.get(id) !== undefined);
    const content = `${text}${canonicalJson(node)}\n`;
    if (head === undefined || Buffer.byteLength(content, "utf8") <= this.#maxBytes) {
      return { node, warnings: this.#publish(content, this.#file) };
    }
    return this.#rotate(text, head, input);
  }

  // The node an input becomes at a position of the chain. The id is the checkpoint id, or the checkpoint id with the seq when
  // `taken` says a node already holds it, and `restore:<seq>` for a restore.
  #nodeOf(
    input: LineageAddInput,
    seq: number,
    prev: string,
    parents: readonly string[],
    taken: (id: string) => boolean,
  ): LineageNode {
    let id = input.checkpointId;
    if (input.kind === "restore") {
      id = `restore:${String(seq)}`;
    } else if (taken(id)) {
      id = `${input.checkpointId}:${String(seq)}`;
    }
    const body: NodeBody = {
      schema: LINEAGE_SCHEMA,
      seq,
      prev,
      id,
      kind: input.kind,
      checkpointId: input.checkpointId,
      parents,
      contentDigest: input.contentDigest,
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.iteration === undefined ? {} : { iteration: input.iteration }),
      ...(input.receiptDigest === undefined ? {} : { receiptDigest: input.receiptDigest }),
      createdAt: this.#now().toISOString(),
    };
    return { ...body, hash: hashOf(body) };
  }

  // Rotates a full live file (see the module comment): the whole old text is published as the archive of its head, then the
  // live file is replaced by a continuation node and the new node. A crash between the two leaves the old file whole and the
  // archive of the same content, which the next rotation publishes again.
  #rotate(
    text: string,
    head: LineageNode,
    input: LineageAddInput,
  ): { readonly node: LineageNode; readonly warnings: readonly string[] } {
    const archiveWarnings = this.#publish(text, archiveFileOf(this.#sessionDir, head.seq));
    const continuationBody: NodeBody = {
      schema: LINEAGE_SCHEMA,
      seq: head.seq + 1,
      prev: head.hash,
      id: `continuation:${String(head.seq + 1)}`,
      kind: "continuation",
      checkpointId: head.checkpointId,
      parents: [],
      contentDigest: head.contentDigest,
      createdAt: this.#now().toISOString(),
    };
    const continuation: LineageNode = { ...continuationBody, hash: hashOf(continuationBody) };
    const node = this.#nodeOf(input, continuation.seq + 1, continuation.hash, [continuation.id], (id) => id === continuation.id);
    const warnings = this.#publish(`${canonicalJson(continuation)}\n${canonicalJson(node)}\n`, this.#file);
    return { node, warnings: [...archiveWarnings, ...warnings, ...anchorLineageNode(this.#stateDir, this.#sessionId, continuation)] };
  }

  // Writes the content to a temporary file and renames it over the target (the lineage file or an archive). Any failure
  // before the rename removes the temporary file, so the target is either the old one or the new one. A failed directory
  // sync after the rename is a warning: the new file is already published.
  #publish(content: string, target: string): readonly string[] {
    const temp = join(this.#sessionDir, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
    try {
      this.#io.writeNew(temp, content);
      this.#io.rename(temp, target);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        throw makeRealmError("WRITE_NOT_ATOMIC", "CLEANUP_FAILED");
      }
      throw asRealmError(error, "WRITE_NOT_ATOMIC");
    }
    return syncDirectory(this.#sessionDir);
  }

  // The checks that tie the live file to what lies outside it: the archive a continuation node names must exist, verify as a
  // chain and end at the hash the continuation records; and the newest node the audit chain anchored (lineage-anchor.ts) must
  // be in the live file with the hash it was anchored with, so a lineage that is gone or was cut back is a finding.
  #linkIssues(nodes: readonly LineageNode[]): LineageIssue[] {
    const issues: LineageIssue[] = [];
    const first = nodes[0];
    if (first?.kind === "continuation") {
      let linked: boolean;
      try {
        const archived = analyze(this.#readText(archiveFileOf(this.#sessionDir, first.seq - 1)));
        const archivedHead = archived.nodes[archived.nodes.length - 1];
        linked = archived.issues.length === 0 && archivedHead?.hash === first.prev && archivedHead.seq === first.seq - 1;
      } catch {
        // An archive that cannot be read is not linked: it is reported below as the issue it is.
        linked = false;
      }
      if (!linked) {
        issues.push({ kind: "archive-mismatch", seq: first.seq, id: first.id });
      }
    }
    const anchor = latestLineageAnchor(this.#stateDir, this.#sessionId);
    if (anchor !== undefined) {
      const last = nodes[nodes.length - 1];
      const anchored = nodes.find((node) => node.seq === anchor.seq);
      if (last === undefined || anchor.seq > last.seq || (anchor.seq >= (first?.seq ?? 1) && anchored?.hash !== anchor.hash)) {
        issues.push({ kind: "anchor-mismatch", seq: anchor.seq });
      }
    }
    return issues;
  }

  // Checks the whole lineage: the chain, the graph, and each checkpoint's manifest digest against the disk. Reports every
  // problem; it throws only when the file cannot be read at all. `expectedHead` is the head hash a caller pinned earlier
  // (the zero hash for an empty lineage), and a different head (a truncated or replaced tail) is a head-mismatch.
  verify(options: { readonly expectedHead?: string } = {}): LineageVerification {
    const { nodes, issues } = analyze(this.#readText());
    const found: LineageIssue[] = [...issues];
    const unavailable: string[] = [];
    for (const node of nodes) {
      if (node.kind === "restore" || latestNodeOfCheckpoint(nodes, node.checkpointId) !== node) {
        continue;
      }
      let digest: string | undefined;
      try {
        digest = checkpointContentDigest(this.#stateDir, this.#sessionId, node.checkpointId);
      } catch {
        found.push({ kind: "unreadable-checkpoint", seq: node.seq, id: node.id });
        continue;
      }
      if (digest === undefined) {
        unavailable.push(node.checkpointId);
      } else if (digest !== node.contentDigest) {
        found.push({ kind: "digest-mismatch", seq: node.seq, id: node.id });
      }
    }
    // A restore node stands for the content of the checkpoint it restored, so its digest must equal that node's.
    for (const node of nodes) {
      if (node.kind !== "restore") {
        continue;
      }
      const restored = latestNodeOfCheckpoint(
        nodes.filter((candidate) => candidate.seq < node.seq),
        node.checkpointId,
      );
      if (restored !== undefined && restored.contentDigest !== node.contentDigest) {
        found.push({ kind: "digest-mismatch", seq: node.seq, id: node.id });
      }
    }
    found.push(...this.#linkIssues(nodes));
    const head = nodes[nodes.length - 1]?.hash ?? null;
    if (options.expectedHead !== undefined && options.expectedHead !== (head ?? GENESIS_PREV)) {
      found.push({ kind: "head-mismatch" });
    }
    return { ok: found.length === 0, records: nodes.length, head, issues: found, unavailable };
  }
}

// Syncs the directory so the rename survives a crash. A failure is returned as a warning: the file is already published.
function syncDirectory(dir: string): readonly string[] {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch {
    return [`WRITE_NOT_ATOMIC: ${dir}`];
  }
  try {
    fsyncSync(fd);
    return [];
  } catch {
    return [`WRITE_NOT_ATOMIC: ${dir}`];
  } finally {
    closeSync(fd);
  }
}
