// Clean-room verification sandboxes (Realm 20, E14, SPE-51412). One call builds a one-shot, ephemeral sandbox from a
// checkpoint or a git ref of the bound workspace, runs one verification command in it, tears it down, and returns the
// self-verifying receipt of src/core/clean-room-receipt.ts.
//
// The service owns the order and the guarantees, and nothing about how a sandbox is made: every effect arrives through
// CleanRoomPorts, so the guarantees are testable against fakes and the daemon (src/daemon/clean-room-host.ts) supplies the
// real ports.
//  - Cap. The room reserves one slot in the daemon's one admission ledger (a bound request evicts a warm slot first, and at
//    the cap the typed capacity refusal of that ledger is the answer). The reservation is released only after teardown.
//  - Isolation. The room is opened under CLEAN_ROOM_ISOLATION: egress denied, no git credentials, no host secrets. The port
//    must honour it and answers with the isolation derived from the policy it actually applied; any other answer ends the
//    call before the command runs, and the receipt carries the derived value, never a constant.
//  - Gate and comparison. A `gate` request accepts only a git ref (a checkpoint carries untracked and ignored builder state);
//    a `builder` claim is compared with the clean room's own result and the comparison is part of the receipt.
//  - Workspace. The room is built from a copy; the bound workspace is only read (git archive) or not touched at all.
//  - Teardown. The room and its copy are removed on success, on a failing or timed-out command and on a failed open. A
//    teardown that cannot be proven fails the call with CLEANUP_FAILED and issues no receipt; the cap slot stays held until
//    the sandbox is proven gone (the port marks it unproven).
//  - Audit. One admission line and one result line per call, in the bound workspace's audit file, before anything is built.

