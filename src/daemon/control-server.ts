// The connection server of the control socket: it reads the frames of each connection, schedules each request as its method
// rule says (method-locks.ts), writes the replies and drains the requests in flight on stop. What a request does is the
// daemon's handler; this module holds no session state.

import { createServer, type Server, type Socket } from "node:net";
import { RealmError, stackFramesOf } from "../core/errors.js";
import { sleep } from "../core/timeout.js";
import type { Logger } from "../observe/logger.js";
import {
  createControlLineReader,
  decodeRequest,
  encodeReply,
  isControlMethod,
  oversizedLineReply,
  replyForMalformedLine,
  unknownMethodReply,
  type ControlMethod,
  type ControlReply,
  type ControlRequest,
} from "./channel.js";
import { METHOD_RULES } from "./method-locks.js";
import { refusalReply } from "./seams.js";

// The most unordered-method dispatches the daemon may have in flight at once, counted across every connection: a frame read
// past the bound waits for a slot before it is fired, so opening more connections (sendRequest dials a fresh one per
// request) cannot multiply the bound.
const MAX_IN_FLIGHT_FRAMES = 64;

export type KnownControlRequest = ControlRequest & { readonly method: ControlMethod };

export interface ControlServerOptions {
  // Bound for one socket read and for draining the requests in flight.
  readonly timeoutMs: number;
  readonly logger: Logger;
  readonly handle: (request: KnownControlRequest) => Promise<ControlReply>;
  // Called once an ordered request's reply is written. True ends that connection's reads: the daemon is stopping.
  readonly afterOrdered: () => boolean;
}

export interface ControlServer {
  readonly server: Server;
  // Opens the start gate: connections are served from now on.
  open(): void;
  // Fails the start gate: every waiting connection gets the start error as its refusal.
  fail(error: unknown): void;
  // Accepts no new connection and waits, within the bound, for every request in flight except up: the teardown that
  // follows interrupts a create in progress, so no container outlives the stop.
  drain(): Promise<void>;
}

// How the start gate settles: open for serving, or failed with the start error.
type GateOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

