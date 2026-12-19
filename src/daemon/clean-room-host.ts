// The daemon's side of the clean-room verification sandbox (Realm 20, E14). The service of src/session/clean-room.ts decides
// the order and the guarantees; this module supplies its ports from what the daemon owns: the audit file of the bound
// workspace, the staged copy (src/session/clean-room-stage.ts) and the daemon's session machinery, reached through
// CleanRoomSeams so the room is admitted, run and torn down exactly as a session is, under a policy narrowed to the room's
// isolation. It reads no environment and holds no state.

import { appendAudit } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { deriveCleanRoomIsolation, type CleanRoomBuilderClaim, type CleanRoomIsolation, type CleanRoomReceipt } from "../core/clean-room-receipt.js";
import type { EventEmitter } from "../events/emitter.js";
import { emitCleanRoomCompleted, type CleanRoomFact } from "../events/lifecycle-events.js";
import { makeRealmError } from "../core/errors.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { bindRoot, isInsideRoot, type PinnedRoot } from "../fs/root.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { runCleanRoom, type CleanRoomPorts, type CleanRoomRequest } from "../session/clean-room.js";
import { CLEAN_ROOM_STAGE_DIR, isCleanRoomSource, removeStagedTree, stageCleanRoom, type GitArchiveRunner, type GitResolveRunner, type StageDeps } from "../session/clean-room-stage.js";
import { isCleanRoomSource, removeStagedTree, stageCleanRoom, type GitArchiveRunner, type StageDeps } from "../session/clean-room-stage.js";
import { CLEAN_ROOM_STAGE_DIR } from "../session/workspace-scan-rules.js";
import type { ToolOutcome } from "../tools/dispatch.js";
import { catalogueCode, type SessionEntry, type SessionRegistry } from "./sessions.js";
import type { AdmissionLedger } from "./admission.js";
import type { PodmanProbeResult } from "../runtime/podman-probe.js";
import { removeWorkspacePin } from "../session/workspace-pin.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { join } from "node:path";

// The policy a clean room's handle is built from: the daemon's policy narrowed to the isolation of the receipt contract.
// No egress rule (so the sandbox's network policy allows nothing), no confinement overlay (a merged overlay carries per-phase
// egress contracts that, once the daemon builds a handle from it, replace `egressAllow` in the rendered sandbox policy: FF-K-1),
// no git credential broker and no declared brokers (a broker is a host credential reachable from the sandbox), no credential
// allowlist, no shell form, no workspace-root list (the staged copy is the only workspace) and no warm pool or refresh of its
// own. The overlay and the brokers are dropped, not emptied: the keys are absent, so no phase contract is built for the room.
function cleanRoomPolicyOf(policy: Policy): Policy {
  const room: { -readonly [K in keyof Policy]: Policy[K] } = { ...policy };
  delete room.confinement;
  delete room.brokers;
  return {
    ...room,
    workspaceRoots: [],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    sessionRefresh: "off",
    gitCredentials: { enabled: false, source: "git-helper", hosts: [], repos: [], ttlSeconds: 300 },
    warmPool: { size: 0, maxAgeMs: policy.warmPool?.maxAgeMs ?? 300_000 },
  };
}

// What the daemon provides to run a room as a session. Each seam is the daemon's own closure over its ledger, registry and
// controller; none opens a socket or reads the environment.
interface CleanRoomSeams {
  // The seams name the room by its sandbox session id: the id the staged copy's path derives, as for any bound workspace.
  // Reserves the room's cap slot in the one admission ledger (the ledger evicts a warm slot first, then refuses at the cap).
  readonly reserve: (sessionId: string) => void;
  // Frees a reservation whose sandbox was never opened.
  readonly release: (sessionId: string) => void;
  // Probes the platform, builds the room's entry under `policy`, registers it and creates its sandbox on the staged copy.
  readonly admit: (sessionId: string, pinned: PinnedRoot, policy: Policy) => Promise<StateSnapshot>;
  // What the room's handle was actually built with, beyond its policy: whether a per-phase egress contract replaces the policy's
  // egress rules and whether anything is brokered. Absent when the room has no entry.
  readonly observe: (sessionId: string) => { readonly phaseEgress: boolean; readonly brokered: boolean } | undefined;
  // The workspaces of the sessions live now: none may contain the staging area (FF-K-7).
  readonly liveWorkspaces: () => readonly PinnedRoot[];
  // Runs one argv in the room through its own dispatcher.
  readonly exec: (sessionId: string, argv: readonly string[], correlationId: string) => Promise<ToolOutcome>;
  // Destroys the room's sandbox, removes its entry, its pin and its audit head, and frees its cap slot; throws (after marking
  // the slot unproven) when the destruction is not proven.
  readonly destroy: (sessionId: string) => Promise<void>;
}

