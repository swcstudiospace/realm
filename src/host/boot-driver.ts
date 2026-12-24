// The production boot driver (Phase 23, BOOT-02): the HostBootHook port implemented for every `mcp-config` host, the
// `{ call }` dispatcher the MCP server and the ACP agent are handed, and the outcome the entry point decides exit and exposure
// on. Every bound comes from resolveBoot (src/host/boot.ts); nothing here is hard-coded.
//
// One attempt is the attach (src/host/attach.ts) plus one status readback, together under the startup budget. The readback is
// validated against the workspace: a reply naming another session or another root is not adopted (its client is closed and
// the state is error). Retry is decided by attachFailureDisposition. Re-attach is off unless the manifest enables it: one
// attempt, link "off", and retry() performs exactly one more. With it on, a lost link waits an equal-jitter delay and attaches
// again, at most retryCap waits per streak, each attempt under the budget, a terminal code ends the streak.
//
// With re-attach off, the retry tool attaches afresh once the link was reported lost. A mutating call whose reply was
// lost is refused AUDIT_OUTCOME_UNKNOWN, not retryable (unknown-outcome.ts).
//
// A call refused while an attempt is in flight is retryable, and a retry in that state does nothing: it never restarts the
// attempt the host is waiting for.
//
// The status poll runs while a client is adopted. It paints the state the daemon reports (only when the text changed) and is
// the one detector of a lost link; with re-attach off it never arms a wait. Every timer goes through deps.timers and is cleared
// at shutdown. A late attach that settles after shutdown, supersession or the budget has its client closed.
//
// Shutdown closes the client and nothing else: the sandbox outlives every host, so no `down` is ever sent from here. A session
// lease the host took (host-lease.ts, opt-in by policy) is released first, within a short bound.

