// Omp extension wiring (Phase 5, P5-D4 to P5-D6, P5-D8, P5-D14; daemon attach).
//
// The plugin composes, never constructs. It holds no lifecycle, policy, or runtime object: the
// daemon owns the sandbox, the policy, and the session, and this host attaches to it through the
// DaemonClient, and any refusal it carries, that RealmPluginOptions.attachDaemon resolves. src/omp/extension.ts is the edge that
// builds that client and the only module in the Omp wiring that reads the environment.
//
// The host surface and its evidence are recorded in docs/integration/omp.md:
//   - pi.on handles session_start, session_switch, session_shutdown and tool_call.
//   - session_switch keeps the attachment when its payload has no working directory.
//   - ctx.cwd selects the workspace; ctx.ui.setWidget paints the status in the additional-UI region
//     (ADR-0002, US-113): the under-bar ctx.ui.setStatus surface is never used after the merge.
//   - Managed timers are cleared by the host at shutdown and by the plugin when it ends the session.
//   - pi.registerCommand registers retry; pi.registerTool registers the ten Realm tools. When the
//     persisted toggle (bounds.enabled, ADR-0001) is off, the plugin registers 0 tools and paints 0 times.
//   - getAllTools/getActiveTools/setActiveTools maintain the fail-closed allowlist.
// bash remains on the allowlist and the tool_call backstop refuses it. Neither removal nor
// the hook covers every host path (OQ-P5-02). The host fails closed on hook errors or timeouts.
// One status item carries label, reason and time (P5-D5); changes are polled without a push channel.
// The daemon owns policy; the startup budget default (BOOT_BOUNDS.startupBudgetMs in src/host/boot.ts) mirrors its default. Bounded
// re-attach adds no handshake (O4). Every bound, code list, the sub-state table and the jitter function live in src/host/boot.ts.

import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { MutationDenyCode } from "../core/policy.js";
import type { DaemonClient, DaemonStatus } from "../daemon/client.js";
import { SentRequestError } from "../daemon/channel.js";
import type { PolicyMode } from "../contract/validate.js";
import type { StateSnapshot } from "../core/state-machine.js";
import {
  PASS_THROUGH_HOST_TOOLS,
  isPluginToolAllowed,
  REALM_WRITE_NAME,
  REALM_EDIT_NAME,
  REALM_ROLLBACK_NAME,
  REALM_CHECKPOINT_CREATE_NAME, REALM_CHECKPOINT_RESTORE_NAME,
  REALM_TOOL_NAMES,
  realmToolDefinitions,
  type DaemonCall,
  type HostToolDefinition,
} from "./tools.js";
import {
  BOOT_BOUNDS,
  backstopVerdict,
  equalJitterDelayMs,
  isLinkLostCode,
  isRetryableAttachCode,
  reattachTransitionAllowed,
  withRefusalCause,
  type BootLink,
  type ResolvedBoot,
} from "../host/boot.js";
import { hostToolSetOf, modeOf, setHostMode, type HostToolSet } from "./host-tools.js";
import { nowIso, notifyPaintTransition, paint, paintError, paintRefusal, paintSandboxOff, paintStatusRead, shownBySession } from "./status-render.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../core/lifecycle-contract.js";

// Status rendering lives in ./status-render.js (extracted to keep this module under the size
// ratchet); the names below stay importable from here, unchanged.
export { REALM_STATUS_KEY, REALM_WIDGET_KEY, PLUGIN_TOGGLE_WIDGET_KEY, renderRealmStatus, paintToggleOnce } from "./status-render.js";

// ---- Verified host surface (minimal structural reads) ----------------------
// Each interface names only members the plugin calls. A richer host object is
// assignable; the plugin never reads past these members.

// The Omp status UI: the additional-UI widget region (ADR-0002) plus notifications. The widget sink
// is an Omp-interface extension of the host-neutral HostStatusSink (src/host/types.ts keeps its
// two-method shape); setWidget signature (key, text) mirrors the host's documented region rendering
// (docs/integration/omp.md Q3) and is pinned by fake-host tests. There is deliberately no setStatus
// member here: the under-bar surface must never be reachable from this plugin after the merge.
export interface OmpStatusUi {
  setWidget(key: string, text: string | string[]): void;
  notify(message: string): void;
}