// The daemon's pieces a room is run with.
export interface CleanRoomSeamSources {
  readonly stateDir: string;
  readonly ledger: AdmissionLedger;
  readonly registry: SessionRegistry;
  readonly probe: () => Promise<PodmanProbeResult>;
  readonly newEntry: (sessionId: string, pinned: PinnedRoot, policy: Policy) => SessionEntry;
  // The bookkeeping of a proven destroy (workspace entry, admission slot, registry entry, health loop, audit head).
  readonly discardSession: (sessionId: string, entry: SessionEntry) => void;
}

// Builds the seams over the daemon's own ledger, registry and session builder.
export function cleanRoomSeamsOver(source: CleanRoomSeamSources): CleanRoomSeams {
  const { ledger, registry } = source;
  return {
    reserve: (sessionId) => {
      ledger.reserve(sessionId);
    },
    release: (sessionId) => {
      ledger.release(sessionId);
    },
    admit: async (sessionId, pinned, policy) => {
      const ready = await source.probe();
      if (!ready.ok) {
        throw makeRealmError(ready.code);
      }
      const room = source.newEntry(sessionId, pinned, policy);
      registry.set(sessionId, room);
      return room.handle.controller.create(pinned.realPath);
    },
    observe: (sessionId) => {
      const handle = registry.get(sessionId)?.handle;
      return handle === undefined ? undefined : { phaseEgress: handle.egress !== undefined, brokered: handle.broker !== undefined };
    },
    liveWorkspaces: () => [...registry.values()].map((entry) => entry.pinned),
    exec: (sessionId, argv, correlationId) =>
      registry.get(sessionId)?.handle.dispatcher.call({ exec: { argv: [...argv] } }, { correlationId }) ?? Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    destroy: async (sessionId) => {
      const room = registry.get(sessionId);
      if (room === undefined) {
        ledger.release(sessionId);
        return;
      }
      try {
        await room.handle.controller.destroy();
      } catch (error: unknown) {
        ledger.markUnproven(sessionId);
        throw error;
      }
      source.discardSession(sessionId, room);
      removeWorkspacePin(source.stateDir, sessionId);
    },
  };
}

export interface CleanRoomHostDeps {
  readonly stateDir: string;
  readonly policy: Policy;
  // The configured workspace root, bound once: the staged copy lies inside it.
  readonly ceiling: PinnedRoot;
  // The bound workspace the room is requested for.
  readonly workspace: PinnedRoot;
  readonly workspaceSessionId: string;
  readonly archive: GitArchiveRunner;
  readonly resolve: GitResolveRunner;
  readonly clock: () => Date;
  readonly monotonicMs: () => number;
  readonly logger: Logger;
  // The events fabric's emitter (E19): the call's result is emitted as realm.cleanroom.completed, under the workspace's session.
  readonly events?: Pick<EventEmitter, "emit">;
  readonly seams: CleanRoomSeams;
}