import { ERROR_CODES, ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { PolicyMode, ToolName } from "../contract/validate.js";
import type { State } from "../core/states.js";
import type { DaemonClient, DaemonStatus } from "../daemon/client.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { isLeasedClient } from "./host-lease.js";
import { isUnknownOutcome } from "./unknown-outcome.js";
import type { ToolOutcome } from "../tools/dispatch.js";
import {
  attachFailureDisposition,
  backstopVerdict,
  equalJitterDelayMs,
  isLinkLostCode,
  reattachTransitionAllowed,
  resolveBoot,
  withStartupBudget,
  type BootLink,
  type ResolvedBoot,
} from "./boot.js";
import type {
  HostBootDeps,
  HostBootEvent,
  HostBootHook,
  HostGuardVerdict,
  HostLinkStatus,
  HostPluginManifest,
  HostRuntimeEntry,
  HostTimers,
} from "./types.js";

// The nineteen Realm tools. The guard passes these on the link state alone; any other name is classified by the daemon's mode.
export const STDIO_TOOLS: readonly ToolName[] = Object.freeze(["exec", "run_code", "read", "write", "edit", "list", "status", "retry", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "heal", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "git"] as const);

// What an entry point decides exit and exposure on.
export interface BootDriverOutcome {
  // ready: an adopted client whose up succeeded. refused: an adopted client whose up was refused and whose readback confirmed
  // this root and session. failed: no adopted client.
  readonly kind: "ready" | "refused" | "failed";
  readonly code?: ErrorCode;
  readonly causeCode?: ErrorCode;
  // The last readback, or null.
  readonly status: DaemonStatus | null;
  // True while a re-attach wait or attempt is pending.
  readonly retrying: boolean;
  // True when the attach resolved with a refusal: the daemon itself said no, even if the readback then refused the client.
  // A rejected attach (no daemon, budget, channel failure) is false.
  readonly daemonAnswered: boolean;
}

export interface BootDriver extends HostBootHook {
  // The dispatcher the stdio servers receive. Never throws: a blocked or failed call is a refused ToolOutcome.
  // The optional context carries the caller's correlation id (Phase 64), forwarded to the daemon client unchanged;
  // absent stays absent and the daemon mints over it.
  readonly call: (tool: unknown, context?: { readonly correlationId?: string }) => Promise<ToolOutcome>;
  readonly outcome: () => BootDriverOutcome;
}

export type BootDriverFactory = (deps: HostBootDeps, manifest: HostPluginManifest) => BootDriver;

type Adopted = { readonly daemon: DaemonClient; readonly refusal: RealmError | null; readonly status: DaemonStatus };
type Outcome =
  | { readonly kind: "attached" }
  | { readonly kind: "superseded" }
  | { readonly kind: "refused"; readonly code: ErrorCode; readonly causeCode?: ErrorCode; readonly retryable: boolean }
  | { readonly kind: "failed"; readonly code: ErrorCode; readonly causeCode?: ErrorCode; readonly retryable: boolean };

// One attach attempt. It is dead once it is superseded, shut down or out of budget; a client it still holds then is closed.
interface Attempt {
  dead: boolean;
  client: DaemonClient | null;
  cancel: (() => void) | null;
}

const MAX_ATTEMPT = 9;
const MAX_DURATION_MS = 600_000;

// Reads the flag through a call: a check made before an await no longer holds after it, and flow analysis cannot see the change.
const isDead = (attempt: Attempt): boolean => attempt.dead;
const codeOf = (error: unknown): ErrorCode => (error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE");
const isErrorCode = (value: string): value is ErrorCode => ERROR_CODES.some((code) => code === value);
// The catalogue cause of an error, when it carried one. A non-catalogue cause (the identity-denial literal)
// is omitted, so no free string can reach a boot report, a status line or an outcome.
const causeOf = (error: unknown): ErrorCode | undefined =>
  error instanceof RealmError && error.causeCode !== undefined && isErrorCode(error.causeCode) ? error.causeCode : undefined;
const isRealmTool = (name: string): name is ToolName => STDIO_TOOLS.some((tool) => tool === name);
const block = (reason: string): HostGuardVerdict => ({ block: true, reason });

function expectedSession(root: string): string | null {
  try {
    return sessionIdOfWorkspace(root);
  } catch {
    return null;
  }
}

// The tool name of a D-13 map: a plain object with exactly one own key. The MCP params shape
// { name, arguments } (with an optional _meta) is also accepted and normalised to the map before
// forwarding, so a mutating call in that shape is still recognised as a possible unknown outcome.
function toolNameOf(tool: unknown): string | null {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    return null;
  }
  const prototype: unknown = Object.getPrototypeOf(tool);
  if (prototype !== Object.prototype && prototype !== null) {
    return null;
  }
  const keys = Object.keys(tool);
  const record = tool as Record<string, unknown>;
  if (typeof record["name"] === "string" && record["name"] !== "" && keys.every((key) => key === "name" || key === "arguments" || key === "args" || key === "_meta")) {
    return record["name"];
  }
  const only = keys[0];
  return keys.length === 1 && only !== undefined ? only : null;
}

function forwardTool(tool: unknown, name: string): unknown {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    return tool;
  }
  const record = tool as Record<string, unknown>;
  if (typeof record["name"] !== "string") {
    return tool;
  }
  const args = record["arguments"] ?? record["args"];
  if (args === undefined) {
    return { [name]: {} };
  }
  // Every recognised MCP shape is normalised to the D-13 map, never forwarded as-is. Stringified-JSON
  // arguments are parsed when they decode to a plain object; any other non-object arguments are forwarded
  // inside the map so the daemon's schema validation refuses them in the intended shape.
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      return { [name]: typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : args };
    } catch {
      return { [name]: args };
    }
  }
  return { [name]: args };
}

