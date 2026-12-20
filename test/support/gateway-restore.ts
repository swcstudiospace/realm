// Restores the production stack after a scenario stopped the OpenShell gateway unit (scenario 10).
//
// The compute driver's unit `Requires=` the gateway unit, so stopping the gateway also stops the driver, and starting the
// gateway again does not start the driver. A restore that starts only the gateway leaves no driver serving: the gateway
// cannot delete the sandbox, and `realm down` fails with AGENTOS_STOP_FAILED. The driver also needs a while to adopt its
// sandboxes before its socket listens, so the restore starts the driver and waits until the socket accepts connections.
// The systemd and socket seams are injected so the sequencing is proven without the real stack.

import { performance } from "node:perf_hooks";
import type { Socket } from "node:net";
import { dialWithin } from "../../src/core/timeout.js";
import { pollUntil, type PollClock } from "./production-live.js";

// The bound on the whole wait for the driver socket after the driver unit started: the driver needs about 10 s to adopt.
export const DRIVER_SOCKET_WAIT_MS = 30_000;
const DRIVER_SOCKET_POLL_INTERVAL_MS = 500;
// One connection attempt; a socket that is present but not yet serving must not hold the poll.
const DRIVER_SOCKET_DIAL_MS = 2_000;

// What the restore needs from systemd: unit start and the active probe, each answering whether it succeeded.
export interface UnitControl {
  // True when `systemctl --user is-active unit` exits 0.
  readonly isActive: (unit: string) => Promise<boolean>;
  // True when `systemctl --user start unit` exits 0.
  readonly start: (unit: string) => Promise<boolean>;
}

// The stack as it was before the gateway stop. driverUnit is the driver's unit when the operator named it; driverWasActive is
// read before the stop. driverSocketPath is the socket the driver listens on.
export interface RestorePlan {
  readonly gatewayUnit: string;
  readonly driverUnit?: string;
  readonly driverWasActive: boolean;
  readonly driverSocketPath?: string;
}

export interface RestoreResult {
  readonly ok: boolean;
  readonly detail: string;
}

// Test seams of restoreStack; production uses the defaults.
export interface RestoreOptions {
  readonly accepts?: (path: string, ms: number) => Promise<boolean>;
  readonly clock?: PollClock;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
}

// True when a connection to the Unix socket at path completes within ms. Never throws: a missing or refusing socket, or no
// answer in time, is false.
export async function unixSocketAccepts(path: string, ms: number): Promise<boolean> {
  let socket: Socket;
  try {
    socket = await dialWithin(path, ms, "TOOL_TIMEOUT");
  } catch {
    // Every dial failure (missing socket, refusal, timeout) means the socket does not accept yet; the poll tries again.
    return false;
  }
  socket.destroy();
  return true;
}

// Starts the gateway unit, then the driver unit when it was active before the stop, then waits for the driver socket to accept
// connections. Safe to call again after a partial failure: starting an active unit is a no-op. Never throws.
export async function restoreStack(control: UnitControl, plan: RestorePlan, options: RestoreOptions = {}): Promise<RestoreResult> {
  try {
    if (!(await control.start(plan.gatewayUnit))) {
      return { ok: false, detail: `starting ${plan.gatewayUnit} failed` };
    }
    const driverUnit = plan.driverUnit;
    if (driverUnit === undefined || !plan.driverWasActive) {
      return { ok: true, detail: `${plan.gatewayUnit} started; the driver was not active before the stop` };
    }
    if (!(await control.start(driverUnit))) {
      return { ok: false, detail: `${plan.gatewayUnit} started, but starting ${driverUnit} failed` };
    }
    const socketPath = plan.driverSocketPath;
    if (socketPath === undefined) {
      return { ok: true, detail: `${plan.gatewayUnit} and ${driverUnit} started; no driver socket path to wait on` };
    }
    const accepts = options.accepts ?? unixSocketAccepts;
    const waited = await pollUntil(
      async () => ((await accepts(socketPath, DRIVER_SOCKET_DIAL_MS)) ? { done: true } : { done: false, detail: `${socketPath} does not accept connections` }),
      {
        timeoutMs: options.timeoutMs ?? DRIVER_SOCKET_WAIT_MS,
        intervalMs: options.intervalMs ?? DRIVER_SOCKET_POLL_INTERVAL_MS,
        clock: options.clock ?? { now: () => performance.now(), sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }) },
      },
    );
    return waited.ok
      ? { ok: true, detail: `${plan.gatewayUnit} and ${driverUnit} started; the driver socket accepts connections` }
      : { ok: false, detail: `${driverUnit} started, but its socket did not accept connections in time: ${waited.detail}` };
  } catch (error) {
    return { ok: false, detail: `restoring the stack failed: ${error instanceof Error ? error.message : "unknown error"}` };
  }
}
