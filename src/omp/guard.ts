// The Omp tool_call guard (OMP-05; P5-D6; OMPX-03 backstop) and the managed timers it shares with the plugin. Split from
// src/omp/plugin.ts, which re-exports guardHostToolCall and GUARDED_HOST_TOOLS.

import { makeRealmError, RealmError } from "../core/errors.js";
import type { MutationDenyCode } from "../core/policy.js";
import type { DaemonStatus } from "../daemon/client.js";
import type { PolicyMode } from "../contract/validate.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { backstopVerdict, BOOT_BOUNDS, isLinkLostCode, type ResolvedBoot } from "../host/boot.js";
import { modeOf, setHostMode, type HostToolSet } from "./host-tools.js";
import type { ActiveSession, HostToolVerdict } from "./plugin.js";
import { paintRefusal, paintStatusRead } from "./status-render.js";
import {
  isPluginToolAllowed,
  PASS_THROUGH_HOST_TOOLS,
  REALM_BASH_NAME,
  REALM_CHECKPOINT_CREATE_NAME,
  REALM_CHECKPOINT_RESTORE_NAME,
  REALM_EDIT_NAME,
  REALM_ROLLBACK_NAME,
  REALM_WRITE_NAME,
} from "./tools.js";

// The guarded host-tool name: Omp's built-in edit. The Realm edit is registered as realm_edit, so the built-in keeps its own
// name and input: fail-closed removes it, and this guard refuses a call that still reaches it.
export const GUARDED_HOST_TOOLS: readonly string[] = Object.freeze(["edit"]);

// The Realm tools the daemon decides, or that write Realm state. The guard reads the status for them, so the host tool set
// follows the mode, and never early-passes them. bash is here: the Realm bash runs in the realm, except under advisory.
const DAEMON_DECIDED_TOOLS: readonly string[] = Object.freeze([
  REALM_WRITE_NAME,
  REALM_EDIT_NAME,
  REALM_BASH_NAME,
  REALM_ROLLBACK_NAME,
  REALM_CHECKPOINT_CREATE_NAME,
  REALM_CHECKPOINT_RESTORE_NAME,
]);

// The catalogue code of a failed call. A failure that is not a RealmError reads as a daemon that did not answer, as refusalOf does.
export function codeOfError(error: unknown): string {
  return error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE";
}

// Reports a loss of the client the session holds. A failure from a client the session no longer holds is ignored, so a stale
// failure never tears down a newer link.
export function reportLinkLoss(session: ActiveSession, code: string, isCurrent: () => boolean): void {
  if (session.onLinkLost !== null && isLinkLostCode(code) && isCurrent()) {
    session.onLinkLost(code);
  }
}

// ---- Managed timers ----------------------------------------------------------
// Every timer the plugin arms goes through these two helpers, so the session can clear them all.
// onExpiry runs when the timer fires; onEnd runs when the session ends first, so a pending wait
// settles instead of hanging after shutdown.

export function armTimer(session: ActiveSession, ms: number, onExpiry: () => void, onEnd: () => void): unknown {
  const handle: unknown = session.ctx.setTimeout(() => {
    session.timers.delete(handle);
    onExpiry();
  }, ms);
  session.timers.set(handle, onEnd);
  return handle;
}

// Clears a timer whose wait has settled. A handle already fired or cleared is not in the map, so
// it is never cleared twice.
export function disarmTimer(session: ActiveSession, handle: unknown): void {
  if (session.timers.delete(handle)) {
    session.ctx.clearTimer(handle);
  }
}