export function createBootDriver(deps: HostBootDeps, boot: ResolvedBoot): BootDriver {
  const enabled = boot.reattach.enabled;
  let root: string | null = null;
  let live = false;
  let shut = false;
  let client: DaemonClient | null = null;
  let epoch = 0;
  let link: BootLink = "off";
  let state: State = "unbound";
  let mode: PolicyMode | null = null;
  let lastCode: ErrorCode | undefined;
  let lastCause: ErrorCode | undefined;
  let refusal: { readonly code: ErrorCode; readonly causeCode?: ErrorCode; readonly state: State } | null = null;
  let lastStatus: DaemonStatus | null = null;
  let daemonAnswered = false;
  let lost = false;
  let lostAttachTried = false;
  let streak = 0;
  let poll: unknown = null;
  let wait: unknown = null;
  let reading = false;
  let lastText = "";
  let current: Attempt | null = null;
  let sessionStart = deps.now().getTime();
  // Armed one-shot timers, each with the action that settles its wait when the session ends first.
  const armed = new Map<unknown, () => void>();

  const sinceMs = (from: number): number => Math.min(MAX_DURATION_MS, Math.max(0, Math.trunc(deps.now().getTime() - from)));
  const readbackState = (): State | null => lastStatus?.snapshot.state ?? null;
  const emit = (
    phase: HostBootEvent["phase"],
    attempt: number,
    from: number,
    code: ErrorCode | undefined,
    at: State | null,
    causeCode?: ErrorCode,
  ): void => {
    if (deps.observe === undefined) {
      return;
    }
    const event: HostBootEvent = {
      phase,
      attempt: Math.min(MAX_ATTEMPT, Math.max(1, attempt)),
      durationMs: sinceMs(from),
      state: at,
      ...(code === undefined ? {} : { code }),
      ...(causeCode === undefined ? {} : { causeCode }),
    };
    try {
      deps.observe(event);
    } catch {
      // A throwing observer changes nothing.
    }
  };

  const show = (next: State, why: ErrorCode | undefined, causeCode?: ErrorCode): void => {
    state = next;
    lastCode = why;
    lastCause = causeCode;
    const text = `realm ${state}${why === undefined ? "" : ` (${why})`} mode: ${mode ?? "unknown"}`;
    if (text !== lastText) {
      lastText = text;
      deps.sink.setStatus("realm", text);
    }
  };
  const go = (to: BootLink): void => {
    link = enabled && reattachTransitionAllowed(link, to) ? to : link;
  };
  const arm = (ms: number, onFire: () => void, onEnd: () => void): unknown => {
    const handle: unknown = deps.timers.setTimeout(() => {
      armed.delete(handle);
      onFire();
    }, ms);
    armed.set(handle, onEnd);
    return handle;
  };
  const disarm = (handle: unknown): void => {
    if (armed.delete(handle)) {
      deps.timers.clear(handle);
    }
  };
  const stopPoll = (): void => {
    if (poll !== null) {
      deps.timers.clear(poll);
      poll = null;
    }
  };
  const release = (): void => {
    const held = client;
    client = null;
    held?.close();
  };
  const dropClient = (attempt: Attempt): void => {
    const held = attempt.client;
    attempt.client = null;
    held?.close();
  };
  // Ends an attempt: a client it holds is closed now, one that lands later is closed on arrival, and its race is released.
  const kill = (attempt: Attempt): void => {
    attempt.dead = true;
    dropClient(attempt);
    const cancel = attempt.cancel;
    attempt.cancel = null;
    cancel?.();
    if (current === attempt) {
      current = null;
    }
  };
  // Ends the session's side effects: timers cleared and their waits settled, the poll stopped, the pending attempt ended, the
  // client closed (never taken down).
  const endAll = (): void => {
    epoch += 1;
    stopPoll();
    wait = null;
    const pending = [...armed];
    armed.clear();
    for (const [handle, onEnd] of pending) {
      deps.timers.clear(handle);
      onEnd();
    }
    if (current !== null) {
      kill(current);
    }
    release();
  };

  // One status read, bounded by the guard budget on the host's own timers.
  const readStatus = (daemon: DaemonClient): Promise<DaemonStatus> =>
    new Promise<DaemonStatus>((resolve, reject) => {
      const timer = arm(
        boot.guardStatusBudgetMs,
        () => {
          reject(makeRealmError("TOOL_TIMEOUT"));
        },
        () => {
          reject(makeRealmError("REALM_NOT_ACTIVE"));
        },
      );
      const finish = (done: () => void): void => {
        disarm(timer);
        done();
      };
      void Promise.resolve()
        .then(() => daemon.status())
        .then(
          (value) => {
            finish(() => {
              resolve(value);
            });
          },
          // A RealmError passes through unchanged: it keeps its cause code for the caller, instead
          // of being rewrapped as a causeless copy that destroys it before failed() can read it. Any
          // other rejection is wrapped with codeOf's catalogue code, so the reason is always an Error.
          (error: unknown) => {
            finish(() => {
              reject(error instanceof RealmError ? error : makeRealmError(codeOf(error)));
            });
          },
        );
    });

  const failed = (error: unknown): Outcome => {
    const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    const causeCode = causeOf(error);
    show("error", code, causeCode);
    return {
      kind: "failed",
      code,
      ...(causeCode === undefined ? {} : { causeCode }),
      retryable: attachFailureDisposition(error) === "retryable",
    };
  };

  // Attach and the first status read, together under the startup budget. A client is kept only when the readback confirms it.
  const attempt = async (workspace: string): Promise<Outcome> => {
    epoch += 1;
    const mine = epoch;
    if (current !== null) {
      kill(current);
    }
    stopPoll();
    release();
    refusal = null;
    lastStatus = null;
    daemonAnswered = false;
    show("connecting", undefined);
    const token: Attempt = { dead: false, client: null, cancel: null };
    current = token;
    const gate = new Promise<never>((_resolve, reject) => {
      token.cancel = () => {
        reject(makeRealmError("REALM_NOT_ACTIVE"));
      };
    });
    const work = (async (): Promise<Adopted> => {
      const attached = await deps.attachDaemon(workspace);
      if (token.dead) {
        attached.client.close();
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      token.client = attached.client;
      let status: DaemonStatus;
      try {
        status = await attached.client.status();
      } catch (error: unknown) {
        dropClient(token);
        throw error;
      }
      if (isDead(token)) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      return { daemon: attached.client, refusal: attached.refusal, status };
    })();
    let adopted: Adopted;
    try {
      adopted = await withStartupBudget(Promise.race([work, gate]), boot.startupBudgetMs);
    } catch (error: unknown) {
      const superseded = token.dead || epoch !== mine;
      kill(token);
      return superseded ? { kind: "superseded" } : failed(error);
    }
    token.cancel = null;
    if (token.dead || epoch !== mine) {
      kill(token);
      return { kind: "superseded" };
    }
    const { daemon, status, refusal: attachRefusal } = adopted;
    daemonAnswered = attachRefusal !== null;
    // A reply naming another project's root or session is not adopted. A refused up keeps its client only when the reply names
    // the root; a reply without the field is adopted only when up succeeded.
    const rootOk = status.boundRoot === undefined ? attachRefusal === null : status.boundRoot === workspace;
    if (!rootOk || status.sessionId !== expectedSession(workspace)) {
      kill(token);
      return failed(makeRealmError("SCHEMA_INVALID"));
    }
    token.client = null;
    current = null;
    client = daemon;
    lost = false;
    mode = status.mode;
    lastStatus = status;
    const refusalCause = attachRefusal === null ? undefined : causeOf(attachRefusal);
    if (attachRefusal === null) {
      show(status.snapshot.state, undefined);
    } else {
      refusal = {
        code: attachRefusal.code,
        ...(refusalCause === undefined ? {} : { causeCode: refusalCause }),
        state: status.snapshot.state,
      };
      show("error", attachRefusal.code, refusalCause);
    }
    poll = deps.timers.setInterval(() => {
      void tick();
    }, boot.statusPollMs);
    return attachRefusal === null
      ? { kind: "attached" }
      : {
          kind: "refused",
          code: attachRefusal.code,
          ...(refusalCause === undefined ? {} : { causeCode: refusalCause }),
          retryable: attachFailureDisposition(attachRefusal) === "retryable",
        };
  };

  const scheduleWait = (why: ErrorCode): void => {
    const n = streak + 1;
    const delay = equalJitterDelayMs(n, boot.reattach.baseDelayMs, boot.reattach.capDelayMs, deps.random);
    streak = n;
    const expire = (): void => {
      wait = null;
      if (link === "reconnecting" && streak === n) {
        go("attaching");
        void cycle();
      }
    };
    wait = arm(delay, expire, () => {
      wait = null;
    });
    deps.sink.notify(`realm link lost (${why}); re-attach attempt ${String(n)} at ${new Date(deps.now().getTime() + delay).toISOString()}`);
    show("connecting", why);
  };

  const settle = (outcome: Outcome): void => {
    if (!enabled || outcome.kind === "superseded") {
      return;
    }
    if (outcome.kind === "attached") {
      streak = 0;
      lost = false;
      go("linked");
    } else if (outcome.retryable && streak < boot.reattach.retryCap) {
      stopPoll();
      release();
      go("reconnecting");
      scheduleWait(outcome.code);
    } else {
      go("failed");
      deps.sink.notify(`realm link failed (${outcome.code})`);
    }
  };

  const cycle = async (): Promise<void> => {
    const workspace = root;
    if (workspace === null || shut) {
      return;
    }
    const attemptNo = streak + 1;
    const startedAt = deps.now().getTime();
    const wasLost = lost;
    const outcome = await attempt(workspace);
    if (outcome.kind === "superseded") {
      return;
    }
    const readback = readbackState();
    if (outcome.kind === "attached") {
      emit(wasLost ? "reattached" : "attached", attemptNo, startedAt, undefined, readback);
    } else if (outcome.kind === "refused") {
      emit("refused", attemptNo, startedAt, outcome.code, readback, outcome.causeCode);
    } else {
      emit("failed", attemptNo, startedAt, outcome.code, null, outcome.causeCode);
    }
    settle(outcome);
  };

  // A lost link. Reported once per loss; with re-attach on and the link up, the client is released and one wait is armed.
  const loseLink = (why: ErrorCode, causeCode?: ErrorCode): void => {
    if (!lost) {
      lost = true;
      lostAttachTried = false;
      emit("link-lost", streak + 1, sessionStart, why, readbackState(), causeCode);
    }
    if (enabled && link === "linked") {
      stopPoll();
      release();
      go("reconnecting");
      scheduleWait(why);
    } else {
      show("error", why, causeCode);
    }
  };

  // One poll tick: repaints a changed state, or reports a lost link.
  const tick = async (): Promise<void> => {
    const daemon = client;
    if (daemon === null || reading) {
      return;
    }
    reading = true;
    try {
      // The rejection is read, not rewrapped: its code drives the link decision and its catalogue cause
      // rides the link-lost report and the painted error.
      let status: DaemonStatus;
      try {
        status = await readStatus(daemon);
      } catch (error: unknown) {
        if (client !== daemon) {
          return;
        }
        const code = codeOf(error);
        if (isLinkLostCode(code)) {
          loseLink(code, causeOf(error));
        } else {
          show("error", code, causeOf(error));
        }
        return;
      }
      if (client !== daemon) {
        return;
      }
      lost = false;
      mode = status.mode;
      lastStatus = status;
      if (refusal !== null && refusal.state === status.snapshot.state) {
        show("error", refusal.code, refusal.causeCode);
      } else {
        refusal = null;
        show(status.snapshot.state, undefined);
      }
    } finally {
      reading = false;
    }
  };

  const begin = async (workspace: string): Promise<void> => {
    if (shut) {
      return;
    }
    endAll();
    root = workspace;
    live = true;
    link = enabled ? "attaching" : "off";
    streak = 0;
    refusal = null;
    mode = null;
    lost = false;
    sessionStart = deps.now().getTime();
    await cycle();
  };

  const retry = async (): Promise<void> => {
    if (!live || shut || current !== null || (enabled && link === "attaching")) {
      return;
    }
    disarm(wait);
    wait = null;
    streak = 0;
    go("attaching");
    await cycle();
  };

  const guard = async (toolName: unknown): Promise<HostGuardVerdict | undefined> => {
    if (typeof toolName !== "string") {
      return backstopVerdict(toolName, mode, STDIO_TOOLS);
    }
    if (shut) {
      return block("REALM_NOT_ACTIVE");
    }
    if (toolName === "retry") {
      return undefined;
    }
    const daemon = client;
    if (isRealmTool(toolName)) {
      return daemon !== null && (link === "off" || link === "linked") ? undefined : block(lastCode ?? "REALM_NOT_ACTIVE");
    }
    if (daemon === null) {
      return block("REALM_NOT_ACTIVE");
    }
    try {
      const status = await readStatus(daemon);
      if (client !== daemon) {
        return block("REALM_NOT_ACTIVE");
      }
      mode = status.mode;
      return backstopVerdict(toolName, status.mode, STDIO_TOOLS);
    } catch (error: unknown) {
      return block(codeOf(error));
    }
  };

  const refused = (name: string | null, code: ErrorCode, retryable: boolean, causeCode?: ErrorCode): ToolOutcome => ({
    outcome: "refused",
    tool: name !== null && isRealmTool(name) ? name : null,
    code,
    ...(causeCode === undefined ? {} : { causeCode }),
    retryable,
    state: "refused",
    reason: ERROR_CATALOGUE[code].reason,
  });
  // Whether a retry should attach afresh: no client, or a down/reconnecting link. A lost link attaches
  // afresh once per loss (`lostAttachTried`); if that adopt never succeeds, later retry calls return the
  // cached refusal instead of re-attaching on every call. A fresh loss or a successful poll re-arms it.
  const needsAttach = (): boolean =>
    client === null || (lost && !lostAttachTried) || link === "failed" || link === "reconnecting";
  // Retryable only while boot has not started at all, or while an attach/reconnect is actually pending.
  // A terminal boot failure (live, no attempt pending) is not retryable merely because start happened.
  const retryableNow = (): boolean =>
    (!live && !shut && root === null) || link === "reconnecting" || link === "attaching" || current !== null;

  const call = async (tool: unknown, context?: { readonly correlationId?: string }): Promise<ToolOutcome> => {
    const name = toolNameOf(tool);
    if (name === null) {
      return refused(null, "SCHEMA_INVALID", false);
    }
    const verdict = await guard(name);
    if (verdict !== undefined) {
      const retryable = retryableNow();
      return refused(name, isErrorCode(verdict.reason) ? verdict.reason : "SCHEMA_INVALID", retryable);
    }
    if (name === "retry" && needsAttach()) {
      if (lost) {
        lostAttachTried = true;
      }
      await retry();
    }
    const daemon = client;
    if (daemon === null) {
      return refused(name, lastCode ?? "REALM_NOT_ACTIVE", retryableNow());
    }
    const forward = forwardTool(tool, name);
    try {
      return await daemon.call(forward, context);
    } catch (error: unknown) {
      const code = codeOf(error);
      const causeCode = causeOf(error);
      const lostLink = isLinkLostCode(code);
      if (lostLink && client === daemon) {
        loseLink(code, causeCode);
      }
      // Only the normalised forwarded call decides: OR-ing the raw MCP-shape check would refuse a
      // read-only git status whose stringified arguments forwardTool parsed as read-only.
      if (isUnknownOutcome(forward, error)) {
        return refused(name, "AUDIT_OUTCOME_UNKNOWN", ERROR_CATALOGUE.AUDIT_OUTCOME_UNKNOWN.retryable, code);
      }
      return refused(name, code, lostLink, causeCode);
    }
  };

  return {
    start: begin,
    async switchWorkspace(workspace) {
      if (!live || workspace !== root) {
        await begin(workspace);
      }
    },
    status: (): HostLinkStatus => (lastCode === undefined ? { state, mode, link } : { state, mode, link, code: lastCode }),
    guard,
    retry,
    async shutdown() {
      if (!shut) {
        shut = true;
        live = false;
        // A lease this host took is released first, within its own bound (host-lease.ts): endAll closes the client, and a closed
        // client can no longer ask the daemon. An unreleased lease would expire at its ttl.
        const held = client;
        if (held !== null && isLeasedClient(held)) {
          await held.end();
        }
        endAll();
        link = "off";
        emit("closed", streak + 1, sessionStart, undefined, readbackState());
      }
    },
    call,
    outcome(): BootDriverOutcome {
      const retrying = live && enabled && (link === "reconnecting" || link === "attaching");
      const common = { status: lastStatus, retrying, daemonAnswered };
      if (!shut && client !== null) {
        return refusal === null
          ? { kind: "ready", ...common }
          : {
              kind: "refused",
              code: refusal.code,
              ...(refusal.causeCode === undefined ? {} : { causeCode: refusal.causeCode }),
              ...common,
            };
      }
      return {
        kind: "failed",
        code: shut ? "REALM_NOT_ACTIVE" : (lastCode ?? "REALM_NOT_ACTIVE"),
        ...(shut || lastCause === undefined ? {} : { causeCode: lastCause }),
        ...common,
      };
    },
  };
}

// The one driver factory every mcp-config host shares: the manifest's boot block carries the per-host bounds.
const DRIVER_FACTORY: BootDriverFactory = (deps, manifest) => createBootDriver(deps, resolveBoot(manifest));

// The production factory for a host: the driver for `mcp-config` hosts, null for an `extension` host (Omp keeps its
// in-process plugin, src/omp/plugin.ts).
export function bootHookOf(entry: HostRuntimeEntry): BootDriverFactory | null {
  return entry.integration === "mcp-config" ? DRIVER_FACTORY : null;
}

// Real timers for a process that hosts a driver. Each handle is unref'd, so a pending poll or wait never holds the process.
export const systemTimers: HostTimers = {
  setTimeout: (cb, ms) => setTimeout(cb, ms).unref(),
  setInterval: (cb, ms) => setInterval(cb, ms).unref(),
  clear: (handle) => {
    if (typeof handle === "object" && handle !== null) {
      clearTimeout(handle as NodeJS.Timeout);
    }
  },
};
