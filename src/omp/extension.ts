// Omp extension entry (edge). The only module in the Omp wiring that reads process.env: it resolves
// the state directory and the control socket once, builds the attach path and the boot observer, and hands them to the
// plugin. The plugin itself stays free of environment and runtime reads.
//
// The bounds come from the omp manifest through resolveBoot (src/host/boot.ts); the switches this edge reads are REALM_OMP_REATTACH,
// REALM_OMP_ENABLED (the plugin toggle, ADR-0001; unset, the setting the install persisted in the shim decides) and REALM_OMP_SANDBOX
// (the sandbox-off opt-out, which the omp-sandbox-off marker file in the state directory also sets).
// The attach is the shared one (createDaemonAttach, src/host/attach.ts) with refusal retention "verified". The presence marker, the
// boot log line and the host-boot report go through the shared observer (createBootObserver, src/host/boot-observer.ts), driven by
// the plugin's onAttach and onSessionEnd callbacks; none of the three ever changes an attach outcome.
//
// Attach means: ensure a daemon answers on the control socket (spawn it detached when absent), connect,
// and run the idempotent up for the workspace. The daemon owns the sandbox; this host only attaches. The attach starts one
// event-loop turn after the session_start handler returns (deferStart, set to setImmediate here), so the handler returns first.
// The detached daemon is started through src/daemon/launch.ts, which keeps the CLI, doctor, MCP and ACP modules out of this
// module's static imports; until a client is adopted every Realm tool call is refused with REALM_NOT_ACTIVE.
//
// The log level is REALM_LOG_LEVEL when that variable is set and error when it is not, so a default session writes nothing new
// to stderr (Omp paints its own status item); REALM_LOG_LEVEL=debug shows the host.boot lines.

import { startDetachedDaemon } from "../daemon/launch.js";
import { statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PLUGIN_TOOL_PATTERNS } from "./tools.js";
import { connectDaemon, sendDown } from "../daemon/client.js";
import { CONTROL_TIMEOUT_MS, sendRequest } from "../daemon/channel.js";
import { readHostRuntime } from "../runtime/host-paths.js";
import { controlSocketPath } from "../session/paths.js";
import { ERROR_CODES, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import { createDaemonAttach } from "../host/attach.js";
import { leaseHolderOf, type SharedLeases } from "../host/host-lease.js";
import { defaultHostIdentityPath, loadOrCreateHostIdentityFile } from "../capability/host-identity.js";
import { resolveBoot } from "../host/boot.js";
import { createBootObserver } from "../host/boot-observer.js";
import { defaultManifestFor, parseHostPluginManifest } from "../host/manifest.js";
import type { BootBounds, HostTimers } from "../host/types.js";
import { newCorrelationId } from "../observe/ids.js";
import { createLogger, parseLogLevel, type LogLevel } from "../observe/logger.js";
import { createStderrSink } from "../observe/log-file.js";
import {
  createRealmPlugin,
  type DaemonAttach,
  type OmpExtensionApi,
  type PluginAttachOutcome,
  type RealmPluginHandle,
  type RealmPluginView,
  type SandboxSwitch,
} from "./plugin.js";

// Omp runs this factory again for each subagent in the same process, so the operator's sandbox switch is held here, one per
// state directory, and every registration reads it.
const sandboxSwitches = new Map<string, SandboxSwitch>();

// The daemon gives a session one lease, so every registration of the process that attaches to a session shares it: a subagent
// writes under the parent's token instead of being refused LEASE_HELD.
const sharedLeases: SharedLeases = new Map();

// The lease heartbeat's timers (FF-L-5): real ones, unref'd so a pending heartbeat never holds the host process open.
const leaseTimers: HostTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  setInterval: (callback, ms) => setInterval(callback, ms).unref(),
  clear: (handle) => {
    if (typeof handle === "object" && handle !== null) {
      clearTimeout(handle as NodeJS.Timeout);
    }
  },
};