// ---- tool_call guard (OMP-05; P5-D6; OMPX-03 backstop) ----------------------
// Residual risk (OQ-P5-02): the block holds inside the extension pipeline. The tool_call hook
// returns { block: true } and the host fails closed on error or timeout. Any host path that
// bypasses the extension pipeline (launch-time tool flags, SDK sessions, or a host that ignores the
// hook) is NOT covered by this guard and must not be claimed as covered. Required mode is the
// fail-closed policy mode (the default); advisory mode, set explicitly in the policy file, warns and lets the call through.
//
// The read-only Realm tools, the read-only built-ins and the agent-control tools (yield, task) pass the guard. read, list,
// exec and status reach the daemon, whose dispatcher waits out connecting and runs the mutation gate. The Realm write, realm_edit,
// rollback, the checkpoint writers and bash read the status here (to keep the host tool set in step); the daemon decides each call.
//
// Omp's built-in edit is the mutation check. It reads the daemon status: the state decides, and the mode decides a non-active
// state (advisory warns, fail-closed blocks). It mirrors decideMutation (src/core/policy.ts) and the gate outcomes of
// src/lifecycle/mutation-gate.ts; the mirror adds no rule of its own. Every other host tool reads the status too and is
// decided by the mode it reports: fail-closed refuses it, advisory passes it. The backstop (OMPX-03) refuses every other
// tool name in fail-closed mode and while no mode is known, with the catalogue code POLICY_DENIED. Removal is the primary
// control: Omp refuses a removed tool before this hook runs.
//
// The state comes from a daemon status read bounded by the guardStatusBudgetMs bound. When the status cannot be read, a guarded call
// (edit) is refused in every mode (CR-01): the advisory allowance needs a reachable daemon, which an unreadable status does not
// confirm. The Realm write, checkpoint_create and checkpoint_restore are refused under advisory and otherwise reach the daemon, which decides them. Any other host tool
// whose status cannot be read is refused, because its mode is unconfirmed.

export async function guardHostToolCall(
  toolName: unknown,
  session: ActiveSession | null,
  tools: HostToolSet,
  bounds: ResolvedBoot = BOOT_BOUNDS,
): Promise<HostToolVerdict | undefined> {
  if (typeof toolName !== "string") {
    // A call the guard cannot classify is refused, never waved through (LOW-01).
    return backstopVerdict(toolName, null, PASS_THROUGH_HOST_TOOLS);
  }
  if (isPluginToolAllowed(toolName, tools.plugins)) {
    // An allowed plugin tool is out of the realm by the operator's choice (P107): the guard neither reads the daemon nor refuses it.
    return undefined;
  }
  if (session === null) {
    if (GUARDED_HOST_TOOLS.includes(toolName)) {
      return { block: true, reason: "realm not started" };
    }
    return backstopVerdict(toolName, null, PASS_THROUGH_HOST_TOOLS);
  }
  if (session.sandboxOff) {
    // The operator switched the sandbox off (P105): host tools run natively. The Realm tools that share a built-in's name still reach
    // callDaemon, which refuses them with REALM_SANDBOX_OFF, so nothing is mistaken for a sandboxed write.
    return undefined;
  }
  if (PASS_THROUGH_HOST_TOOLS.includes(toolName) && !DAEMON_DECIDED_TOOLS.includes(toolName)) {
    return undefined;
  }
  // Any other host tool is decided by the mode the daemon reports now, so the status is read here, not taken from an earlier read.
  const client = session.client;
  // The session can move to another client while this guard awaits (a retry, a reattach or a shutdown). Any verdict built on
  // the earlier client is stale, so a moved session refuses the call with REALM_NOT_ACTIVE instead.
  const moved = (): boolean => session.client !== client;
  const isCurrent = (): boolean => session.client === client;
  let status: DaemonStatus;
  try {
    status = await readStatus(session, bounds.guardStatusBudgetMs);
  } catch (error: unknown) {
    if (moved()) {
      return { block: true, reason: "REALM_NOT_ACTIVE" };
    }
    try {
      await reassertLastMode(session, isCurrent);
    } catch {
      if (!moved()) {
        paintRefusal(session, "POLICY_DENIED");
      }
      return { block: true, reason: "POLICY_DENIED" };
    }
    if (moved()) {
      return { block: true, reason: "REALM_NOT_ACTIVE" };
    }
    if (client !== null) {
      paintRefusal(session, codeOfError(error));
    }
    reportLinkLoss(session, codeOfError(error), isCurrent);
    if (DAEMON_DECIDED_TOOLS.includes(toolName) && session.mode !== "advisory") {
      // Fail-closed never hides these Realm tools, so the daemon decides them. With no client the daemon call is refused there (B2).
      return undefined;
    }
    if (DAEMON_DECIDED_TOOLS.includes(toolName) || GUARDED_HOST_TOOLS.includes(toolName)) {
      // Advisory is the exception: its allowance needs a reachable daemon, which an unreadable status does not confirm.
      return unreadableVerdict(error);
    }
    return { block: true, reason: "POLICY_DENIED" };
  }
  if (moved()) {
    return { block: true, reason: "REALM_NOT_ACTIVE" };
  }
  try {
    await setHostMode(tools, modeOf(status), isCurrent);
  } catch {
    // Verdict reason stays bare POLICY_DENIED (fails closed, terminal).
    if (!moved()) {
      paintRefusal(session, "POLICY_DENIED");
    }
    return { block: true, reason: "POLICY_DENIED" };
  }
  // setHostMode resolves without a change when its turn comes after the session moved, so the check runs again here.
  if (moved()) {
    return { block: true, reason: "REALM_NOT_ACTIVE" };
  }
  // The mode is published only once the tool set has taken it (P16 b): a refused change leaves the last published mode in place.
  session.mode = status.mode;
  paintStatusRead(session, status.snapshot);
  if (DAEMON_DECIDED_TOOLS.includes(toolName)) {
    return undefined;
  }
  if (GUARDED_HOST_TOOLS.includes(toolName)) {
    const verdict = stateVerdict(session, status.mode, status.snapshot.state);
    if (verdict !== undefined) {
      return verdict;
    }
  }
  // Fail-closed refuses a tool outside the allowlist, edit included, even with an active realm. Advisory passes it.
  return status.mode === "advisory" ? undefined : { block: true, reason: "POLICY_DENIED" };
}