export interface OmpSessionContext {
  readonly cwd: string;
  readonly ui: OmpStatusUi;
  setTimeout(callback: () => void, ms: number): unknown;
  setInterval(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface HostToolCall {
  // The host boundary is untrusted; the guard checks the type at runtime (LOW-01).
  readonly toolName: unknown;
}

export interface HostToolVerdict {
  readonly block?: boolean;
  readonly reason?: string;
}

export interface RealmRetryCommand {
  readonly description: string;
  handler: () => Promise<string>;
}

export interface OmpExtensionApi {
  on(event: "session_start" | "session_switch", handler: (_event: unknown, ctx: OmpSessionContext) => void): void;
  on(event: "session_shutdown", handler: () => void): void;
  on(event: "tool_call", handler: (call: HostToolCall) => Promise<HostToolVerdict | undefined>): void;
  registerCommand(name: string, definition: RealmRetryCommand): void;
  // Omp tools (OMPX-02). A tool registered under a built-in's name takes that built-in's place (spike S1).
  registerTool(tool: HostToolDefinition): void;
  // The names Omp reports, and the allowlist setter used by fail-closed removal (OMPX-03; spike S2a).
  getAllTools(): readonly { readonly name: string }[];
  getActiveTools(): readonly string[];
  setActiveTools(names: string[]): Promise<void>;
}

// ---- Daemon status and plugin options --------------------------------------

// The attach result. refusal is the up error when the daemon answered but refused the realm (for example a Podman probe
// refusal). The client is adopted for tool calls either way; refusal is null when the up succeeded.
export interface DaemonAttach {
  readonly client: DaemonClient;
  readonly refusal: RealmError | null;
}

export interface RealmPluginOptions {
  // Resolves the daemon client bound to workspaceRoot: ensures a daemon answers, connects, and runs
  // the idempotent up. Rejects with a RealmError when the attach fails. A refused up that leaves a live daemon resolves with its
  // refusal, so the client is still adopted and the refusal is shown.
  readonly attachDaemon: (workspaceRoot: string) => Promise<DaemonAttach>;
  // Bounded re-attach after a dropped link (O4). Absent or disabled, the plugin attaches once and behaves as before. random must
  // return a value in [0, 1]; the extension edge passes Math.random. This is the one on/off switch the plugin reads; a caller that
  // holds a ResolvedBoot sets enabled from bounds.reattach.enabled.
  readonly reattach?: { readonly enabled: boolean; readonly random: () => number };
  // Lets the edge run an attach's first step one event-loop turn after the handler returns: the plugin hands it the start callback.
  // Absent, the attach starts in a microtask as before. The start refuses without attaching when the session ended or was superseded.
  readonly deferStart?: (start: () => void) => void;
  // The boot bounds (src/host/boot.ts): the startup budget, the guarded status read bound, the repaint interval and the re-attach
  // schedule. Absent, the plugin takes BOOT_BOUNDS.
  readonly bounds?: ResolvedBoot;
  // Called once per attach attempt that is not superseded, after its outcome is painted. A throw is routed to the notice surface.
  readonly onAttach?: (outcome: PluginAttachOutcome) => void;
  // Called once when a live session ends, after its timers are cleared and its client closed. A throw is routed to the notice surface.
  readonly onSessionEnd?: () => void;
  // Starts the registration in sandbox-off (P105): the edge sets it from REALM_OMP_SANDBOX=off or the marker file. Absent, the plugin
  // starts sandboxed, as before. A sandbox-off session attaches nothing and polls nothing until /realm-on or /realm-up.
  readonly startSandboxOff?: boolean;
  // Plugin tool patterns kept callable in fail-closed mode (P107). Absent, the MCP tools (`mcp__*`) only. The edge builds this from REALM_OMP_ALLOW_TOOLS.
  readonly pluginTools?: readonly string[];
  // Sends `down` for the workspace to the daemon (the /realm-down command). Rejects with the daemon's catalogue code. Absent, the
  // command refuses and the sandbox stays as it is. The plugin reads no socket itself: the edge builds this.
  readonly bringDown?: (workspaceRoot: string) => Promise<void>;
}

// What one settled attach reports: the state the daemon reported, or the catalogue code that failed it. Never a path or daemon text.
export type PluginAttachOutcome =
  | { readonly outcome: "attached"; readonly state: StateSnapshot["state"] }
  | { readonly outcome: "failed"; readonly code: string };

// A read-only view of what the plugin last painted. state is "unbound" before any paint; link is "off" while re-attach is
// disabled or no session is live; code is present only while the last paint carried a catalogue code.
export interface RealmPluginView {
  readonly state: StateSnapshot["state"];
  readonly mode: PolicyMode | null;
  readonly link: BootLink;
  readonly code?: string;
  // Present, and true, only while the session is in sandbox-off (P105).
  readonly sandboxOff?: true;
}

export interface RealmPluginHandle {
  readonly tools: HostToolSet;
  readonly view: () => RealmPluginView;
}

export interface ActiveSession {
  readonly ctx: OmpSessionContext;
  // The working directory this session attached for. A switch re-attaches only when the new context names another one.
  readonly attachedCwd: string;
  // The host tool set this plugin shares across sessions (see HostToolSet).
  readonly tools: HostToolSet;
  // True while the operator has switched the sandbox off for this session (P105): the guard passes host tools, the Realm tools
  // refuse with REALM_SANDBOX_OFF, and nothing talks to the daemon. Only /realm-off, /realm-down and the load-time opt-out set it.
  sandboxOff: boolean;
  // Live client, or null while the host is disconnected.
  client: DaemonClient | null;
  // Last mode successfully applied and read back for this session; null until the first success.
  mode: PolicyMode | null;
  // Managed timers armed and not yet cleared, each with the action that ends its wait at shutdown.
  // Shutdown clears every handle and runs its action, so no timer outlives the session.
  readonly timers: Map<unknown, () => void>;
  // The repaint poll, or null when none is armed.
  poll: { readonly handle: unknown } | null;
  // True while a repaint poll read is in flight, so a slow daemon never stacks reads.
  refreshing: boolean;
  // The error the poll last painted, with the stamp it carried. A repeat of the same error reuses the
  // stamp, so the repaint stays quiet until the transition really changes.
  errorStamp: { readonly code: string; readonly at: string } | null;
  // The refusal the last attach reported, with the state the daemon reported alongside it and the
  // sanitized catalogue cause the refusal carried, if any. It stays on screen while the daemon keeps
  // reporting that state; a status read that reports a different state replaces it. Null when none stands.
  refusal: { readonly code: string; readonly state: StateSnapshot["state"]; readonly causeCode: ErrorCode | undefined } | null;
  // The re-attach sub-state: "off" while re-attach is disabled, otherwise linked, reconnecting, attaching or failed (BootLink).
  link: BootLink;
  // Re-attach waits armed in the current streak. It resets on linked and on a user retry.
  reattachCount: number;
  // The pending re-attach wait, or null when none is armed.
  wait: { readonly handle: unknown } | null;
  // Reports a loss of the client this session holds. Null while re-attach is disabled.
  onLinkLost: ((code: string) => void) | null;
}

export const REALM_RETRY_COMMAND = "realm-retry";

// The heal command (Phase 94): command-only like retry, never a model tool.
const REALM_HEAL_COMMAND = "realm-heal";

// The sandbox-control commands (P104/P105): all command-only, none a model tool. /realm-down sends `down` and then enters sandbox-off;
// /realm-up re-ups the session and leaves it; /realm-off and /realm-on switch the sandbox off and on without the daemon sending down.
const REALM_DOWN_COMMAND = "realm-down";
const REALM_UP_COMMAND = "realm-up";
const REALM_OFF_COMMAND = "realm-off";
const REALM_ON_COMMAND = "realm-on";

// The Omp plugin toggle text line (SCR-OmpPluginToggle, AC-36/AC-37): exactly two states, text never
// position/color alone; switch target 48x28 px (WCAG 2.2 SC 2.5.8). The plugin never paints this line;
// it is host-rendered contract text under PLUGIN_TOGGLE_WIDGET_KEY. Only the on state is reachable from
// the plugin (bounds.enabled false returns before any handler exists, AC-37); the off line stays as-is.
export const PLUGIN_TOGGLE_TARGET = Object.freeze({ widthPx: 48, heightPx: 28 });
export function pluginToggleLine(enabled: boolean): string {
  return enabled ? `Realm plugin on — ${String(REALM_TOOL_NAMES.length)} tools registered` : "Realm plugin off — 0 tools registered, status hidden";
}

// The guarded host-tool name: edit. Since Phase 91 the Realm edit shares that name and, registered as an extension
// tool, replaces the built-in edit (spike S1), so a model edit call is the Realm edit: the guard below treats it like
// the Realm write (never hidden, daemon decides) once a session exists. This list therefore only bites on the
// no-session path, where an edit call is refused before any daemon exists. The Realm write likewise replaces the
// built-in write (spike S1), reaches the daemon in every state, and the daemon decides it
// (advisory: the write lands with its warning; fail-closed: refused). The names in PASS_THROUGH_HOST_TOOLS pass the guard; in
// fail-closed mode the backstop refuses every other tool name.
export const GUARDED_HOST_TOOLS: readonly string[] = Object.freeze(["edit"]);

// ---- Managed timers ----------------------------------------------------------
// Every timer the plugin arms goes through these two helpers, so the session can clear them all.
// onExpiry runs when the timer fires; onEnd runs when the session ends first, so a pending wait
// settles instead of hanging after shutdown.

function armTimer(session: ActiveSession, ms: number, onExpiry: () => void, onEnd: () => void): unknown {
  const handle: unknown = session.ctx.setTimeout(() => {
    session.timers.delete(handle);
    onExpiry();
  }, ms);
  session.timers.set(handle, onEnd);
  return handle;
}

// Clears a timer whose wait has settled. A handle already fired or cleared is not in the map, so
// it is never cleared twice.
function disarmTimer(session: ActiveSession, handle: unknown): void {
  if (session.timers.delete(handle)) {
    session.ctx.clearTimer(handle);
  }
}

// Moves the sub-state when the move is legal. An illegal move is refused, named in a notice, and applies nothing.
function moveLink(session: ActiveSession, to: BootLink): void {
  if (!reattachTransitionAllowed(session.link, to)) {
    session.ctx.ui.notify(`realm link transition ${session.link} -> ${to} rejected`);
    return;
  }
  session.link = to;
}

// Closes the session's client and forgets it. The daemon keeps its sandbox: closing only ends this host's link.
function releaseClient(session: ActiveSession): void {
  const client = session.client;
  session.client = null;
  client?.close();
}

// Cancels the pending re-attach wait, if one is armed.
function cancelWait(session: ActiveSession): void {
  if (session.wait !== null) {
    disarmTimer(session, session.wait.handle);
    session.wait = null;
  }
}

// The catalogue code of a failed call. A failure that is not a RealmError reads as a daemon that did not answer, as refusalOf does.
function codeOfError(error: unknown): string {
  return error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE";
}

// Reports a loss of the client the session holds. A failure from a client the session no longer holds is ignored, so a stale
// failure never tears down a newer link.
function reportLinkLoss(session: ActiveSession, code: string, isCurrent: () => boolean): void {
  if (session.onLinkLost !== null && isLinkLostCode(code) && isCurrent()) {
    session.onLinkLost(code);
  }
}

// Routes a failure raised outside any request to the notice surface, so it never ends as an unhandled rejection. Only the catalogue
// code is written.
function noticeFailure(session: ActiveSession, error: unknown): void {
  const code = error instanceof RealmError ? error.code : "unexpected error";
  try {
    session.ctx.ui.notify(`realm status update failed: ${code}`);
  } catch {
    // The notice surface itself failed, so the last resort is stderr. Only the catalogue code is written.
    process.stderr.write(`realm status update failed and its notice could not be shown: ${code}\n`);
  }
}

// Runs a task the handler does not wait for. Its own outcome paints the status, but a failure it raises (a status write that
// throws, for one) is routed to the notice surface, so it never ends as an unhandled rejection.
function runDetached(session: ActiveSession, work: Promise<unknown>): void {
  void work.catch((error: unknown) => {
    noticeFailure(session, error);
  });
}

// Runs a caller's callback. A throw is routed to the notice surface and changes nothing else: not the attach outcome, not what
// a shutdown releases.
function runCallback(session: ActiveSession, callback: () => void): void {
  try {
    callback();
  } catch (error: unknown) {
    noticeFailure(session, error);
  }
}

// The reply of a command that re-runs the attach path (retry, up, on) for one attach outcome. verb names the command in the text.
function describeRetry(outcome: AttachOutcome, verb = "retry"): string {
  if (outcome.outcome === "attached") {
    return `realm ${verb}: ${outcome.snapshot.state} (${outcome.snapshot.reason})`;
  }
  if (outcome.outcome === "failed") {
    return `realm ${verb} refused: ${withRefusalCause(outcome.code, outcome.causeCode)}`;
  }
  return `realm ${verb} superseded`;
}


// ---- Registration -----------------------------------------------------------

type AttachOutcome =
  | { readonly outcome: "attached"; readonly snapshot: StateSnapshot }
  | { readonly outcome: "failed"; readonly code: string; readonly causeCode: ErrorCode | undefined }
  | { readonly outcome: "superseded" };

// Registers the Realm tools, the retry command and the lifecycle handlers. Returns the host tool set this registration shares,
// so a host or a test can read what the plugin owes, and a read-only view of what it last painted.
// The persisted toggle (bounds.enabled, ADR-0001, default true) gates everything: when off the plugin
// registers 0 tools, 0 retry command, 0 lifecycle handlers, arms 0 timers, never calls attachDaemon
// and paints 0 times (NFR-S2, AC-37). Toggling never sends up/down and never touches the sandbox.
export function createRealmPlugin(pi: OmpExtensionApi, options: RealmPluginOptions): RealmPluginHandle {
  // The host tool set, shared by every session of this registration.
  const hostTools = hostToolSetOf(pi, options.pluginTools);
  // Every bound comes from src/host/boot.ts. The default is the Phase 21 BOOT_BOUNDS, so a plugin built without bounds behaves as before.
  const bounds = options.bounds ?? BOOT_BOUNDS;
  if (!bounds.enabled) {
    return {
      tools: hostTools,
      view: (): RealmPluginView => ({ state: "unbound", mode: null, link: "off" }),
    };
  }
  // The live session, or null after shutdown. A settle compares against it: an attach that ends
  // after shutdown, or after a newer attach started, releases its client and paints nothing.
  let live: ActiveSession | null = null;
  let attempt = 0;
  // Whether the sandbox is switched off (P105). It belongs to the registration, not to one session: the host tool set it restores is
  // shared by every session of the process, so a new session starts the way the last one left it. Only an explicit operator action
  // changes it (the load-time opt-out, /realm-off, /realm-down, /realm-on, /realm-up); a daemon failure or an external `realm down` never does.
  let sandboxOff = options.startSandboxOff === true;
  // The re-attach policy, or null while re-attach is off (the default). The plugin reads no environment: the edge passes the switch.
  const reattachOption = options.reattach;
  const reattach = reattachOption !== undefined && reattachOption.enabled ? { random: reattachOption.random } : null;

  // Ends the captured session. Every timer it armed is cleared and its wait settled, and the poll
  // is cleared, so the host runs no callback for an ended session. The client is closed, never taken
  // down: the daemon keeps the sandbox, and a host shutdown is only a detach of this host.
  const endSession = (): void => {
    const ended = live;
    live = null;
    if (ended === null) {
      return;
    }
    const armed = [...ended.timers];
    ended.timers.clear();
    for (const [handle, onEnd] of armed) {
      ended.ctx.clearTimer(handle);
      onEnd();
    }
    if (ended.poll !== null) {
      ended.ctx.clearTimer(ended.poll.handle);
      ended.poll = null;
    }
    if (ended.client !== null) {
      ended.client.close();
      ended.client = null;
    }
    if (options.onSessionEnd !== undefined) {
      runCallback(ended, options.onSessionEnd);
    }
  };

  // Reports one attach outcome to options.onAttach, after it is painted. An attempt that was superseded, or whose session has
  // ended, reports nothing.
  const reportAttach = (session: ActiveSession, outcome: AttachOutcome): void => {
    const onAttach = options.onAttach;
    if (onAttach === undefined || live !== session || outcome.outcome === "superseded") {
      return;
    }
    const reported: PluginAttachOutcome =
      outcome.outcome === "attached"
        ? { outcome: "attached", state: outcome.snapshot.state }
        : { outcome: "failed", code: outcome.code };
    runCallback(session, () => {
      onAttach(reported);
    });
  };

  // Runs the attach path for a session: ensure, connect, and read status under one budget.
  // The retry command calls this same path. Never rejects; every failure becomes an outcome.
  const attach = async (session: ActiveSession): Promise<AttachOutcome> => {
    attempt += 1;
    const mine = attempt;
    const isCurrent = (): boolean => live === session && attempt === mine;
    session.client?.close();
    session.client = null;
    session.refusal = null;
    const { ctx } = session;
    const previousError = reattach !== null ? session.errorStamp : null;
    paint(session, { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "connecting", reason: "connecting", lastTransitionAt: previousError?.at ?? nowIso() }, session.mode, false, previousError?.code);

    let rejectBudget: (reason: unknown) => void = () => undefined;
    const budget = new Promise<never>((_resolve, reject) => {
      rejectBudget = reject;
    });
    // Set once the budget runs out or the session ends. From then on this attempt starts no host tool change.
    let spent = false;
    const timer = armTimer(
      session,
      bounds.startupBudgetMs,
      () => {
        spent = true;
        rejectBudget(makeRealmError("STARTUP_BUDGET_EXCEEDED"));
      },
      () => {
        spent = true;
        rejectBudget(makeRealmError("REALM_NOT_ACTIVE"));
      },
    );
    // The attach and its first status read share one budget. A client is adopted once the daemon answers its status, even when
    // the host tool set refuses the mode that status reports: the refusal is painted and the last published mode stays (P16 b).
    // The host tool set follows the mode inside the same budget, and only while this attempt may still change it.
    const started = new Promise<void>((resolve) => {
      (options.deferStart ?? ((start) => { start(); }))(resolve);
    });
    const pending = started
      .then(() => {
        if (!isCurrent()) { throw makeRealmError("REALM_NOT_ACTIVE"); }
        return options.attachDaemon(ctx.cwd);
      })
      .then(async ({ client, refusal }) => {
        try {
          const status = await client.status();
          const mode = modeOf(status);
          let hostCode: "POLICY_DENIED" | null = null;
          let hostCauseCode: ErrorCode | undefined = undefined;
          try {
            await setHostMode(session.tools, mode, () => isCurrent() && !spent);
          } catch (error: unknown) {
            // The host set stays POLICY_DENIED (terminal, never auto-retried): only the cause
            // is carried, and only when the failure already holds a catalogue code distinct
            // from POLICY_DENIED itself (a setter timeout throws TOOL_TIMEOUT). Queue-full
            // and pure readback mismatches stay bare: no fitting catalogue cause exists.
            hostCode = "POLICY_DENIED";
            hostCauseCode =
              error instanceof RealmError
                ? (error.causeCode ?? (error.code !== "POLICY_DENIED" ? error.code : undefined))
                : undefined;
          }
          return { client, refusal, status, hostCode, hostCauseCode };
        } catch (error: unknown) {
          client.close();
          throw error;
        }
      });

    let attached: {
      readonly client: DaemonClient;
      readonly status: DaemonStatus;
      readonly refusal: RealmError | null;
      readonly hostCode: "POLICY_DENIED" | null;
      readonly hostCauseCode: ErrorCode | undefined;
    } | null = null;
    let code = "OPENSHELL_START_FAILED";
    let causeCode: ErrorCode | undefined = undefined;
    try {
      attached = await Promise.race([pending, budget]);
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        code = error.code;
        causeCode = error.causeCode;
      }
    }
    disarmTimer(session, timer);

    if (!isCurrent()) {
      // Ended or superseded: release whatever this attempt produces, late or not.
      void pending.then(({ client }) => { client.close(); }, () => undefined);
      return { outcome: "superseded" };
    }
    if (attached === null) {
      // The budget or the attach failed. A client that lands later is released, never adopted.
      void pending.then(({ client }) => { client.close(); }, () => undefined);
      paintRefusal(session, code);
      return { outcome: "failed", code, causeCode };
    }
    session.client = attached.client;
    session.refusal =
      attached.refusal === null
        ? null
        : { code: attached.refusal.code, state: attached.status.snapshot.state, causeCode: attached.refusal.causeCode };
    if (attached.hostCode === null) {
      session.mode = attached.status.mode;
      if (attached.refusal === null) {
        session.errorStamp = null;
        paint(session, attached.status.snapshot, session.mode, true);
      } else {
        session.errorStamp = null;
        paintRefusal(session, attached.refusal.code, true);
      }
    } else {
      paintRefusal(session, attached.hostCode);
    }
    // The daemon keeps its startup-reap notice for its lifetime; each attach shows it once.
    if (attached.status.notice !== undefined) {
      ctx.ui.notify(attached.status.notice);
    }
    if (attached.hostCode !== null) {
      return { outcome: "failed", code: attached.hostCode, causeCode: attached.hostCauseCode };
    }
    if (attached.refusal !== null) {
      return { outcome: "failed", code: attached.refusal.code, causeCode: attached.refusal.causeCode };
    }
    return { outcome: "attached", snapshot: attached.status.snapshot };
  };

  // Settles one re-attach attempt: its outcome decides the next sub-state. Nothing changes once the session has ended.
  const settleAttempt = (session: ActiveSession, outcome: AttachOutcome): void => {
    if (reattach === null || live !== session || outcome.outcome === "superseded") {
      return;
    }
    if (outcome.outcome === "attached") {
      session.reattachCount = 0;
      moveLink(session, "linked");
      return;
    }
    if (isRetryableAttachCode(outcome.code) && session.reattachCount < bounds.reattach.retryCap) {
      releaseClient(session);
      moveLink(session, "reconnecting");
      scheduleWait(session, outcome.code);
      return;
    }
    moveLink(session, "failed");
    session.ctx.ui.notify(`realm link failed (${withRefusalCause(outcome.code, outcome.causeCode)}); run /${REALM_RETRY_COMMAND} to try again`);
  };

  // Arms the next re-attach wait: one timer, one notice, and the connecting paint. Its expiry runs the attempt. Its end action only
  // clears the handle, so shutdown cancels the wait without attaching.
  const scheduleWait = (session: ActiveSession, code: string): void => {
    if (reattach === null) {
      return;
    }
    const attemptNo = session.reattachCount + 1;
    const delayMs = equalJitterDelayMs(attemptNo, bounds.reattach.baseDelayMs, bounds.reattach.capDelayMs, reattach.random);
    session.reattachCount = attemptNo;
    const handle = armTimer(
      session,
      delayMs,
      () => {
        session.wait = null;
        waitExpired(session, attemptNo);
      },
      () => {
        session.wait = null;
      },
    );
    session.wait = { handle };
    session.refusal = null;
    session.errorStamp = { code, at: session.errorStamp?.code === code ? session.errorStamp.at : nowIso() };
    const nextAt = new Date(Date.now() + delayMs).toISOString();
    session.ctx.ui.notify(
      `realm link lost (${code}); re-attach attempt ${String(attemptNo)} of ${String(bounds.reattach.retryCap)} at ${nextAt}`,
    );
    paint(session, { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "connecting", reason: "connecting", lastTransitionAt: session.errorStamp.at }, session.mode, false, code);
  };

  // A wait that expires attaches once, and only while it is the armed wait of a live session. Anything else has moved on.
  const waitExpired = (session: ActiveSession, expected: number): void => {
    if (live !== session || session.link !== "reconnecting" || session.reattachCount !== expected) {
      return;
    }
    moveLink(session, "attaching");
    runDetached(session, attachCycle(session));
  };

  // One re-attach attempt: the attach path, then its outcome sets the next sub-state.
  const attachCycle = async (session: ActiveSession): Promise<AttachOutcome> => {
    const outcome = await attach(session);
    settleAttempt(session, outcome);
    reportAttach(session, outcome);
    return outcome;
  };

  // The first attach of a session without re-attach, and a user retry without it: the attach path, then its outcome is reported.
  const attachAndReport = async (session: ActiveSession): Promise<AttachOutcome> => {
    const outcome = await attach(session);
    reportAttach(session, outcome);
    return outcome;
  };

  // A loss of the linked client: the client is released, the link waits, and one wait is armed. In any other sub-state, or with
  // no client held, the loss is already handled or the session is FAILED, so the signal changes nothing.
  const linkLost = (session: ActiveSession, code: string): void => {
    if (reattach === null || live !== session || session.link !== "linked" || session.client === null) {
      return;
    }
    releaseClient(session);
    moveLink(session, "reconnecting");
    scheduleWait(session, code);
  };

  // One repaint tick: reads the daemon status and paints any transition the tick finds. It paints
  // only for the client it read through; a client replaced or ended meanwhile paints nothing.
  const repaint = async (session: ActiveSession): Promise<void> => {
    const client = session.client;
    if (client === null || session.refreshing) {
      return;
    }
    const isCurrent = (): boolean => live === session && session.client === client;
    session.refreshing = true;
    try {
      let status: DaemonStatus;
      try {
        status = await readStatus(session, bounds.guardStatusBudgetMs);
      } catch (error: unknown) {
        if (!isCurrent()) {
          return;
        }
        const code = codeOfError(error);
        // A lost link is not painted as an error: the re-attach wait paints connecting once the mode is restored.
        const lost = session.link === "linked" && isLinkLostCode(code);
        if (!lost) {
          const at = session.errorStamp?.code === code ? session.errorStamp.at : nowIso();
          session.errorStamp = { code, at };
          paintError(session, code, at, false);
          // Poll-owned transition notice: exactly once per bucket change, silent on identical polls (dedup in helper).
          notifyPaintTransition(session);
        }
        try {
          await reassertLastMode(session, isCurrent);
        } catch {
          if (isCurrent()) {
            const denied = "POLICY_DENIED";
            const deniedAt = session.errorStamp?.code === denied ? session.errorStamp.at : nowIso();
            session.errorStamp = { code: denied, at: deniedAt };
            paintError(session, denied, deniedAt, false);
            // Poll-owned transition notice: exactly once per bucket change, silent on identical polls (dedup in helper).
            notifyPaintTransition(session);
          }
        }
        if (lost) {
          reportLinkLoss(session, code, isCurrent);
          // The re-attach wait above paints connecting (retrying bucket); notify its transition once, silent on repeats.
          notifyPaintTransition(session);
        }
        return;
      }
      if (!isCurrent()) {
        return;
      }
      // The poll moves the host tool set with the mode it reports, so a change does not wait for a guarded call.
      try {
        await setHostMode(session.tools, modeOf(status), isCurrent);
      } catch {
        if (isCurrent()) {
          const code = "POLICY_DENIED";
          const at = session.errorStamp?.code === code ? session.errorStamp.at : nowIso();
          session.errorStamp = { code, at };
          paintError(session, code, at, false);
          // Poll-owned transition notice: exactly once per bucket change, silent on identical polls (dedup in helper).
          notifyPaintTransition(session);
        }
        return;
      }
      if (!isCurrent()) {
        return;
      }
      session.mode = status.mode;
      paintStatusRead(session, status.snapshot);
      // Poll-owned transition notice: exactly once per bucket change, silent on identical polls (dedup in helper).
      notifyPaintTransition(session);
    } finally {
      session.refreshing = false;
    }
  };

  // Re-runs the attach path for a session and reports its outcome. A manual rebind starts clean: any stale adopted-after-refusal
  // client is released and the error stamp is reset, so the connecting paint carries no stale code and the old client terminates exactly
  // once. The in-flight attach refusal above stays untouched, as do the wait cancel and the
  // counter reset below. attach() would close the client itself; the release here only moves the
  // termination before the new attempt, and the stamp reset only clears what the new paints rewrite.
  const rebind = async (session: ActiveSession, verb: string): Promise<string> => {
    if (reattach === null) {
      releaseClient(session);
      session.errorStamp = null;
      return describeRetry(await attachAndReport(session), verb);
    }
    if (session.link === "attaching") {
      // An attach is already in flight, and a second one would race it. The move is refused and reported by moveLink.
      moveLink(session, "attaching");
      return `realm ${verb}: an attach is already in progress`;
    }
    releaseClient(session);
    session.errorStamp = null;
    cancelWait(session);
    session.reattachCount = 0;
    moveLink(session, "attaching");
    return describeRetry(await attachCycle(session), verb);
  };

  // Dispatcher-owned retry: the command re-runs the attach path and reports its outcome. A sandbox-off session has no attach to retry.
  const retryRealm = async (): Promise<string> => {
    const session = live;
    if (session === null) {
      return "realm not started";
    }
    if (session.sandboxOff) {
      return "realm sandbox is OFF; run /realm-on to use the realm";
    }
    return rebind(session, "retry");
  };

  // Arms the repaint poll of a session that has none.
  const armPoll = (session: ActiveSession): void => {
    session.poll = {
      handle: session.ctx.setInterval(() => {
        runDetached(session, repaint(session));
      }, bounds.statusPollMs),
    };
  };

  // Puts the session in sandbox-off (P105). Everything that talks to the daemon stops: in-flight attaches are superseded, the
  // re-attach wait and the repaint poll are cleared, and the client is closed (closed, never taken down: no `down` is sent here). Then every
  // built-in the plugin removed is given back, the same restore the advisory mode does, and the off line is painted. Resolves to the
  // catalogue code that stopped the restore, or null when the host tool set read back as restored. Calling it again re-runs the restore.
  const settleOff = async (session: ActiveSession): Promise<string | null> => {
    attempt += 1;
    sandboxOff = true;
    session.sandboxOff = true;
    cancelWait(session);
    if (session.poll !== null) {
      session.ctx.clearTimer(session.poll.handle);
      session.poll = null;
    }
    releaseClient(session);
    session.mode = null;
    session.refusal = null;
    session.errorStamp = null;
    session.link = "off";
    paintSandboxOff(session);
    try {
      await setHostMode(session.tools, "advisory", () => live === session && session.sandboxOff);
      return null;
    } catch (error: unknown) {
      return codeOfError(error);
    }
  };

  // Leaves sandbox-off: the next attach re-applies the daemon's mode, fail-closed removal included. The link goes to "failed", the one
  // sub-state the table lets an attach leave without a wait, so the shared rebind path runs unchanged.
  const leaveOff = (session: ActiveSession): void => {
    sandboxOff = false;
    session.sandboxOff = false;
    session.link = reattach === null ? "off" : "failed";
    if (session.poll === null) {
      armPoll(session);
    }
  };

  const OFF_DONE = "realm sandbox OFF: host tools restored and no longer refused; Realm tools refuse with REALM_SANDBOX_OFF; /realm-on returns to the sandbox";
  const offReply = (failure: string | null): string =>
    failure === null ? OFF_DONE : `realm sandbox OFF, but the host tools could not be restored (${failure}); run /realm-off again`;

  // /realm-off: enter sandbox-off. Never sends `down` and never needs the daemon.
  const offRealm = async (): Promise<string> => {
    const session = live;
    if (session === null) {
      return "realm not started";
    }
    return offReply(await settleOff(session));
  };

  // /realm-down: `down` for this session through the daemon, then sandbox-off. A `down` that fails leaves the sandbox on: a failed
  // daemon never switches the guard off by itself.
  const downRealm = async (): Promise<string> => {
    const session = live;
    if (session === null) {
      return "realm not started";
    }
    if (session.sandboxOff) {
      return "realm sandbox is already OFF; run /realm-on to use the realm";
    }
    const bringDown = options.bringDown;
    if (bringDown === undefined) {
      return "realm down is not available";
    }
    try {
      await bringDown(session.attachedCwd);
    } catch (error: unknown) {
      return `realm down failed (${codeOfError(error)}); the sandbox stays on; /realm-off switches it off without the daemon`;
    }
    if (live !== session) {
      return "realm down superseded";
    }
    const failure = await settleOff(session);
    return failure === null ? `realm down: ${OFF_DONE}` : `realm down: ${offReply(failure)}`;
  };

  // /realm-on: leave sandbox-off and attach, which re-applies fail-closed removal. /realm-up does the same, and also rebinds a session that
  // an external `realm down` unbound while the sandbox was still on.
  const onRealm = async (): Promise<string> => {
    const session = live;
    if (session === null) {
      return "realm not started";
    }
    if (!session.sandboxOff) {
      return "realm sandbox is already ON";
    }
    leaveOff(session);
    return `realm sandbox ON; ${await rebind(session, "on")}`;
  };

  const upRealm = async (): Promise<string> => {
    const session = live;
    if (session === null) {
      return "realm not started";
    }
    if (session.sandboxOff) {
      leaveOff(session);
    }
    return rebind(session, "up");
  };

  // Begins a session for the context's working directory: a second begin replaces the first, so the previous client and its
  // timers are released, not orphaned. The attach runs detached; its outcome paints itself.
  const beginSession = (ctx: OmpSessionContext): void => {
    endSession();
    const session: ActiveSession = {
      ctx,
      attachedCwd: ctx.cwd,
      tools: hostTools,
      sandboxOff,
      client: null,
      mode: null,
      timers: new Map(),
      poll: null,
      refreshing: false,
      errorStamp: null,
      refusal: null,
      link: reattach === null ? "off" : "attaching",
      reattachCount: 0,
      wait: null,
      onLinkLost: reattach === null ? null : (code: string) => {
        linkLost(session, code);
      },
    };
    live = session;
    if (sandboxOff) {
      // A session that starts in sandbox-off arms no poll and attaches nothing; it only restores whatever an earlier session removed.
      ctx.ui.notify("realm sandbox OFF at session start; /realm-on to use the realm");
      runDetached(
        session,
        settleOff(session).then((failure) => {
          if (failure !== null) {
            ctx.ui.notify(offReply(failure));
          }
        }),
      );
      return;
    }
    armPoll(session);
    // Detached: the handler returns while the attach runs, and the outcome paints itself.
    if (reattach === null) {
      runDetached(session, attachAndReport(session));
    } else {
      runDetached(session, attachCycle(session));
    }
  };

  pi.on("session_start", (_event, ctx) => {
    beginSession(ctx);
  });

  // session_switch (docs/integration/omp.md, row S2b): the host reports a switch with the context of the session it switched to.
  // The payload is read defensively. Without a working directory, or with the directory already attached, the attachment is
  // kept. Another directory ends the attachment and begins one for it, as session_start does.
  pi.on("session_switch", (_event, ctx) => {
    const cwd: unknown = (ctx as Partial<OmpSessionContext> | undefined)?.cwd;
    if (live === null || typeof cwd !== "string" || cwd === live.attachedCwd) {
      return;
    }
    beginSession(ctx);
  });

  pi.on("session_shutdown", () => {
    endSession();
  });

  // The Realm tools (OMPX-02) register at load in every mode. Which built-ins stay callable follows the mode the daemon reports.
  // A call reaches the daemon whenever a client is adopted, whatever state the realm reports (B1, B9); with no client it is refused
  // before any daemon call (B2). An advisory write that lands in a non-active state carries the daemon's warning, shown on every call.
  const callDaemon: DaemonCall = async (call) => {
    const session = live;
    const client = session?.client ?? null;
    if (session !== null && session.sandboxOff) {
      // No Realm tool reaches the daemon while the sandbox is off, so nothing is written under the realm's name and none is refused as a lost link.
      throw makeRealmError("REALM_SANDBOX_OFF");
    }
    if (session === null || client === null) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    const outcome = await client.call(call).catch((error: unknown) => {
      // A lost link is reported to the re-attach wait while re-attach is on. A delivered-then-lost write, edit, rollback,
      // checkpoint_create, checkpoint_restore or exec may have taken effect: it is reported as unknown and is never dispatched
      // again. A daemon refusal and a request that never reached the socket keep their code. A read keeps the code it failed with.
      if (session.onLinkLost !== null && isLinkLostCode(codeOfError(error))) {
        reportLinkLoss(session, codeOfError(error), () => live === session && session.client === client);
      }
      if (("write" in call || "edit" in call || "rollback" in call || "heal" in call || "checkpoint_create" in call || "checkpoint_restore" in call || "exec" in call || "run_code" in call) && error instanceof SentRequestError) {
        throw makeRealmError("AUDIT_OUTCOME_UNKNOWN");
      }
      throw error;
    });
    if (outcome.outcome === "done" && outcome.tool === "write" && outcome.value.warning !== null && live === session) {
      session.ctx.ui.notify(outcome.value.warning);
    }
    return outcome;
  };
  for (const tool of realmToolDefinitions(callDaemon)) {
    pi.registerTool(tool);
  }

  pi.on("tool_call", (call) => guardHostToolCall(call.toolName, live, hostTools, bounds));

  pi.registerCommand(REALM_RETRY_COMMAND, {
    description: "Retry the realm startup through the daemon attach path.",
    handler: retryRealm,
  });

  // A read-only view of what the plugin last painted. It never reads the daemon and arms no timer.
  const view = (): RealmPluginView => {
    const session = live;
    if (session === null) {
      return { state: "unbound", mode: null, link: "off" };
    }
    const shown = shownBySession.get(session);
    const base = { state: shown?.state ?? "unbound", mode: session.mode, link: session.link, ...(session.sandboxOff ? { sandboxOff: true as const } : {}) };
    return shown?.code === undefined ? base : { ...base, code: shown.code };
  };

  // /realm-heal runs the daemon's heal tool (the bounded diagnose-and-repair loop) and reports
  // its outcome. With no adopted client the call is refused REALM_NOT_ACTIVE by callDaemon, so a
  // surface with no session/guard link is reported as such, never as healed.
  const healRealm = async (): Promise<string> => {
    if (live === null) {
      return "realm not started";
    }
    try {
      const outcome = await callDaemon({ heal: {} });
      if (outcome.outcome === "refused") {
        return `realm heal refused (${outcome.code})`;
      }
      if (outcome.tool !== "heal") {
        return "realm heal: unexpected daemon reply";
      }
      const report = outcome.value;
      const applied = report.actions.filter((action) => action.outcome === "applied").length;
      return report.healthy
        ? `realm heal: healthy after ${String(report.attempts)} attempt(s), ${String(applied)} repair(s) applied`
        : `realm heal: remaining failures: ${report.remaining.join(", ")}${report.notices.length === 0 ? "" : `; ${report.notices.join("; ")}`}`;
    } catch (error: unknown) {
      return `realm heal failed (${codeOfError(error)})`;
    }
  };

  pi.registerCommand(REALM_HEAL_COMMAND, {
    description: "Diagnose the realm and apply its typed repairs through the daemon heal tool.",
    handler: healRealm,
  });
  pi.registerCommand(REALM_DOWN_COMMAND, {
    description: "Take this session's realm down through the daemon, then switch the sandbox off for native Omp tools.",
    handler: downRealm,
  });
  pi.registerCommand(REALM_UP_COMMAND, {
    description: "Bring this session's realm up again (rebinds after a realm down) and leave sandbox-off.",
    handler: upRealm,
  });
  pi.registerCommand(REALM_OFF_COMMAND, {
    description: "Switch the sandbox off for this session: restore the native Omp tools; the daemon is not touched.",
    handler: offRealm,
  });
  pi.registerCommand(REALM_ON_COMMAND, {
    description: "Switch the sandbox back on: re-apply the fail-closed tool set and attach to the daemon.",
    handler: onRealm,
  });
  return { tools: hostTools, view };
}

// Registers the plugin and returns only the host tool set it shares, for a host or a test that reads what the plugin owes.
export function registerRealmPlugin(pi: OmpExtensionApi, options: RealmPluginOptions): HostToolSet {
  return createRealmPlugin(pi, options).tools;
}

// ---- tool_call guard (OMP-05; P5-D6; OMPX-03 backstop) ----------------------
// Residual risk (OQ-P5-02): the block holds inside the extension pipeline. The tool_call hook
// returns { block: true } and the host fails closed on error or timeout. Any host path that
// bypasses the extension pipeline (launch-time tool flags, SDK sessions, or a host that ignores the
// hook) is NOT covered by this guard and must not be claimed as covered. Required mode is the
// fail-closed policy mode (the default); advisory mode, set explicitly in the policy file, warns and lets the call through.
//
// The Realm tools pass the guard. read, list, exec and status reach the daemon, whose dispatcher waits out connecting and
// runs the mutation gate. The Realm write reaches the daemon in every state (B1 to B3); checkpoint_create and checkpoint_restore
// read the status here as the write does (to keep the host tool set in step); the daemon decides each call.
//
// Edit is the mutation check. It reads the daemon status: the state decides, and the mode decides a non-active state
// (advisory warns, fail-closed blocks). It mirrors decideMutation (src/core/policy.ts) and the gate outcomes of
// src/lifecycle/mutation-gate.ts; the mirror adds no rule of its own. Every other host tool reads the status too and is
// decided by the mode it reports: fail-closed refuses it, advisory passes it. The backstop (OMPX-03) refuses every other
// tool name in fail-closed mode and while no mode is known, with the catalogue code POLICY_DENIED. Removal is the primary control:
// Omp refuses a removed tool before this hook runs. bash is the one built-in fail-closed keeps active, so this hook is what refuses
// it, with a catalogue code Omp's own refusal lacks.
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
  if (PASS_THROUGH_HOST_TOOLS.includes(toolName) && toolName !== REALM_WRITE_NAME && toolName !== REALM_EDIT_NAME && toolName !== REALM_ROLLBACK_NAME && toolName !== REALM_CHECKPOINT_CREATE_NAME && toolName !== REALM_CHECKPOINT_RESTORE_NAME) {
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
    if ((toolName === REALM_WRITE_NAME || toolName === REALM_EDIT_NAME || toolName === REALM_ROLLBACK_NAME || toolName === REALM_CHECKPOINT_CREATE_NAME || toolName === REALM_CHECKPOINT_RESTORE_NAME) && session.mode !== "advisory") {
      // Fail-closed never hides the Realm write, so the daemon decides it. With no client the daemon call is refused there (B2).
      return undefined;
    }
    if (toolName === REALM_WRITE_NAME || toolName === REALM_EDIT_NAME || toolName === REALM_ROLLBACK_NAME || toolName === REALM_CHECKPOINT_CREATE_NAME || toolName === REALM_CHECKPOINT_RESTORE_NAME || GUARDED_HOST_TOOLS.includes(toolName)) {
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
  if (toolName === REALM_WRITE_NAME || toolName === REALM_EDIT_NAME || toolName === REALM_ROLLBACK_NAME || toolName === REALM_CHECKPOINT_CREATE_NAME || toolName === REALM_CHECKPOINT_RESTORE_NAME) {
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
function reassertLastMode(session: ActiveSession, isCurrent: () => boolean): Promise<void> {
  if (session.mode === null) {
    return Promise.resolve();
  }
  return setHostMode(session.tools, session.mode, isCurrent);
}

// One status read under a managed timer. The timer expiry rejects with TOOL_TIMEOUT, so a hung
// daemon can never hold the host's tool call. Session shutdown rejects with REALM_NOT_ACTIVE, so an
// in-flight read never outlives its session.
function readStatus(session: ActiveSession, budgetMs: number): Promise<DaemonStatus> {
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