// Reads the verify-clean frame: { selection, source, argv, timeoutMs? }. The channel has checked its shape; the values are
// checked here and again by the service.
function requestOf(params: unknown, workspaceSessionId: string): CleanRoomRequest {
  if (typeof params !== "object" || params === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const frame = params as Record<string, unknown>;
  const source = frame["source"];
  const argv = frame["argv"];
  const timeoutMs = frame["timeoutMs"];
  const gate = frame["gate"];
  const builder = builderClaimOf(frame["builder"]);
  if (
    !isCleanRoomSource(source) ||
    !Array.isArray(argv) ||
    !argv.every((arg): arg is string => typeof arg === "string") ||
    (timeoutMs !== undefined && typeof timeoutMs !== "number") ||
    (gate !== undefined && typeof gate !== "boolean") ||
    builder === "invalid"
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    workspaceSessionId,
    source,
    argv,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(gate === undefined ? {} : { gate }),
    ...(builder === undefined ? {} : { builder }),
  };
}

// The optional builder claim of the frame: absent, a valid claim, or "invalid" for any other shape.
function builderClaimOf(value: unknown): CleanRoomBuilderClaim | undefined | "invalid" {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "invalid";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  const exitCode = record["exitCode"];
  const outputDigest = record["outputDigest"];
  if (typeof exitCode !== "number" || (keys !== "exitCode" && keys !== "exitCode,outputDigest")) {
    return "invalid";
  }
  if (keys === "exitCode") {
    return { exitCode };
  }
  return typeof outputDigest === "string" ? { exitCode, outputDigest } : "invalid";
}

// Runs one verify-clean request and returns its receipt.
export async function runVerifyClean(deps: CleanRoomHostDeps, params: unknown): Promise<CleanRoomReceipt> {
  const request = requestOf(params, deps.workspaceSessionId);
  const correlationId = newCorrelationId();
  const roomPolicy = cleanRoomPolicyOf(deps.policy);
  const stageDeps: StageDeps = {
    stateDir: deps.stateDir,
    workspaceRoot: deps.ceiling.realPath,
    workspace: deps.workspace,
    workspaceSessionId: deps.workspaceSessionId,
    archive: deps.archive,
    resolve: deps.resolve,
    liveWorkspaces: deps.seams.liveWorkspaces,
  };
  // The room's sandbox session id: derived from the path of its staged copy, which is known before the copy exists.
  const sandboxIdOf = (roomId: string): string => sessionIdOfWorkspace(join(deps.ceiling.realPath, CLEAN_ROOM_STAGE_DIR, roomId));
  const ports: CleanRoomPorts = {
    now: deps.clock,
    monotonicMs: deps.monotonicMs,
    auditBegin: () => {
      appendAudit(deps.stateDir, { sessionId: deps.workspaceSessionId, tool: "verify.clean", outcome: "ok", phase: "admission", correlationId });
    },
    auditEnd: (outcome, receipt) => {
      appendAudit(deps.stateDir, {
        sessionId: deps.workspaceSessionId,
        tool: "verify.clean",
        outcome,
        phase: "result",
        correlationId,
        ...(receipt === undefined ? {} : { sha256: receipt.digest, bytes: receipt.outputBytes }),
      });
      if (deps.events !== undefined) {
        const fact: CleanRoomFact =
          receipt === undefined
            ? { workspaceSessionId: deps.workspaceSessionId, correlationId, outcome: "failed", code: outcome }
            : {
                workspaceSessionId: deps.workspaceSessionId,
                correlationId,
                outcome: receipt.outcome,
                roomId: receipt.roomId,
                exitCode: receipt.exitCode,
                durationMs: receipt.durationMs,
                receiptDigest: receipt.digest,
              };
        emitCleanRoomCompleted(deps.events, fact);
      }
    },
    reserve: (roomId) => {
      deps.seams.reserve(sandboxIdOf(roomId));
    },
    release: (roomId) => {
      deps.seams.release(sandboxIdOf(roomId));
    },
    stage: (roomId, source) => stageCleanRoom(stageDeps, roomId, source),
    dispose: (staged) => removeStagedTree(staged.dir),
    lateDisposeFailed: (roomId) => {
      deps.logger.warn("verify_clean.late_dispose_failed", { roomId });
    },
    open: async (roomId, staged, isolation): Promise<CleanRoomIsolation> => {
      const pinned = bindRoot(staged.dir);
      if (!isInsideRoot(deps.ceiling, pinned.realPath) || sessionIdOfWorkspace(pinned.realPath) !== sandboxIdOf(roomId)) {
        throw makeRealmError("POLICY_DENIED", "PATH_ESCAPE");
      }
      deps.logger.info("verify_clean.open", {
        roomId,
        egress: isolation.egress,
        gitCredentials: isolation.gitCredentials,
        hostSecrets: isolation.hostSecrets,
      });
      const snapshot = await deps.seams.admit(sandboxIdOf(roomId), pinned, roomPolicy);
      if (snapshot.state !== "active") {
        throw makeRealmError(catalogueCode(snapshot.reason) ?? "SCHEMA_INVALID");
      }
      // The receipt's isolation is derived from what the room was actually built with, never from what was intended: a room
      // whose applied policy or handle is not isolated ends here, before the command runs.
      const applied = deps.seams.observe(sandboxIdOf(roomId));
      const derived =
        applied === undefined
          ? undefined
          : deriveCleanRoomIsolation({
              egressRuleCount: roomPolicy.egressAllow.length,
              phaseEgressContract: applied.phaseEgress,
              gitCredentialsEnabled: roomPolicy.gitCredentials?.enabled === true,
              brokersLive: applied.brokered,
              credentialAllowCount: roomPolicy.credentialAllow.length,
            });
      if (derived === undefined) {
        throw makeRealmError("POLICY_DENIED");
      }
      return derived;
    },
    exec: async (roomId, argv) => {
      const outcome = await deps.seams.exec(sandboxIdOf(roomId), argv, correlationId);
      if (outcome.outcome === "refused") {
        throw makeRealmError(outcome.code, outcome.causeCode);
      }
      if (outcome.tool !== "exec") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return {
        exitCode: outcome.value.exitCode,
        stdout: outcome.value.stdout ?? "",
        stderr: outcome.value.stderr ?? "",
        truncated: outcome.value.truncated === true,
      };
    },
    close: (roomId) => deps.seams.destroy(sandboxIdOf(roomId)),
  };
  return runCleanRoom(ports, request);
}