// The realm cannot be read, so it counts as disconnected. The tool set still follows the last published mode, so a drift is
// restored (P16 c). The Realm write is never hidden (B9).
export function reassertLastMode(session: ActiveSession, isCurrent: () => boolean): Promise<void> {
  if (session.mode === null) {
    return Promise.resolve();
  }
  return setHostMode(session.tools, session.mode, isCurrent);
}

// One status read under a managed timer. The timer expiry rejects with TOOL_TIMEOUT, so a hung
// daemon can never hold the host's tool call. Session shutdown rejects with REALM_NOT_ACTIVE, so an
// in-flight read never outlives its session.
export function readStatus(session: ActiveSession, budgetMs: number): Promise<DaemonStatus> {
  const client = session.client;
  if (client === null) {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }
  return new Promise<DaemonStatus>((resolve, reject) => {
    const timer = armTimer(
      session,
      budgetMs,
      () => {
        reject(makeRealmError("TOOL_TIMEOUT"));
      },
      () => {
        reject(makeRealmError("REALM_NOT_ACTIVE"));
      },
    );
    Promise.resolve()
      .then(() => client.status())
      .then(
        (value) => {
          disarmTimer(session, timer);
          resolve(value);
        },
        (error: unknown) => {
          disarmTimer(session, timer);
          reject(error instanceof Error ? error : makeRealmError("REALM_NOT_ACTIVE"));
        },
      );
  });
}

function unreadableVerdict(error: unknown): HostToolVerdict {
  const code = error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE";
  return { block: true, reason: code };
}

function stateVerdict(
  session: ActiveSession,
  mode: PolicyMode,
  state: StateSnapshot["state"],
): HostToolVerdict | undefined {
  if (state === "active") {
    return undefined;
  }
  if (mode === "advisory") {
    session.ctx.ui.notify(`realm is ${state}; the write proceeds under advisory policy`);
    return undefined;
  }
  return { block: true, reason: denyCodeFor(state) };
}

function denyCodeFor(state: Exclude<StateSnapshot["state"], "active">): MutationDenyCode {
  switch (state) {
    case "unbound":
      return "REALM_UNBOUND";
    case "stopping":
      return "REALM_STOPPING";
    case "connecting":
    case "error":
      return "REALM_NOT_ACTIVE";
  }
}