// The re-attach switch (O4). Unset and 0 leave re-attach off, 1 turns it on. Any other value is a bad setting and fails the load.
export function reattachEnabledOf(value: string | undefined): boolean {
  if (value === undefined || value === "0") {
    return false;
  }
  if (value === "1") {
    return true;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The plugin toggle switch (ADR-0001, US-112, amended 2026-12-01: default-off; P104). REALM_OMP_ENABLED, when set, decides: 1 on, 0 off,
// any other value is a bad setting (SCR-OmpPluginToggle error.invalid-setting: only on/off exist) and fails the load with SCHEMA_INVALID.
// Unset, the setting `realm host install omp` persisted decides (installed: the manifest's boot.enabled); with none installed (a linked
// checkout) the plugin stays off, so Omp never boots the realm until the operator opts in. Toggling never sends up/down and never
// touches the sandbox; it only gates registration and paints in the plugin. Orthogonal to REALM_OMP_REATTACH.
export function pluginEnabledOf(value: string | undefined, installed?: boolean): boolean {
  if (value === "1") {
    return true;
  }
  if (value === "0") {
    return false;
  }
  if (value === undefined) {
    return installed ?? false;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// Why the plugin is off, in the words of the one notice an off plugin shows: the setting that decided it.
function disabledReasonOf(value: string | undefined, installed: boolean | undefined): string {
  if (value === "0") {
    return "REALM_OMP_ENABLED=0";
  }
  return installed === false
    ? "the installed Omp manifest has boot.enabled false (REALM_OMP_ENABLED=1 turns it on for this process)"
    : "REALM_OMP_ENABLED is not set and no installed Omp manifest enables it (run realm host install omp, or set REALM_OMP_ENABLED=1)";
}

// The sandbox-off opt-out (P105). REALM_OMP_SANDBOX, when set, decides: off starts the session without the sandbox, on keeps it (and
// beats the marker file), any other value is a bad setting and fails the load with SCHEMA_INVALID. Unset, the marker file decides: its presence
// in the state directory starts every session in sandbox-off. The opt-out is only ever explicit: nothing here reads a daemon failure or a
// realm down as a reason to switch off.
// REALM_OMP_ALLOW_TOOLS (P107): comma-separated extra plugin tool names or `prefix*` patterns kept callable in fail-closed mode, added to
// the default `mcp__*`. Blank entries are dropped; a bare `*` is refused because it would also match every built-in.
// REALM_OMP_MCP_TOOLS: all (or unset) keeps that default; listed drops it, so the list is the whole allowlist. Any other value fails
// the load with SCHEMA_INVALID.
export function pluginToolsOf(value: string | undefined, mcpTools?: string): readonly string[] {
  const extra = (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (extra.includes("*") || (mcpTools !== undefined && mcpTools !== "all" && mcpTools !== "listed")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return mcpTools === "listed" ? extra : [...DEFAULT_PLUGIN_TOOL_PATTERNS, ...extra];
}

export function sandboxOffOf(value: string | undefined, markerPresent: boolean): boolean {
  if (value === undefined) {
    return markerPresent;
  }
  if (value === "off") {
    return true;
  }
  if (value === "on") {
    return false;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The marker file of the sandbox-off opt-out, directly in the state directory. Only its presence counts, not its content.
const SANDBOX_OFF_MARKER = "omp-sandbox-off";

// The boot setting `realm host install omp` persisted in the installed shim, which hands it to the extension. It is validated as the
// boot block of the omp host manifest, so a malformed one fails the load with SCHEMA_INVALID.
function installedBootOf(installed: unknown): BootBounds | undefined {
  if (installed === undefined) {
    return undefined;
  }
  return parseHostPluginManifest({ ...defaultManifestFor("omp", packageVersion()), boot: installed }).boot;
}

// Event fields are bounded the way a boot report's are (src/host/boot-report.ts): attempts 1 to 9, durations up to 600 000 ms.
const MAX_ATTEMPT = 9;
const MAX_DURATION_MS = 600_000;

const isErrorCode = (value: string): value is ErrorCode => ERROR_CODES.some((code) => code === value);

// installed is the boot block `realm host install omp` persisted in the shim it wrote, which hands it over. A plugin loaded without
// the shim (a linked checkout) gets none and keeps the default-off rule.
export default function realmExtension(pi: OmpExtensionApi, installed?: unknown): void {
  // Read once, at the edge: the config's stateDir, the value the CLI and the daemon use. An invalid config throws here.
  const stateDir = readHostRuntime(process.env).stateDir;
  const installedBoot = installedBootOf(installed);
  // The re-attach switch is read once, here: a value that is neither unset, 0 nor 1 fails the load before anything registers. Unset, the
  // installed setting stands.
  const rawReattach = process.env.REALM_OMP_REATTACH;
  const reattachEnabled = rawReattach === undefined ? (installedBoot?.reattach?.enabled ?? false) : reattachEnabledOf(rawReattach);
  // The plugin toggle switch is read once, here: REALM_OMP_ENABLED decides when set, else the installed setting, else off.
  const rawEnabled = process.env.REALM_OMP_ENABLED;
  // An installed block with no enabled key means on, as resolveBoot reads a manifest.
  const installedEnabled = installedBoot === undefined ? undefined : (installedBoot.enabled ?? true);
  const pluginEnabled = pluginEnabledOf(rawEnabled, installedEnabled);
  // The sandbox-off opt-out is read once, here, with the marker file (P105). A bad REALM_OMP_SANDBOX fails the load.
  const sandboxOff = sandboxOffOf(process.env.REALM_OMP_SANDBOX, statSync(join(stateDir, SANDBOX_OFF_MARKER), { throwIfNoEntry: false }) !== undefined);
  const bounds = resolveBoot(
    parseHostPluginManifest({
      ...defaultManifestFor("omp", packageVersion()),
      boot: { ...installedBoot, enabled: pluginEnabled, reattach: { ...installedBoot?.reattach, enabled: reattachEnabled } },
    }),
  );
  const socketPath = controlSocketPath(stateDir);
  const daemonEntry = fileURLToPath(new URL("../daemon/main.js", import.meta.url));
  const rawLevel = process.env.REALM_LOG_LEVEL;
  const level: LogLevel = rawLevel === undefined || rawLevel.trim() === "" ? "error" : parseLogLevel(rawLevel).level;

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  // The session id of the workspace the last attach selected; null until one resolves.
  let attachedSessionId: string | null = null;
  // When the current attach began, and how many attaches have settled.
  let attachBeganAt = Date.now();
  let settled = 0;

  const attach = createDaemonAttach({
    socketPath,
    stateDir,
    connect: connectDaemon,
    // Omp is the host id omp: its client attaches with it when the daemon enforces capability tokens (CAPT-06).
    host: "omp",
    // The SIWS identity loader for omp: its key file at the default path, created on first use. The client
    // calls it only when an attach carries or answers a challenge.
    loadSiwsIdentity: () => loadOrCreateHostIdentityFile(defaultHostIdentityPath(process.env, "omp")),
    spawnDaemon: () => {
      // startDetachedDaemon allowlists the child environment (spawn-env.ts). A sentinel does not cross.
      startDetachedDaemon(daemonEntry, stateDir);
    },
    diagnostics: process.stderr,
    upBoundMs: CONTROL_TIMEOUT_MS.up,
    pollMs: 100,
    // A refused up keeps the client only when its status answers and names this root and session (src/host/attach.ts).
    refusalRetention: "verified",
    // The session lease of this host (FF-L-5): taken only when the daemon's leases policy sets hostAcquire.
    lease: { holder: () => leaseHolderOf("omp", Math.random), timers: leaseTimers, diagnostics: process.stderr, shared: sharedLeases },
    onSelection: (sessionId) => {
      attachedSessionId = sessionId;
    },
  });
  const attachDaemon = (workspaceRoot: string): Promise<DaemonAttach> => {
    attachBeganAt = Date.now();
    return attach(workspaceRoot);
  };

  const observer = createBootObserver({
    hostId: "omp",
    transport: "extension",
    bootId: newCorrelationId(),
    stateDir,
    socketPath,
    logger: createLogger({ sink: createStderrSink(process.stderr), level, now: () => new Date() }),
    diagnostics: process.stderr,
    send: (path, request, timeoutMs) => sendRequest(path, request, { timeoutMs }),
    pid: process.pid,
    startedAt,
    sessionId: () => attachedSessionId,
    sharedMarker: true,
  });

  // A presence failure is reported as its catalogue code on one stderr line and nothing else; it never reaches the plugin.
  const presenceFailure = (error: unknown): void => {
    const code = error instanceof RealmError ? error.code : "unexpected error";
    process.stderr.write(`realm: presence marker not updated: ${code}\n`);
  };

  let sandboxSwitch = sandboxSwitches.get(stateDir);
  if (sandboxSwitch === undefined) {
    sandboxSwitch = { operator: null };
    sandboxSwitches.set(stateDir, sandboxSwitch);
  }

  // /realm-down: the control-channel `down` the CLI sends, for the workspace the session attached. A daemon refusal rethrows as its catalogue code.
  const bringDown = (workspaceRoot: string): Promise<void> => sendDown(socketPath, workspaceRoot);

  const plugin: RealmPluginHandle = createRealmPlugin(pi, {
    attachDaemon,
    bounds,
    startSandboxOff: sandboxOff,
    sandboxSwitch,
    pluginTools: pluginToolsOf(process.env.REALM_OMP_ALLOW_TOOLS, process.env.REALM_OMP_MCP_TOOLS),
    bringDown,
    reattach: { enabled: bounds.reattach.enabled, random: Math.random },
    // The attach starts one event-loop turn after session_start returns (the plugin skips it when the session ended or was superseded).
    deferStart: (start: () => void): void => {
      setImmediate(start);
    },
    onAttach: (outcome: PluginAttachOutcome): void => {
      if (attachedSessionId === null) {
        return;
      }
      settled = Math.min(MAX_ATTEMPT, settled + 1);
      // The plugin's own view of what it last painted: the state the daemon reported, read after the paint.
      const view: RealmPluginView = plugin.view();
      const common = {
        attempt: settled,
        durationMs: Math.min(MAX_DURATION_MS, Math.max(0, Math.trunc(Date.now() - attachBeganAt))),
        state: view.state,
      };
      if (outcome.outcome === "attached") {
        observer.observe({ phase: "attached", ...common });
      } else if (isErrorCode(outcome.code)) {
        observer.observe({ phase: "failed", code: outcome.code, ...common });
      } else {
        // A code outside the catalogue cannot be recorded: the event is dropped with the one line a presence failure writes.
        presenceFailure(makeRealmError("SCHEMA_INVALID"));
      }
    },
    onSessionEnd: (): void => {
      if (attachedSessionId === null) {
        return;
      }
      observer.observe({
        phase: "closed",
        attempt: Math.max(1, settled),
        durationMs: Math.min(MAX_DURATION_MS, Math.max(0, Math.trunc(Date.now() - startedMs))),
        state: plugin.view().state,
      });
    },
  });

  if (!bounds.enabled) {
    // An off plugin registers nothing, so the operator would never learn why Realm is absent: say so once on stderr, and once in each
    // session's notice surface when the host has one. The plugin itself stays inert: 0 tools, 0 guard, 0 paints.
    const notice = `realm plugin disabled: ${disabledReasonOf(rawEnabled, installedEnabled)}`;
    process.stderr.write(`${notice}\n`);
    pi.on("session_start", (_event, ctx) => {
      if (typeof ctx.ui.notify === "function") {
        ctx.ui.notify(notice);
      }
    });
  }
}
