// The scripted-daemon world of the stdio boot suites (test/cli/stdio-host.test.ts and test/cli/stdio-host-matrix.test.ts): a
// scripted daemon, a session of realm mcp or realm acp on injected streams, signals and timers, and the marker and report
// readers. Every daemon is a script, every timer and signal an injected seam: nothing here opens a socket, arms a boot timer
// or raises a real signal. What the helpers read from a test file's scope is one argument, the StdioRig.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runCli, type CliDeps, type CliResult, type ConnectDaemon, type SendControlRequest } from "../../src/cli/main.js";
import { brokerSocketPathFor } from "../../src/cli/ssh-broker.js";
import type { SpawnDaemon } from "../../src/daemon/launch.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { State } from "../../src/core/states.js";
import type { ControlReply, ControlRequest, ControlSelection } from "../../src/daemon/channel.js";
import type { ConnectDaemonOptions, DaemonClient, DaemonStatus } from "../../src/daemon/client.js";
import { parseHostBootReport, type HostBootReport } from "../../src/host/boot-report.js";
import type { MetricsSnapshot } from "../../src/observe/metrics.js";
import { sessionIdOfWorkspace, type EnvironmentLike } from "../../src/session/paths.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { FakeTimers } from "./fake-host-daemon.js";
import { capture, FakeSignals, untilReplyOn, type Capture } from "./stdio-host-harness.js";
import { boundedWait, pollUntil } from "./timing.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const AT = "2026-10-22T00:00:00.000Z";

// What a suite supplies from its own module scope.
export interface StdioRig {
  // The default environment of a session.
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  readonly workspace: string;
  readonly daemonEntry: string;
}

// ---- A scripted daemon -------------------------------------------------------------------------------------------------------

export interface World {
  // Whether the control socket answers a status probe.
  daemonUp: boolean;
  // What up does: answer, never settle, or refuse with a catalogue code.
  upResult: "ok" | "hang" | ErrorCode;
  state: State;
  reason: string;
  // The status after up names another project's root and session.
  readbackOther: boolean;
  // When set, a status call made after up waits on it: the readback is held open.
  gateAfterUp: Promise<void> | null;
  // When set, up waits on it after it is logged: the up is held open and released later (Phase 33).
  gateUp: Promise<void> | null;
  upSeen: boolean;
  // The code a forwarded tool call is refused with (default REALM_NOT_ACTIVE; POLICY_DENIED scripts the daemon's capability refusal).
  callCode: ErrorCode;
  readonly log: string[];
  readonly tools: unknown[];
  readonly clients: ScriptedClient[];
}

export const newWorld = (): World => ({
  daemonUp: true,
  upResult: "ok",
  state: "active",
  reason: "realm active",
  readbackOther: false,
  gateAfterUp: null,
  gateUp: null,
  upSeen: false,
  callCode: "REALM_NOT_ACTIVE",
  log: [],
  tools: [],
  clients: [],
});

function statusOf(world: World, selection: ControlSelection): DaemonStatus {
  return {
    snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: world.state, reason: world.reason, lastTransitionAt: AT },
    display: { label: "realm active", reason: world.reason, lastTransitionAt: AT },
    mode: "advisory",
    boundRoot: world.readbackOther ? "/ws/other" : selection.workspaceRoot,
    sessionId: world.readbackOther ? sessionIdOfWorkspace("/ws/other") : selection.sessionId,
  };
}

export class ScriptedClient implements DaemonClient {
  closeCalls = 0;
  upCalls = 0;
  constructor(
    private readonly world: World,
    private readonly selection: ControlSelection,
    // The third argument the host passed to connect (CAPT-06): undefined when it passed two.
    readonly options?: ConnectDaemonOptions,
    // The socket path connect was handed: the derived broker path for muse-ssh, else the daemon control socket.
    readonly socketPath?: string,
  ) {}

  async status(): Promise<DaemonStatus> {
    this.world.log.push("status");
    if (!this.world.daemonUp) {
      throw new RealmError("REALM_NOT_ACTIVE");
    }
    if (this.world.upSeen && this.world.gateAfterUp !== null) {
      await this.world.gateAfterUp;
    }
    return statusOf(this.world, this.selection);
  }

  async up(): Promise<DaemonStatus> {
    this.world.log.push("up");
    this.world.upSeen = true;
    this.upCalls += 1;
    if (this.world.gateUp !== null) {
      await this.world.gateUp;
    }
    if (this.world.upResult === "hang") {
      return new Promise<DaemonStatus>(() => undefined);
    }
    if (this.world.upResult !== "ok") {
      throw new RealmError(this.world.upResult);
    }
    return statusOf(this.world, this.selection);
  }

