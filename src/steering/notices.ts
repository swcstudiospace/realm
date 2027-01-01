// Live steering notices (v19.0, Phase 122, FAB-10..11). When a reconciliation landed edits in
// a file, every other live delta thread on the same project graph is told through Substrate's
// Live Session Steering (the steering_queue MCP tool). The client runs on the daemon side only
// and reuses the v15 Substrate bridge configuration: the endpoint, bearer token and explicit
// loopback acknowledgement are resolved by resolveSubstrateConfig at the entry edge, so this
// module reads no environment and adds no new outbound client. With no configuration it makes
// no network call and sends nothing.
//
// Delivery is best-effort: a failure is audited (outcome = the catalogue code), logged as
// degraded and never thrown into the write path, which does not await this module. Each
// (session, edit) pair is announced at most once, remembered under
// <stateDir>/steering/notified/<sessionId>.json (0700 directory, 0600 atomic files).

import { closeSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditEntryInput } from "../audit/log.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { callSubstrateTool, toolPayload, type SubstrateConfig } from "../knowledge/substrate.js";
import type { Logger } from "../observe/logger.js";
import { isSessionId, recordFileName } from "../session/paths.js";
import { listThreadEntries, type ThreadEntry } from "../session/thread-registry.js";

export interface SteeringQueueArgs {
  readonly target_session_id: string;
  readonly action: "annotate" | "redirect" | "pause";
  readonly priority: "low" | "normal" | "high";
  readonly body: string;
  readonly conflicts_with_active_plan: boolean;
  readonly idempotency_key: string;
}

export type SteeringTransport = (config: SubstrateConfig, args: SteeringQueueArgs) => Promise<void>;

export type SteeringAuditSink = (entry: AuditEntryInput & { readonly threadId?: string }) => void;

export interface SteeringDeps {
  readonly config?: SubstrateConfig;
  readonly audit: SteeringAuditSink;
  readonly logger?: Pick<Logger, "warn">;
  readonly transport?: SteeringTransport;
}

export interface ReconciliationNoticeInput {
  readonly stateDir: string;
  readonly graphId: string;
  readonly file: string;
  readonly editingThread: string;
  readonly summary: string;
  readonly editKey: string;
}

export interface NoticeDelivery {
  readonly targetThread: string;
  readonly targetSession: string;
  readonly editKey: string;
  readonly delivered: boolean;
  readonly code?: ErrorCode;
}

interface AnnouncedStore {
  readonly schema: 1;
  readonly sessionId: string;
  readonly editKeys: readonly string[];
}

const NOTICE_DIR = "steering";
const NOTIFIED_DIR = "notified";
const DIRECTORY_MODE = 0o700;
const ANNOUNCED_SCHEMA = 1;
const ANNOUNCED_FIELDS = "editKeys,schema,sessionId";
const ANNOUNCED_MAX_KEYS = 1024;
const BODY_MAX_CHARS = 4096;
const SUMMARY_MAX_CHARS = 500;
const EDIT_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

// The configuration is usable only when the bridge gave a loopback endpoint and its bearer: an
// unconfigured daemon sends nothing and makes no HTTP request.
function activeConfig(config: SubstrateConfig | undefined): SubstrateConfig | undefined {
  if (config === undefined || config.url.trim() === "" || config.token === undefined || config.token.trim() === "") {
    return undefined;
  }
  return config;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "INTERNAL_ERROR";
}

function oneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

function idempotencyKeyOf(editKey: string): string {
  if (!EDIT_KEY_PATTERN.test(editKey)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return editKey;
}

function announcedDirOf(stateDir: string): string {
  return join(stateDir, NOTICE_DIR, NOTIFIED_DIR);
}

function assertPrivateDirectory(dir: string): void {
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw makeRealmError("PATH_ESCAPE");
  }
  if ((stats.mode & 0o777) !== DIRECTORY_MODE) {
    throw makeRealmError("POLICY_DENIED");
  }
}