import { randomBytes } from "node:crypto";
import { RealmError, makeRealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import {
  CLEAN_ROOM_ISOLATION,
  issueCleanRoomReceipt,
  type CleanRoomBuilderClaim,
  type CleanRoomIsolation,
  type CleanRoomReceipt,
  type CleanRoomSourceEvidence,
} from "../core/clean-room-receipt.js";
import { isCleanRoomSource, type CleanRoomSource, type StagedCleanRoom } from "./clean-room-stage.js";

// The command bound. The exec path bounds one call at 30 s (the dispatcher's TOOL_CALL_TIMEOUT_MS), so a larger request is
// refused rather than silently cut.
const CLEAN_ROOM_MAX_TIMEOUT_MS = 30_000;
const CLEAN_ROOM_DEFAULT_TIMEOUT_MS = 25_000;
// The bounds of the other phases of one call.
const CLEAN_ROOM_STAGE_TIMEOUT_MS = 120_000;
const CLEAN_ROOM_OPEN_TIMEOUT_MS = 230_000;
const CLEAN_ROOM_CLOSE_TIMEOUT_MS = 75_000;
// A verification command is an argv: at most this many arguments of at most this many bytes each.
const CLEAN_ROOM_MAX_ARGS = 64;
const CLEAN_ROOM_MAX_ARG_BYTES = 4096;

export interface CleanRoomRequest {
  // The bound workspace's session id: whose audit file records the call, and whose checkpoints a checkpoint source names.
  readonly workspaceSessionId: string;
  readonly source: CleanRoomSource;
  readonly argv: readonly string[];
  readonly timeoutMs?: number;
  // Ref-only gate mode: a checkpoint source is refused.
  readonly gate?: boolean;
  // What the builder says the same command produced; the receipt records the comparison.
  readonly builder?: CleanRoomBuilderClaim;
}

// What the command left: its exit code and the bounded streams.
interface CleanRoomExecOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface CleanRoomPorts {
  readonly now: () => Date;
  readonly monotonicMs: () => number;
  // A fresh, unguessable id for one room: also its session id, so it is a safe id within the sandbox-name length.
  readonly newRoomId?: () => string;
  // Writes the audit admission line of the call (throws, and the call ends, when it cannot) and its result line.
  readonly auditBegin: () => void;
  readonly auditEnd: (outcome: "ok" | ErrorCode, receipt: CleanRoomReceipt | undefined) => void;
  // Reserves the room's cap slot. Throws the ledger's typed capacity refusal at the cap.
  readonly reserve: (roomId: string) => void;
  // Frees the reservation of a room whose sandbox was never opened.
  readonly release: (roomId: string) => void;
  readonly stage: (roomId: string, source: CleanRoomSource) => Promise<StagedCleanRoom>;
  readonly dispose: (staged: StagedCleanRoom) => Promise<void>;
  // Told when a stage that outlived its bound finished later and its copy could not be removed (the call has already ended, so
  // the failure cannot be reported to it; the startup sweep removes the residue). Absent, the failure is not reported.
  readonly lateDisposeFailed?: (roomId: string) => void;
  // Opens the room and answers with the isolation its applied policy proves; throws when that is not the required isolation.
  readonly open: (roomId: string, staged: StagedCleanRoom, isolation: CleanRoomIsolation) => Promise<CleanRoomIsolation>;
  readonly exec: (roomId: string, argv: readonly string[]) => Promise<CleanRoomExecOutcome>;
  // Destroys the sandbox and frees its cap slot. Throws when the destruction is not proven, after marking the slot unproven.
  readonly close: (roomId: string) => Promise<void>;
}

// A room id: `c` and 12 hex digits, so `realm-` plus the id fits the gateway's sandbox name bound.
function defaultRoomId(): string {
  return `c${randomBytes(6).toString("hex")}`;
}

function sourceEvidence(source: CleanRoomSource, staged: StagedCleanRoom): CleanRoomSourceEvidence {
  if (source.kind === "checkpoint") {
    return { kind: "checkpoint", id: source.id, digest: staged.digest };
  }
  // A ref source is pinned to the commit the stage resolved it to; a stage that reports none cannot back the receipt.
  if (staged.commit === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { kind: "ref", ref: source.ref, commit: staged.commit, digest: staged.digest };
}

// Compared as plain strings: a port's reply is not trusted to carry the literal values its type names.
type IsolationFacts = Readonly<Record<keyof CleanRoomIsolation, string>>;

function sameIsolation(a: IsolationFacts, b: IsolationFacts): boolean {
  return a.egress === b.egress && a.gitCredentials === b.gitCredentials && a.hostSecrets === b.hostSecrets;
}

const OUTPUT_DIGEST = /^[0-9a-f]{64}$/;

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

// Refuses a request that is not a verifiable one before anything is audited, reserved or built.
function checkCleanRoomRequest(request: CleanRoomRequest): number {
  const timeoutMs = request.timeoutMs ?? CLEAN_ROOM_DEFAULT_TIMEOUT_MS;
  if (
    !isCleanRoomSource(request.source) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > CLEAN_ROOM_MAX_TIMEOUT_MS ||
    request.argv.length < 1 ||
    request.argv.length > CLEAN_ROOM_MAX_ARGS ||
    request.argv.some((arg) => arg.includes("\0") || Buffer.byteLength(arg, "utf8") > CLEAN_ROOM_MAX_ARG_BYTES) ||
    request.argv[0] === "" ||
    (request.builder !== undefined &&
      (!Number.isSafeInteger(request.builder.exitCode) ||
        (request.builder.outputDigest !== undefined && !OUTPUT_DIGEST.test(request.builder.outputDigest))))
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (request.gate === true && request.source.kind !== "ref") {
    // A checkpoint is the builder's whole tree, so it cannot gate: only a commit's tracked content is pristine.
    throw makeRealmError("POLICY_DENIED");
  }
  return timeoutMs;
}

// Runs one clean-room verification and returns its receipt. See the module comment for the guarantees.
export async function runCleanRoom(ports: CleanRoomPorts, request: CleanRoomRequest): Promise<CleanRoomReceipt> {
  const timeoutMs = checkCleanRoomRequest(request);
  ports.auditBegin();
  let receipt: CleanRoomReceipt | undefined;
  let failure: Error | undefined;
  try {
    receipt = await build(ports, request, timeoutMs);
  } catch (error: unknown) {
    failure = error instanceof Error ? error : makeRealmError("SCHEMA_INVALID");
  }
  // The result line is written for every call that wrote an admission line, success or not.
  ports.auditEnd(failure === undefined ? "ok" : codeOf(failure), receipt);
  if (failure !== undefined) {
    throw failure;
  }
  if (receipt === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return receipt;
}

// A stage that outlives its bound is not cancelled: it may still finish and leave its copy. The call has failed and released its
// slot, so the copy is removed here when the stage settles (FF-K-6). A stage that rejects removed its own partial copy.
function disposeWhenStaged(ports: CleanRoomPorts, roomId: string, staging: Promise<StagedCleanRoom>): void {
  void staging.then(
    async (late) => {
      try {
        await ports.dispose(late);
      } catch {
        ports.lateDisposeFailed?.(roomId);
      }
    },
    () => undefined,
  );
}

async function build(ports: CleanRoomPorts, request: CleanRoomRequest, timeoutMs: number): Promise<CleanRoomReceipt> {
  const roomId = (ports.newRoomId ?? defaultRoomId)();
  ports.reserve(roomId);
  const startedAt = ports.now();
  const startedMs = ports.monotonicMs();
  let staged: StagedCleanRoom | undefined;
  let opened = false;
  let isolation: CleanRoomIsolation | undefined;
  let outcome: { readonly kind: "exited"; readonly result: CleanRoomExecOutcome } | { readonly kind: "timeout" } | undefined;
  let failure: Error | undefined;
  try {
    const staging = ports.stage(roomId, request.source);
    try {
      staged = await withTimeout(staging, CLEAN_ROOM_STAGE_TIMEOUT_MS, "TOOL_TIMEOUT");
    } catch (error: unknown) {
      disposeWhenStaged(ports, roomId, staging);
      throw error;
    }
    // The sandbox may exist as soon as open starts, so a failed or timed-out open is still torn down.
    opened = true;
    isolation = await withTimeout(ports.open(roomId, staged, CLEAN_ROOM_ISOLATION), CLEAN_ROOM_OPEN_TIMEOUT_MS, "TOOL_TIMEOUT");
    if (!sameIsolation(isolation, CLEAN_ROOM_ISOLATION)) {
      throw makeRealmError("POLICY_DENIED");
    }
    outcome = await runCommand(ports, roomId, request.argv, timeoutMs);
  } catch (error: unknown) {
    failure = error instanceof Error ? error : makeRealmError("SCHEMA_INVALID");
  }
  let teardownFailed = false;
  if (opened) {
    try {
      await withTimeout(ports.close(roomId), CLEAN_ROOM_CLOSE_TIMEOUT_MS, "TOOL_TIMEOUT");
    } catch {
      // The port has marked the slot unproven; the call reports CLEANUP_FAILED below, never a receipt.
      teardownFailed = true;
    }
  } else {
    ports.release(roomId);
  }
  if (staged !== undefined) {
    try {
      await ports.dispose(staged);
    } catch {
      teardownFailed = true;
    }
  }
  if (teardownFailed) {
    throw makeRealmError("CLEANUP_FAILED", failure === undefined ? undefined : codeOf(failure));
  }
  if (failure !== undefined) {
    throw failure;
  }
  if (outcome === undefined || staged === undefined || isolation === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const result = outcome.kind === "exited" ? outcome.result : undefined;
  return issueCleanRoomReceipt({
    workspaceSessionId: request.workspaceSessionId,
    roomId,
    source: sourceEvidence(request.source, staged),
    isolation,
    gate: request.gate === true,
    ...(request.builder === undefined ? {} : { builder: request.builder }),
    argv: request.argv,
    outcome: outcome.kind,
    exitCode: result?.exitCode ?? null,
    stdout: result?.stdout ?? "",
    stderr: result?.stderr ?? "",
    outputTruncated: result?.truncated ?? false,
    durationMs: Math.max(0, Math.round(ports.monotonicMs() - startedMs)),
    startedAt,
    finishedAt: ports.now(),
  });
}

// Runs the command under its bound. A command that outlives its bound is a timeout outcome (the room is torn down under it);
// any other failure of the exec path is the call's failure.
async function runCommand(
  ports: CleanRoomPorts,
  roomId: string,
  argv: readonly string[],
  timeoutMs: number,
): Promise<{ readonly kind: "exited"; readonly result: CleanRoomExecOutcome } | { readonly kind: "timeout" }> {
  try {
    return { kind: "exited", result: await withTimeout(ports.exec(roomId, argv), timeoutMs, "TOOL_TIMEOUT") };
  } catch (error: unknown) {
    if (error instanceof RealmError && error.code === "TOOL_TIMEOUT") {
      return { kind: "timeout" };
    }
    throw error;
  }
}
