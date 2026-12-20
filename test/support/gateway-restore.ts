// Restores the production stack after a scenario stopped the OpenShell gateway unit (scenario 10).
//
// The compute driver's unit `Requires=` the gateway unit, so stopping the gateway also stops the driver, and starting the
// gateway again does not start the driver. A restore that starts only the gateway leaves no driver serving: the gateway
// cannot delete the sandbox, and `realm down` fails with AGENTOS_STOP_FAILED. The driver also needs a while to adopt its
// sandboxes before it serves: its socket listens as soon as the server starts, but create, delete and stop are refused until
// adoption and the registry rebuild finish and the driver prints its ready line. The restore therefore starts the driver and
// waits until the socket accepts connections and the ready line appears in the user journal after the unit's latest start.
// The systemd and socket seams are injected so the sequencing is proven without the real stack.

import { performance } from "node:perf_hooks";
import type { Socket } from "node:net";
import { dialWithin } from "../../src/core/timeout.js";
import { pollUntil, type PollClock } from "./production-live.js";

// The bound on the whole wait for the driver after the driver unit started (socket accepting, then ready line). It covers one
// systemd restart of the driver unit (RestartSec=5, after adoption's first start failed) plus the adoption itself, about 10 to
// 20 s under load.
export const DRIVER_READY_WAIT_MS = 60_000;
const DRIVER_SOCKET_POLL_INTERVAL_MS = 500;
// One connection attempt; a socket that is present but not yet serving must not hold the poll.
const DRIVER_SOCKET_DIAL_MS = 2_000;

// What the restore needs from systemd: unit start, the active probe and the readiness probe, each answering whether it succeeded.
export interface UnitControl {
  // True when `systemctl --user is-active unit` exits 0.
  readonly isActive: (unit: string) => Promise<boolean>;
  // True when `systemctl --user start unit` exits 0.
  readonly start: (unit: string) => Promise<boolean>;
  // True when the driver unit has finished adopting: its ready line ("listening on" its socket) is in the user journal after
  // the unit's latest start (see driverReadyInJournal). A listening socket alone is not readiness: the driver refuses create,
  // delete and stop while adopting.
  readonly driverReady: (unit: string) => Promise<boolean>;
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

// True when the driver unit's journal text (oldest line first, as `journalctl -o cat` prints it) shows a finished adoption of
// the unit's latest start: some line after the LAST "Started <unit>" line is the driver's ready line, "realm compute driver
// realm listening on <socketPath>" (any socket when socketPath is undefined). The newest start is the anchor, not a time marker:
// a ready line from an earlier run of the unit (the unit crashed and systemd restarted it) does not count, a start with no ready
// line after it is not ready, and a ready line that was printed before this call is still seen.
export function driverReadyInJournal(journal: string, unit: string, socketPath: string | undefined): boolean {
  const lines = journal.split("\n");
  const started = `Started ${unit.endsWith(".service") ? unit : `${unit}.service`}`;
  let lastStart = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.includes(started) === true) {
      lastStart = index;
    }
  }
  if (lastStart < 0) {
    return false;
  }
  const ready = "realm compute driver realm listening on";
  return lines.slice(lastStart + 1).some((line) => {
    const at = line.indexOf(ready);
    if (at < 0) {
      return false;
    }
    return socketPath === undefined || line.slice(at + ready.length).trim() === socketPath;
  });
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

// Starts the gateway unit, then the driver unit when it was active before the stop, then waits for the driver to accept
// connections and print its ready line. Safe to call again after a partial failure: starting an active unit is a no-op. Never throws.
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
    const accepts = options.accepts ?? unixSocketAccepts;
    const timeoutMs = options.timeoutMs ?? DRIVER_READY_WAIT_MS;
    const waited = await pollUntil(
      async () => {
        if (socketPath !== undefined && !(await accepts(socketPath, DRIVER_SOCKET_DIAL_MS))) {
          return { done: false, detail: `the socket wait expired: ${socketPath} did not accept connections within ${String(timeoutMs)} ms` };
        }
        return (await control.driverReady(driverUnit))
          ? { done: true }
          : { done: false, detail: `the ready-line wait expired: ${driverUnit} had not printed its ready line after its latest start within ${String(timeoutMs)} ms (still adopting, or restarted)` };
      },
      {
        timeoutMs,
        intervalMs: options.intervalMs ?? DRIVER_SOCKET_POLL_INTERVAL_MS,
        clock: options.clock ?? { now: () => performance.now(), sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }) },
      },
    );
    return waited.ok
      ? { ok: true, detail: `${plan.gatewayUnit} and ${driverUnit} started; the driver accepts connections and has finished adopting` }
      : { ok: false, detail: `${driverUnit} started, but the driver readiness wait failed: ${waited.detail}` };
  } catch (error) {
    return { ok: false, detail: `restoring the stack failed: ${error instanceof Error ? error.message : "unknown error"}` };
  }
}