export function createControlServer(options: ControlServerOptions): ControlServer {
  const { timeoutMs, logger } = options;
  let draining = false;
  // Every request being handled that the drain waits for: all but up. The drain never waits for idle connections.
  const requests = new Set<Promise<void>>();
  let slotsTaken = 0;
  const slotWaiters: Array<() => void> = [];
  const completed = new WeakSet<Socket>();

  const acquireSlot = async (): Promise<void> => {
    while (slotsTaken >= MAX_IN_FLIGHT_FRAMES) {
      await new Promise<void>((resolve) => {
        slotWaiters.push(resolve);
      });
    }
    slotsTaken += 1;
  };

  // A reply that cannot be encoded is replaced by its refusal under the same id, so the peer always gets a catalogue answer
  // it can match to its request. A value outside the catalogue (one JSON cannot carry) is a fault of the daemon, so it is logged.
  const lineOf = (reply: ControlReply): string => {
    try {
      return encodeReply(reply);
    } catch (error: unknown) {
      if (!(error instanceof RealmError)) {
        logger.error("control.internal_error", { code: "INTERNAL_ERROR", frames: stackFramesOf(error) });
      }
      return encodeReply(refusalReply(reply.id, error));
    }
  };

  const endSocket = (socket: Socket, reply: ControlReply): void => {
    if (completed.has(socket)) {
      return;
    }
    completed.add(socket);
    socket.end(lineOf(reply));
  };

  const dropSocket = (socket: Socket): void => {
    if (completed.has(socket)) {
      return;
    }
    completed.add(socket);
    socket.destroy();
  };

  // Writes one reply line without ending the socket, so concurrent dispatches on one connection can each answer under their
  // request id. A socket already completed (ended, dropped after a peer error) takes no reply: the work still finishes,
  // nobody is left to answer.
  const writeReply = (socket: Socket, reply: ControlReply): void => {
    if (!completed.has(socket)) {
      socket.write(lineOf(reply));
    }
  };

  // A line that names no known method, or does not decode as a request, is refused without its text: the method is client text,
  // so the log says "unrecognized". Each such line is still one request, so it gets one control.request debug line (OBS-02).
  const refuseUnrecognized = (reply: ControlReply | null): ControlReply | null => {
    logger.debug("control.request", { method: "unrecognized" });
    const refused = reply?.error;
    if (refused !== undefined) {
      logger.warn("control.refused", { method: "unrecognized", code: refused.code });
    }
    return reply;
  };

  const answer = async (socket: Socket, request: KnownControlRequest): Promise<void> => {
    try {
      writeReply(socket, await options.handle(request));
    } catch (error: unknown) {
      // handle turns refusals into replies; a throw here can only come from writing to a socket the peer abandoned,
      // which the socket error handler already drops.
      writeReply(socket, refusalReply(request.id, error));
    }
  };

  // Serves every frame one connection carries. The connection stays open across frames: a client that sends one request and
  // closes (sendRequest) is the degenerate case, and a client that pipelines tool frames sees them execute concurrently,
  // each replied by id on completion.
  const serveOne = async (socket: Socket): Promise<void> => {
    if (draining) {
      dropSocket(socket);
      return;
    }
    const pending = new Set<Promise<void>>();
    const fire = (request: KnownControlRequest): Promise<void> => {
      const task: Promise<void> = answer(socket, request).finally(() => {
        pending.delete(task);
        requests.delete(task);
      });
      pending.add(task);
      if (request.method !== "up") {
        requests.add(task);
      }
      return task;
    };
    try {
      const reader = createControlLineReader(socket);
      for (;;) {
        const read = await reader.next(timeoutMs);
        if (!read.ok) {
          if (read.reason === "oversized") {
            // An oversized line is never dispatched: refuse it with a null-id reply, then close.
            endSocket(socket, oversizedLineReply());
          }
          break;
        }
        let request: ControlRequest;
        try {
          request = decodeRequest(read.line);
        } catch {
          const reply = refuseUnrecognized(replyForMalformedLine(read.line));
          if (reply === null) {
            dropSocket(socket);
            break;
          }
          writeReply(socket, reply);
          continue;
        }
        if (!isControlMethod(request.method)) {
          const reply = refuseUnrecognized(unknownMethodReply(request.id));
          if (reply === null) {
            dropSocket(socket);
            break;
          }
          writeReply(socket, reply);
          continue;
        }
        const known: KnownControlRequest = { ...request, method: request.method };
        if (METHOD_RULES[known.method].ordered) {
          await Promise.allSettled([...pending]);
          await fire(known);
          if (options.afterOrdered()) {
            break;
          }
        } else {
          await acquireSlot();
          void fire(known).finally(() => {
            slotsTaken -= 1;
            slotWaiters.shift()?.();
          });
        }
      }
    } catch (error: unknown) {
      // A read timeout (or any read failure) must not end the socket while pipelined dispatches are still in flight: drain
      // them first so their replies are written, as the closed path does in finally.
      await Promise.allSettled([...pending]);
      endSocket(socket, refusalReply(null, error));
    } finally {
      await Promise.allSettled([...pending]);
      if (!completed.has(socket)) {
        completed.add(socket);
        socket.end();
      }
    }
  };

  // The gate settles with a result and never rejects: a failed start reaches each connection waiting on it as a typed
  // refusal, so no connection needs a rejection handler.
  let settleGate!: (outcome: GateOutcome) => void;
  const gate = new Promise<GateOutcome>((resolve) => {
    settleGate = resolve;
  });

  const track = async (socket: Socket): Promise<void> => {
    const outcome = await gate;
    if (!outcome.ok) {
      endSocket(socket, refusalReply(null, outcome.error));
      return;
    }
    await serveOne(socket);
  };

  const server: Server = createServer((socket: Socket) => {
    // An error on a served socket (a client killed in the middle of its request, a reset or a broken pipe while the reply is
    // written) belongs to that one connection. The read helper removes its own error listener once the request line is read, so
    // without this one Node rethrows the error as an uncaught exception and the daemon, with its sandboxes, dies because a peer
    // went away. Nobody is left to answer, so the socket is dropped, which also stops a pending reply from being written to it;
    // the work the request started continues. Failures of the listening server are handled by the daemon.
    socket.on("error", () => {
      dropSocket(socket);
    });
    // track answers every path itself; this catch only turns an unexpected rejection into a refusal.
    void track(socket).catch((error: unknown) => {
      endSocket(socket, refusalReply(null, error));
    });
  });

  return {
    server,
    open: () => {
      settleGate({ ok: true });
    },
    fail: (error) => {
      settleGate({ ok: false, error });
    },
    drain: async () => {
      draining = true;
      const deadline = Date.now() + timeoutMs;
      while (requests.size > 0 && Date.now() < deadline) {
        await sleep(5);
      }
    },
  };
}
