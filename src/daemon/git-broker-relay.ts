// The per-session relay of the git credential broker. A sandbox process cannot reach the daemon's control socket, so one
// long-lived `openshell sandbox exec` child runs `git-credential-realm relay` inside the sandbox. That process listens on
// a socket in the sandbox's scratch volume for the git credential helper (`git-credential-realm get`), and speaks to this
// module over the child's stdin and stdout, one JSON object per line:
//
//   sandbox -> daemon   {"id": <int>, "host": <string>, "path": <string>}
//                       {"id": <int>, "capability": <string>, "host": <string>, "path": <string>}
//                       and, to redeem a ticket, the same frame with a "ticket": <string> member
//   daemon -> sandbox   {"id": <int>, "ok": true, "ticket": ..., "expiresAtMs": <int>}   (answer to a request)
//                       {"id": <int>, "ok": true, "username": ..., "password": ..., "expiresAtMs": <int>}   (answer to a redeem)
//                       {"id": <int>, "ok": false}
//
// A request is answered with a single-use ticket and only the redeem of that ticket is answered with the credential (the
// ticket layer, broker-tickets.ts, holds the credential on the host between the two frames). A credential therefore crosses
// only the exec pipes and the relay's memory, and the helper's stdout to git; nothing is written to disk. Every request is decided by the broker (broker-core.ts); this module only frames it. A frame without a
// capability member is the git helper's request (Phase 106) and addresses the legacy capability "git"; a frame with one asks
// for that declared capability, so the framing carries every brokered capability, not only git credentials. A refusal answers
// ok:false with no code and no text, and the broker has already written the audit line.
//
// The child's stdout is sandbox-controlled input: a line is capped, a malformed line is dropped, and a child that
// overruns the cap is killed. Nothing a frame carries reaches a log or an error.

import { buildGitBrokerRelayArgv } from "../runtime/openshell.js";
import { CAPABILITY_ID_PATTERN } from "../core/broker-registry.js";
import type { BrokerRequester } from "./broker-core.js";
import { TICKET_PATTERN } from "./broker-tickets.js";

// The longest request line accepted. A request is a host and a repository path, so this is generous.
const MAX_LINE_CHARS = 2048;
const MAX_REQUEST_ID = 2_147_483_647;
// Requests answered at once. A request over the bound is answered ok:false.
const MAX_IN_FLIGHT = 4;
const DEFAULT_RESTART_DELAY_MS = 2000;
const DEFAULT_MAX_RESTARTS = 5;
// Past maxRestarts the relay is held: it is still restarted, after a delay that doubles from this up to the cap.
const DEFAULT_HELD_DELAY_MS = 30_000;
const MAX_HELD_DELAY_MS = 300_000;
// A relay whose child stays up this long is running again: its restart count is cleared.
const DEFAULT_STABLE_MS = 30_000;

// The part of the relay child this module uses. The production spawner wraps a ChildProcess; a test supplies a fake.
interface RelayProcess {
  // Called with every complete stdout line. A line longer than the cap ends the process instead.
  onLine(listener: (line: string) => void): void;
  // Writes one line to the child's stdin.
  write(line: string): void;
  // Called once, when the process has exited or could not start.
  onExit(listener: () => void): void;
  // Ends the process and its process group. It never throws.
  kill(): void;
}

export type RelaySpawner = (argv: readonly string[]) => RelayProcess;

export interface GitBrokerRelayOptions {
  readonly sessionId: string;
  readonly broker: BrokerRequester;
  readonly startRelay: RelaySpawner;
  readonly restartDelayMs?: number;
  readonly maxRestarts?: number;
  readonly heldDelayMs?: number;
  readonly stableMs?: number;
  // Told once each time the relay becomes held. It must not throw.
  readonly onHeld?: (restarts: number) => void;
}

// Whether the relay is held, that is, it has exited or failed to start more often than maxRestarts in a row, and how often.
export interface GitBrokerRelayStatus {
  readonly held: boolean;
  readonly restarts: number;
}

export interface GitBrokerRelay {
  // Starts the relay child. A relay already running, or waiting to restart, is left as it is.
  start(): void;
  // Ends the relay child and any pending restart. A later start begins again.
  stop(): void;
  status(): GitBrokerRelayStatus;
}