  call(tool: unknown): Promise<ToolOutcome> {
    this.world.log.push("call");
    this.world.tools.push(tool);
    return Promise.resolve({ outcome: "refused", tool: "status", code: this.world.callCode, retryable: true });
  }

  metrics(): Promise<MetricsSnapshot> {
    return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  }

  rollbackPlan(): Promise<never> {
    return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  }

  rollbackExecute(): Promise<never> {
    return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  }

  close(): void {
    this.closeCalls += 1;
  }
}

// The clients that received up: the adopted ones, not the liveness probes.
export const adopted = (world: World): ScriptedClient[] => world.clients.filter((client) => client.upCalls > 0);

// ---- Injected seams ----------------------------------------------------------------------------------------------------------

// FakeSignals and capture are shared with the isolation suite (test/support/stdio-host-harness.ts).

export interface Session {
  readonly result: Promise<CliResult>;
  readonly input: PassThrough;
  readonly output: Capture;
  readonly diagnostics: Capture;
  readonly sent: ControlRequest[];
  readonly signals: FakeSignals;
  readonly timers: FakeTimers;
  readonly spawns: string[];
  readonly world: World;
  // Closes the trusted broker layout this session created (a no-op when it created none); finish() calls it
  // once the result has settled.
  readonly closeBroker: () => Promise<void>;
}

export interface StartOptions {
  readonly argv: readonly string[];
  readonly world?: World;
  readonly env?: EnvironmentLike;
  readonly timeoutMs?: number;
  readonly send?: SendControlRequest;
  // The injected boot timers (default: a fresh FakeTimers).
  readonly timers?: FakeTimers;
  // Creates the trusted broker layout a muse-ssh session needs before runCli runs (default true); a session
  // that must fail closed for want of a broker passes false.
  readonly brokerLayout?: boolean;
}

// The trusted broker layout a muse-ssh session dials: stdio-host fails closed unless the per-session broker
// socket exists in a 0700 directory at 0600 owned by this user. The scripted daemon never dials it, so the
// listener accepts and destroys; it is here so the trust check sees a real socket. Creation is best-effort:
// any failure leaves the session to fail closed exactly as it would with no broker at all.
interface BrokerLayout {
  readonly close: () => Promise<void>;
}

const argvValueOf = (argv: readonly string[], flag: string): string | undefined => {
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (word === flag) {
      return argv[index + 1];
    }
    if (word !== undefined && word.startsWith(`${flag}=`)) {
      return word.slice(flag.length + 1);
    }
  }
  return undefined;
};

function brokerLayoutFor(argv: readonly string[], rig: StdioRig, enabled: boolean, env: EnvironmentLike): BrokerLayout | null {
  if (!enabled || (argv[0] !== "mcp" && argv[0] !== "acp") || argvValueOf(argv, "--host") !== "muse-ssh") {
    return null;
  }
  let server: Server;
  let brokerPath: string;
  try {
    const workspace = realpathSync(argvValueOf(argv, "--workspace") ?? rig.workspace);
    brokerPath = brokerSocketPathFor(sessionIdOfWorkspace(workspace), undefined, env);
    const brokerDir = brokerPath.slice(0, brokerPath.lastIndexOf("/"));
    mkdirSync(brokerDir, { mode: 0o700, recursive: true });
    chmodSync(brokerDir, 0o700);
    try {
      chmodSync(brokerDir.slice(0, brokerDir.lastIndexOf("/")), 0o700);
    } catch {
      // The private root must satisfy the host trust check (0700); best-effort here,
      // the session fails closed exactly as it would with no broker.
    }
    server = createServer((socket) => {
      socket.destroy();
    });
  } catch {
    return null;
  }
  let owned = false;
  const settled = new Promise<void>((resolve) => {
    server.once("error", () => { resolve(); });
    server.once("listening", () => {
      owned = true;
      try {
        chmodSync(brokerPath, 0o600);
      } catch {
        // The synchronous chmod below already ran; a failure here leaves the session to fail closed.
      }
      resolve();
    });
  });
  server.on("error", () => undefined);
  server.listen(brokerPath);
  try {
    chmodSync(brokerPath, 0o600);
  } catch {
    // Bound asynchronously: the listening handler chmods again once the socket file exists.
  }
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closePromise ??= (async (): Promise<void> => {
      await settled;
      if (!owned) {
        return;
      }
      await new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
      });
      rmSync(brokerPath.slice(0, brokerPath.lastIndexOf("/")), { recursive: true, force: true });
    })();
    return closePromise;
  };
  return { close };
}