function readAnnounced(stateDir: string, sessionId: string): string[] {
  const dir = announcedDirOf(stateDir);
  if (!existsSync(dir)) {
    return [];
  }
  const opened = openCanonical(bindRoot(dir), recordFileName(sessionId));
  if (opened.status === "absent") {
    return [];
  }
  let text: string;
  try {
    text = readFileSync(opened.fd, "utf8");
  } finally {
    closeSync(opened.fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isRecord(parsed)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (Object.keys(parsed).sort().join(",") !== ANNOUNCED_FIELDS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { schema, sessionId: storedSession, editKeys } = parsed;
  if (
    schema !== ANNOUNCED_SCHEMA ||
    storedSession !== sessionId ||
    !Array.isArray(editKeys) ||
    editKeys.length > ANNOUNCED_MAX_KEYS
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const keys: string[] = [];
  for (const key of editKeys as readonly unknown[]) {
    if (typeof key !== "string" || !EDIT_KEY_PATTERN.test(key)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    keys.push(key);
  }
  return keys;
}

function markAnnounced(stateDir: string, sessionId: string, editKey: string): void {
  const keys = readAnnounced(stateDir, sessionId);
  if (keys.includes(editKey)) {
    return;
  }
  const dir = announcedDirOf(stateDir);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  assertPrivateDirectory(dir);
  const root = bindRoot(dir);
  const target = join(root.realPath, recordFileName(sessionId));
  const next = [...keys, editKey].slice(-ANNOUNCED_MAX_KEYS);
  const store: AnnouncedStore = { schema: ANNOUNCED_SCHEMA, sessionId, editKeys: next };
  atomicWriteFile(target, `${JSON.stringify(store, null, 2)}\n`, {
    expectedPriorSha256: observeSha256(target),
  });
}

// Sends one steering_queue call through the existing substrate MCP tool client and treats a
// tool-level error or a refused status as a catalogue failure. No response text is surfaced.
async function sendToSubstrate(config: SubstrateConfig, args: SteeringQueueArgs): Promise<void> {
  const result = await callSubstrateTool(config, "steering_queue", { ...args });
  if (isRecord(result) && result["isError"] === true) {
    throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  const payload = isRecord(result) ? toolPayload(result) : undefined;
  if (isRecord(payload)) {
    const status = payload["status"];
    if (status === "refused" || status === "misconfigured" || status === "not-configured") {
      throw makeRealmError("REALM_NOT_ACTIVE", "POLICY_DENIED");
    }
    if (status !== undefined && status !== "queued" && status !== "acknowledged") {
      throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
    }
  }
}

function auditNotice(
  deps: SteeringDeps,
  entry: { readonly sessionId: string; readonly threadId: string; readonly graphId: string; readonly file: string; readonly outcome: "ok" | ErrorCode },
): void {
  try {
    deps.audit({
      sessionId: entry.sessionId,
      tool: "thread.reconcile.notice",
      outcome: entry.outcome,
      path: entry.file,
      graphId: entry.graphId,
      threadId: entry.threadId,
    });
  } catch (error) {
    deps.logger?.warn("thread.reconcile.notice_audit_failed", { code: codeOf(error) });
  }
}

// Posts one steering notice per other live thread of the project graph. With no usable
// configuration nothing is sent. Delivery failures are audited and logged, never thrown.
export async function notifyReconciliation(deps: SteeringDeps, input: ReconciliationNoticeInput): Promise<NoticeDelivery[]> {
  const config = activeConfig(deps.config);
  if (config === undefined) {
    return [];
  }
  const deliveries: NoticeDelivery[] = [];
  let affected: ThreadEntry[];
  try {
    affected = listThreadEntries(input.stateDir).filter(
      (thread) => thread.graphId === input.graphId && thread.threadId !== input.editingThread && thread.state === "active",
    );
  } catch (error) {
    deps.logger?.warn("thread.reconcile.notice_derive_failed", { code: codeOf(error) });
    return [];
  }
  const body = oneLine(
    `Realm continuum: thread ${input.editingThread} reconciled ${input.file}: ${oneLine(input.summary, SUMMARY_MAX_CHARS)}`,
    BODY_MAX_CHARS,
  );
  const key = idempotencyKeyOf(input.editKey);
  const transport = deps.transport ?? sendToSubstrate;
  for (const thread of affected) {
    if (!isSessionId(thread.sessionId)) {
      deps.logger?.warn("thread.reconcile.notice_skipped", { code: "SCHEMA_INVALID" as ErrorCode });
      continue;
    }
    try {
      if (readAnnounced(input.stateDir, thread.sessionId).includes(key)) {
        continue;
      }
      markAnnounced(input.stateDir, thread.sessionId, key);
    } catch (error) {
      const code = codeOf(error);
      deps.logger?.warn("thread.reconcile.notice_state_failed", { sessionId: thread.sessionId, code });
      auditNotice(deps, { sessionId: thread.sessionId, threadId: input.editingThread, graphId: input.graphId, file: input.file, outcome: code });
      deliveries.push({ targetThread: thread.threadId, targetSession: thread.sessionId, editKey: key, delivered: false, code });
      continue;
    }
    try {
      await transport(config, {
        target_session_id: thread.sessionId,
        action: "annotate",
        priority: "normal",
        body,
        conflicts_with_active_plan: false,
        idempotency_key: key,
      });
      auditNotice(deps, {
        sessionId: thread.sessionId,
        threadId: input.editingThread,
        graphId: input.graphId,
        file: input.file,
        outcome: "ok",
      });
      deliveries.push({ targetThread: thread.threadId, targetSession: thread.sessionId, editKey: key, delivered: true });
    } catch (error) {
      const code = codeOf(error);
      deps.logger?.warn("thread.reconcile.notice_failed", { sessionId: thread.sessionId, code });
      auditNotice(deps, {
        sessionId: thread.sessionId,
        threadId: input.editingThread,
        graphId: input.graphId,
        file: input.file,
        outcome: code,
      });
      deliveries.push({ targetThread: thread.threadId, targetSession: thread.sessionId, editKey: key, delivered: false, code });
    }
  }
  return deliveries;
}