// A request frame: an integer id, a host and a path, and optionally a capability id and a ticket; no other key.
function frameOf(
  line: string,
): { id: number; capability: string | undefined; ticket: string | undefined; host: string; path: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // A line that is not JSON is dropped; its text is never kept.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const keys = Object.keys(parsed);
  const id: unknown = Reflect.getOwnPropertyDescriptor(parsed, "id")?.value;
  const host: unknown = Reflect.getOwnPropertyDescriptor(parsed, "host")?.value;
  const path: unknown = Reflect.getOwnPropertyDescriptor(parsed, "path")?.value;
  const capability: unknown = Reflect.getOwnPropertyDescriptor(parsed, "capability")?.value;
  const ticket: unknown = Reflect.getOwnPropertyDescriptor(parsed, "ticket")?.value;
  if (
    keys.length !== 3 + (keys.includes("capability") ? 1 : 0) + (keys.includes("ticket") ? 1 : 0) ||
    !keys.includes("id") ||
    !keys.includes("host") ||
    !keys.includes("path") ||
    (keys.includes("capability") && (typeof capability !== "string" || !CAPABILITY_ID_PATTERN.test(capability))) ||
    (keys.includes("ticket") && (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket))) ||
    typeof id !== "number" ||
    !Number.isInteger(id) ||
    id < 0 ||
    id > MAX_REQUEST_ID ||
    typeof host !== "string" ||
    typeof path !== "string"
  ) {
    return undefined;
  }
  return {
    id,
    capability: typeof capability === "string" ? capability : undefined,
    ticket: typeof ticket === "string" ? ticket : undefined,
    host,
    path,
  };
}

export function createGitBrokerRelay(options: GitBrokerRelayOptions): GitBrokerRelay {
  const { sessionId, broker } = options;
  const restartDelayMs = options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
  const maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
  const heldDelayMs = options.heldDelayMs ?? DEFAULT_HELD_DELAY_MS;
  const stableMs = options.stableMs ?? DEFAULT_STABLE_MS;
  const argv = buildGitBrokerRelayArgv(sessionId);
  let child: RelayProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let wanted = false;
  let restarts = 0;
  let stableTimer: NodeJS.Timeout | undefined;
  let inFlight = 0;

  const answer = async (current: RelayProcess, line: string): Promise<void> => {
    const frame = line.length > MAX_LINE_CHARS ? undefined : frameOf(line);
    if (frame === undefined) {
      return;
    }
    // A working relay has restarted no more than it needs to: a valid request clears the count.
    restarts = 0;
    if (inFlight >= MAX_IN_FLIGHT) {
      current.write(`${JSON.stringify({ id: frame.id, ok: false })}\n`);
      return;
    }
    inFlight += 1;
    try {
      const answered = await broker.request({
        host: frame.host,
        path: frame.path,
        ...(frame.capability === undefined ? {} : { capability: frame.capability }),
        ...(frame.ticket === undefined ? {} : { ticket: frame.ticket }),
      });
      current.write(`${JSON.stringify({ id: frame.id, ok: true, ...answered })}\n`);
    } catch {
      // A refusal is already audited by the broker; the sandbox learns only that there is no credential.
      current.write(`${JSON.stringify({ id: frame.id, ok: false })}\n`);
    } finally {
      inFlight -= 1;
    }
  };

  const launch = (): void => {
    timer = undefined;
    if (!wanted) {
      return;
    }
    let started: RelayProcess;
    try {
      started = options.startRelay(argv);
    } catch {
      // A spawn that throws is a failed start, handled like an exit.
      scheduleRestart();
      return;
    }
    child = started;
    // A child that stays up ends the run of failures, held or not.
    stableTimer = setTimeout(() => {
      restarts = 0;
    }, stableMs);
    stableTimer.unref();
    started.onLine((line) => {
      if (child === started) {
        void answer(started, line);
      }
    });
    started.onExit(() => {
      if (child !== started) {
        return;
      }
      child = undefined;
      clearTimeout(stableTimer);
      scheduleRestart();
    });
  };

  function scheduleRestart(): void {
    if (!wanted || timer !== undefined) {
      return;
    }
    restarts += 1;
    if (restarts === maxRestarts + 1) {
      options.onHeld?.(restarts);
    }
    const delayMs = restarts <= maxRestarts ? restartDelayMs : Math.min(heldDelayMs * 2 ** (restarts - maxRestarts - 1), MAX_HELD_DELAY_MS);
    timer = setTimeout(launch, delayMs);
    timer.unref();
  }

  return {
    start(): void {
      if (wanted) {
        return;
      }
      wanted = true;
      restarts = 0;
      launch();
    },
    stop(): void {
      wanted = false;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      clearTimeout(stableTimer);
      restarts = 0;
      const current = child;
      child = undefined;
      current?.kill();
    },
    status: () => ({ held: restarts > maxRestarts, restarts }),
  };
}
