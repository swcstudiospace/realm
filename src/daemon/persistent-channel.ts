// The persistent control transport (V18-FDPASS): many pipelined requests over one
// already-connected control socket (the dialDaemonSocket connection channel.ts hands an
// fd-inheritance caller, or the fd-inherited socket itself), demultiplexed by the wire ids
// assigned here. The framing primitives stay in channel.ts (encodeRequest/decodeReply, the
// line cap, the bounded write and the one-shot exchange); this module owns only the
// per-socket demultiplexing state. It dials no path and reads no environment.
//
// One persistent control connection's demultiplexing state (V18-FDPASS). Replies are matched
// to requests by the wire id this module assigns per socket, never by the caller's id: two
// clients sharing one inherited transport (the ensure probe, then the real attach) each start
// their ids at 1, so caller ids would collide while wire ids cannot. The resolved reply
// carries the caller's id again. A terminal failure (peer close, socket error, oversized or
// undecodable reply) rejects every in-flight request with that failure's catalogue code as a
// SentRequestError, and every later request on the socket fails at once with the same code as
// a plain RealmError, the code a failed dial would have carried.

import type { Socket } from "node:net";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import {
  decodeReply,
  encodeRequest,
  ioFailure,
  MAX_CONTROL_LINE_BYTES,
  SOCKET_TIMEOUT_MS,
  SentRequestError,
  writeBounded,
  type ControlReply,
  type ControlRequest,
  type SendOptions,
} from "./channel.js";

interface PersistentPending {
  readonly wireId: number;
  resolve: (reply: ControlReply) => void;
  reject: (error: unknown) => void;
}
interface PersistentState {
  buffer: Buffer;
  entries: PersistentPending[];
  nextWireId: number;
  failureCode: ErrorCode | undefined;
}
const persistentRegistry: { socket: Socket; state: PersistentState }[] = [];
function failPersistent(socket: Socket, state: PersistentState, code: ErrorCode): void {
  if (state.failureCode !== undefined) {
    return;
  }
  state.failureCode = code;
  const at = persistentRegistry.findIndex((entry) => entry.socket === socket);
  if (at !== -1) {
    persistentRegistry.splice(at, 1);
  }
  const entries = state.entries;
  state.entries = [];
  for (const entry of entries) {
    entry.reject(new SentRequestError(code));
  }
}
function persistentStateOf(socket: Socket): PersistentState {
  const existing = persistentRegistry.find((entry) => entry.socket === socket);
  if (existing !== undefined) {
    return existing.state;
  }
  const state: PersistentState = { buffer: Buffer.alloc(0), entries: [], nextWireId: 0, failureCode: undefined };
  persistentRegistry.push({ socket, state });
  const fail = (code: ErrorCode): void => {
    failPersistent(socket, state, code);
  };
  socket.on("data", (chunk: unknown) => {
    if (state.failureCode !== undefined) {
      return;
    }
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    state.buffer = state.buffer.length === 0 ? bytes : Buffer.concat([state.buffer, bytes]);
    for (;;) {
      const end = state.buffer.indexOf(0x0a);
      if (end === -1) {
        if (state.buffer.length > MAX_CONTROL_LINE_BYTES) {
          fail("SCHEMA_INVALID");
          socket.destroy();
        }
        return;
      }
      const line = state.buffer.subarray(0, end);
      state.buffer = state.buffer.subarray(end + 1);
      if (line.length > MAX_CONTROL_LINE_BYTES) {
        fail("SCHEMA_INVALID");
        socket.destroy();
        return;
      }
      let reply: ControlReply;
      try {
        reply = decodeReply(line.toString("utf8"));
      } catch {
        fail("SCHEMA_INVALID");
        socket.destroy();
        return;
      }
      if (typeof reply.id !== "number") {
        continue;
      }
      const entryAt = state.entries.findIndex((entry) => entry.wireId === reply.id);
      if (entryAt === -1) {
        continue;
      }
      const entry = state.entries[entryAt];
      state.entries.splice(entryAt, 1);
      if (entry !== undefined) {
        entry.resolve(reply);
      }
    }
  });
  socket.once("error", (cause: unknown) => {
    fail(ioFailure(cause).code);
  });
  socket.once("close", () => {
    fail("REALM_NOT_ACTIVE");
  });
  socket.once("end", () => {
    fail("REALM_NOT_ACTIVE");
  });
  if (socket.destroyed) {
    fail("REALM_NOT_ACTIVE");
  }
  return state;
}
// Sends one request over an already-connected socket and resolves with its reply, matched by
// wire id (see PersistentPending above), so several requests pipeline over the one connection.
// Each leg is bounded by timeoutMs (default SOCKET_TIMEOUT_MS). A failure after the write is a
// SentRequestError, as in sendRequest; a failure before it, a closed socket, and every later
// request on a failed socket fail with the plain catalogue code a dial failure would carry
// (REALM_NOT_ACTIVE when the peer went away).
export async function sendRequestOnSocket(
  socket: Socket,
  request: ControlRequest,
  options?: SendOptions,
) {
  const timeoutMs = options?.timeoutMs ?? SOCKET_TIMEOUT_MS;
  const state = persistentStateOf(socket);
  if (state.failureCode !== undefined) {
    throw makeRealmError(state.failureCode);
  }
  state.nextWireId += 1;
  const wireId = state.nextWireId;
  const wire: ControlRequest =
    request.params === undefined
      ? { id: wireId, method: request.method }
      : { id: wireId, method: request.method, params: request.params };
  const line = encodeRequest(wire);
  const entry: PersistentPending = { wireId, resolve: () => undefined, reject: () => undefined };
  const replyPromise = new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  replyPromise.catch(() => undefined);
  state.entries.push(entry);
  const dropEntry = (): void => {
    const at = state.entries.indexOf(entry);
    if (at !== -1) {
      state.entries.splice(at, 1);
    }
  };
  try {
    await writeBounded(socket, line, timeoutMs);
  } catch (error: unknown) {
    dropEntry();
    failPersistent(socket, state, ioFailure(error).code);
    throw ioFailure(error);
  }
  try {
    const reply = (await withTimeout(replyPromise, timeoutMs, "TOOL_TIMEOUT")) as ControlReply;
    return { ...reply, id: request.id };
  } catch (error: unknown) {
    dropEntry();
    throw new SentRequestError(ioFailure(error).code);
  }
}