export function startSession(options: StartOptions, rig: StdioRig): Session {
  const broker = brokerLayoutFor(options.argv, rig, options.brokerLayout !== false, options.env ?? rig.env);
  const closeBroker = broker?.close ?? ((): Promise<void> => Promise.resolve());
  const world = options.world ?? newWorld();
  const input = new PassThrough();
  const output = capture();
  const diagnostics = capture();
  const sent: ControlRequest[] = [];
  const spawns: string[] = [];
  const signals = new FakeSignals();
  const timers = options.timers ?? new FakeTimers();
  const connect: ConnectDaemon = (socketPath, selection, options) => {
    const client = new ScriptedClient(world, selection, options, socketPath);
    world.clients.push(client);
    return client;
  };
  const spawn: SpawnDaemon = (_file, args) => {
    spawns.push(...args);
    return { unref: () => undefined };
  };
  const send: SendControlRequest =
    options.send ?? ((_socketPath, request): Promise<ControlReply> => Promise.resolve({ id: request.id, result: { recorded: true } }));
  const deps: CliDeps = {
    env: options.env ?? rig.env,
    cwd: rig.workspace,
    daemonEntry: rig.daemonEntry,
    timeoutMs: options.timeoutMs ?? 2000,
    spawn,
    connect,
    send: (socketPath, request, timeoutMs) => {
      sent.push(request);
      return send(socketPath, request, timeoutMs);
    },
    mcpInput: input,
    mcpOutput: output.stream,
    acpInput: input,
    acpOutput: output.stream,
    diagnostics: diagnostics.stream,
    signals,
    bootTimers: timers,
    random: timers.random,
    now: timers.now,
  };
  const result = runCli(options.argv, deps);
  void result.then(closeBroker, closeBroker);
  return { result, input, output, diagnostics, sent, signals, timers, spawns, world, closeBroker };
}

export const untilReply = (session: Session, id: number): Promise<Record<string, unknown>> => untilReplyOn(session.output, id);

export async function finish(session: Session): Promise<CliResult> {
  session.input.end();
  const result = await boundedWait(session.result, "the session ending after stdin closed", 10_000);
  await session.closeBroker();
  return result;
}

// The directory a host's markers live in.
const markerDirOf = (rig: StdioRig, host: string): string => join(rig.stateDir, "hosts", `${host}-active`);

// The marker file this process wrote for a host.
export const markerPathOf = (rig: StdioRig, host: string): string => join(markerDirOf(rig, host), `${String(process.pid)}.json`);

export const markerOf = (rig: StdioRig, host: string): Record<string, unknown> =>
  JSON.parse(readFileSync(markerPathOf(rig, host), "utf8")) as Record<string, unknown>;

// ---- Readiness waits (Phase 33) ----------------------------------------------------------------------------------------------

const ADOPTED_PHASES: readonly string[] = ["attached", "refused"];
const SETTLED_PHASES: readonly string[] = ["attached", "refused", "failed"];

const phasesOf = (sent: readonly ControlRequest[]): string[] =>
  reportsOf(sent.filter((request) => request.method === "host-boot")).map((report) => report.phase);

// Waits until the session adopted a client: a host-boot report whose phase is attached or refused was sent. The observer sends
// it only after the driver adopted a verified client, so this is the exact moment a tools/call is forwarded.
export const untilAttached = (session: Session): Promise<void> =>
  pollUntil(() => phasesOf(session.sent).some((phase) => ADOPTED_PHASES.includes(phase)), "the boot adopting a client (an attached or refused report)");

// Waits until the first attempt settled either way: a report whose phase is attached, refused or failed.
export const untilSettled = (session: Session): Promise<void> =>
  pollUntil(() => phasesOf(session.sent).some((phase) => SETTLED_PHASES.includes(phase)), "the boot settling (an attached, refused or failed report)");

export const reportsOf = (sent: readonly ControlRequest[]): HostBootReport[] =>
  sent.map((request) => {
    assert.equal(request.method, "host-boot");
    const params = request.params;
    assert.ok(typeof params === "object" && params !== null && "report" in params);
    return parseHostBootReport(params.report);
  });
