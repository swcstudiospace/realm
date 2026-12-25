// Filtering broker for a designated (session-wide) Muse SSH session (Phase 101 revised,
// V18-FDPASS pivot). The trusted ssh-session process listens on a per-session socket under
// /tmp and, for every accepted connection, dials the daemon control socket. The daemon trusts
// same-user clients for methods that are not tool calls, so the broker fails closed on the
// agent-to-daemon stream: it reads it as the control channel's newline-delimited frames and
// forwards, byte for byte, only the frames the confined `realm mcp` / `realm acp` child sends
// for its own workspace (see frameAllowed). Any other frame is never forwarded: it is answered
// POLICY_DENIED under its id when one is readable, after the replies still owed by the daemon,
// and the connection ends; with no readable id, or past the line cap, the connection is
// destroyed. Daemon-to-agent bytes pass unchanged. Where the kernel can restrict unix-socket
// connect (Landlock ABI 9) the confined agent holds a unix CONNECT grant for this broker path
// only, never for the daemon socket, so the broker process, outside the confined tree, is the
// sole dialer of the daemon. Without that right there is no CONNECT leg and the broker is
// advisory only (documented residual, audited by the caller).
// This module imports node builtins, core, the control wire format (src/daemon/channel.ts) and
// the session paths it already depends on, so both ends read a frame by one set of rules.

import { chmodSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { dialWithin } from "../core/timeout.js";
import {
  decodeRequest,
  encodeReply,
  isRecord,
  MAX_CONTROL_LINE_BYTES,
  parseControlSelection,
  replyForMalformedLine,
  type ControlId,
  type ControlRequest,
  type ControlSelection,
} from "../daemon/channel.js";
import { isSessionId, type EnvironmentLike } from "../session/paths.js";

const BROKER_DIR_MODE = 0o700;
const BROKER_SOCKET_MODE = 0o600;
// Bound for one upstream dial and for the stale-dir liveness probe.
const DIAL_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 1_000;

export interface StartBrokerOptions {
  readonly sessionId: string;
  // The canonical workspace root of the session: the only root a forwarded frame may name.
  readonly workspaceRoot: string;
  readonly upstreamSocketPath: string;
  readonly tmpRoot?: string;
  readonly env?: EnvironmentLike;
  readonly dialTimeoutMs?: number;
}

export interface BrokerHandle {
  readonly socketPath: string;
  close(): Promise<void> | void;
}

export type StartBroker = (options: StartBrokerOptions) => Promise<BrokerHandle> | BrokerHandle;

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// F-2: the per-user root must not be a predictable leaf under shared sticky /tmp,
// where another local uid can pre-create /tmp/realm-<uid> and every startBroker then
// fails closed with SCHEMA_INVALID while the foreign directory (which the victim
// cannot unlink under the sticky bit) stays in place, persistently DoS-ing all
// muse-ssh sessions for that uid. The default root is therefore a leaf under a
// private parent other uids cannot write into: XDG_RUNTIME_DIR (/run/user/<uid>,
// 0700) when present and private, else a 0700 leaf under HOME. When neither private
// parent is usable the default fails closed (SCHEMA_INVALID) instead of falling back
// to the predictable /tmp/realm-<uid> leaf. Also fails closed when no uid can be
// determined.
function currentUid(): number {
  if (typeof process.getuid === "function") {
    return process.getuid();
  }
  if (typeof (process as unknown as { geteuid?: () => number }).geteuid === "function") {
    return (process as unknown as { geteuid: () => number }).geteuid();
  }
  try {
    const info = userInfo();
    if (typeof info.uid === "number" && Number.isFinite(info.uid)) {
      return info.uid;
    }
  } catch {
    // fall through to the refusal below
  }
  throw makeRealmError("SCHEMA_INVALID");
}

function isPrivateDir(path: string, uid: number, require700: boolean): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid) {
      return false;
    }
    return require700 ? (stat.mode & 0o777) === 0o700 : (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function privateRootFor(uid: number, env?: EnvironmentLike): string | undefined {
  const runtimeDir = env?.["XDG_RUNTIME_DIR"];
  if (runtimeDir !== undefined && runtimeDir.startsWith("/") && isPrivateDir(runtimeDir, uid, true)) {
    return join(runtimeDir, `realm-${String(uid)}`);
  }
  let home: string | undefined = env?.["HOME"];
  if (env === undefined && (home === undefined || !home.startsWith("/"))) {
    try {
      home = userInfo().homedir;
    } catch {
      home = undefined;
    }
  }
  if (home !== undefined && home.startsWith("/") && isPrivateDir(home, uid, false)) {
    return join(home, ".realm-broker", `realm-${String(uid)}`);
  }
  return undefined;
}

function defaultBrokerRoot(env?: EnvironmentLike): string {
  const uid = currentUid();
  const root = privateRootFor(uid, env);
  if (root === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return root;
}

function resolveTmpRoot(provided: string | undefined, env?: EnvironmentLike): string {
  if (provided !== undefined) {
    return provided;
  }
  return defaultBrokerRoot(env);
}

// The resolved tmp root shared by the broker and the host trust check, so the two
// components never diverge on root resolution (F-2/F-6).
export function brokerTmpRootFor(tmpRoot?: string, env?: EnvironmentLike): string {
  return resolveTmpRoot(tmpRoot, env);
}

// The XDG_RUNTIME_DIR the broker root derives from, when the XDG branch of
// privateRootFor is the one taken for this env; otherwise undefined (the HOME
// branch, which every process with the same HOME derives identically).
// ssh-session puts this value into the session's mcpServers.realm env: Muse
// drops the inherited XDG_RUNTIME_DIR before spawning its MCP children, so
// without it the confined child derives the HOME broker root while the broker
// listens under the XDG root and the child fails closed (SCHEMA_INVALID)
// before initialize. Never throws: a derivation failure omits the env entry.
export function brokerRuntimeDirFor(env?: EnvironmentLike): string | undefined {
  const runtimeDir = env?.["XDG_RUNTIME_DIR"];
  if (runtimeDir === undefined || !runtimeDir.startsWith("/")) {
    return undefined;
  }
  let uid: number;
  try {
    uid = currentUid();
  } catch {
    return undefined;
  }
  return isPrivateDir(runtimeDir, uid, true) ? runtimeDir : undefined;
}

// The broker socket for one session: resolvedRoot/realm-broker-SESSION/broker.sock. When
// no tmpRoot is supplied, the root is the per-user private directory under
// XDG_RUNTIME_DIR or HOME (see defaultBrokerRoot), so a predictable leaf under shared
// sticky /tmp is not reachable by other uids (F-2); when neither private parent is
// usable the default fails closed instead of using /tmp. An explicit tmpRoot is used
// as-is for path derivation, but startBroker additionally requires it to be a 0700
// directory owned by euid, so the literal "/tmp" (1777 root-owned) is rejected with
// SCHEMA_INVALID and cannot start a broker. An id outside the safe set, or a relative
// root, is SCHEMA_INVALID.
export function brokerSocketPathFor(sessionId: string, tmpRoot?: string, env?: EnvironmentLike): string {
  const root = resolveTmpRoot(tmpRoot, env);
  if (!isSessionId(sessionId) || !root.startsWith("/")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return join(root, `realm-broker-${sessionId}`, "broker.sock");
}

function brokerDirFor(sessionId: string, tmpRoot: string): string {
  return join(tmpRoot, `realm-broker-${sessionId}`);
}

// Removes a stale broker path without following a planted symlink: a link is unlinked
// itself, anything else is removed recursively. Absence is fine.
function removeBrokerPath(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      unlinkSync(path);
    } else {
      rmSync(path, { recursive: true, force: true });
    }
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
}

// True only when a listener answers at socketPath (a successful dial). Any failure —
// including a dial timeout — means the directory is stale: a hung socket stub must not
// cause a permanent LOCK_CONFLICT by being treated as a live broker.
function brokerListenerLive(socketPath: string): Promise<boolean> {
  return dialWithin(socketPath, PROBE_TIMEOUT_MS, "TOOL_TIMEOUT").then(
    (socket) => {
      socket.destroy();
      return true;
    },
    () => false,
  );
}

// Creates the per-session broker directory at 0700. An existing directory is probed: a
// live listener refuses with LOCK_CONFLICT (another broker owns this session), while a
// refused or absent socket is stale, so its contents are cleaned and it is recreated.
function ensureBrokerDir(dir: string, socketPath: string) {
  let existed = false;
  try {
    mkdirSync(dir, { mode: BROKER_DIR_MODE });
  } catch (error) {
    if (errorCodeOf(error) !== "EEXIST") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    existed = true;
  }
  const finish = (): void => {
    if (existed) {
      removeBrokerPath(dir);
      try {
        mkdirSync(dir, { mode: BROKER_DIR_MODE });
      } catch {
        throw makeRealmError("SCHEMA_INVALID");
      }
    }
    try {
      chmodSync(dir, BROKER_DIR_MODE);
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
  };
  if (!existed) {
    finish();
    return Promise.resolve();
  }
  return brokerListenerLive(socketPath).then((live) => {
    if (live) {
      throw makeRealmError("LOCK_CONFLICT");
    }
    finish();
  });
}

function listenBounded(server: Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

function closeServerQuietly(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// The lease ops a host takes for itself (src/host/host-lease.ts). recover is the owner's, so it never passes.
const CHILD_LEASE_OPS: readonly unknown[] = ["status", "acquire", "renew", "release"];

// True for exactly the requests the confined stdio host sends (src/daemon/client.ts and the boot
// path in src/cli/stdio-host.ts): status, up, tool, capability-attach, host-boot and lease, each
// well-formed by the daemon's own frame check and naming no other workspace. A method not listed
// here, including one added to the daemon later, is refused.
function frameAllowed(request: ControlRequest, own: ControlSelection): boolean {
  const { method, params } = request;
  switch (method) {
    case "status":
    case "up":
    case "tool":
    case "capability-attach":
    case "host-boot":
    case "lease":
      break;
    default:
      return false;
  }
  let selection: ControlSelection | null;
  try {
    selection = parseControlSelection(method, params).selection;
  } catch {
    return false;
  }
  if (!isRecord(params)) {
    return false;
  }
  if (method === "up") {
    // The child's up names its root and nothing else: no graph id or tenancy of its choosing.
    return params["workspaceRoot"] === own.workspaceRoot && Object.keys(params).length === 1;
  }
  if (method === "host-boot") {
    return true;
  }
  return (
    selection !== null &&
    selection.workspaceRoot === own.workspaceRoot &&
    selection.sessionId === own.sessionId &&
    // Another host label would attach under that host's grants.
    (method !== "capability-attach" || params["host"] === "muse-ssh") &&
    (method !== "lease" || CHILD_LEASE_OPS.includes(params["op"]))
  );
}

// Judges one line (without its newline) as the daemon would read it. undefined forwards it; otherwise
// the line is refused, under the returned id, or with no answer when the id is null.
function refusalOf(line: Buffer, own: ControlSelection): { readonly id: ControlId | null } | undefined {
  const text = line.toString("utf8");
  let request: ControlRequest;
  try {
    request = decodeRequest(text);
  } catch {
    return { id: replyForMalformedLine(text)?.id ?? null };
  }
  return frameAllowed(request, own) ? undefined : { id: request.id };
}

// Splits the downstream stream into frames under the channel's line cap. Each allowed frame goes to
// forward with its newline; the first refused one goes to refuse and everything after it is dropped.
// An unterminated tail is never forwarded (the daemon would not dispatch it either).
function frameFilter(
  own: ControlSelection,
  forward: (frame: Buffer) => void,
  refuse: (id: ControlId | null) => void,
): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let size = 0;
  let refused = false;
  const stop = (id: ControlId | null): void => {
    refused = true;
    parts = [];
    refuse(id);
  };
  return (chunk: Buffer): void => {
    let start = 0;
    while (!refused && start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size > MAX_CONTROL_LINE_BYTES) {
        stop(null);
        return;
      }
      if (newline === -1) {
        parts.push(chunk.subarray(start));
        return;
      }
      const tail = chunk.subarray(start, newline + 1);
      const frame = parts.length === 0 ? tail : Buffer.concat([...parts, tail]);
      parts = [];
      size = 0;
      start = newline + 1;
      const refusal = refusalOf(frame.subarray(0, -1), own);
      if (refusal === undefined) {
        forward(frame);
      } else {
        stop(refusal.id);
      }
    }
  };
}

// Starts the broker for one session. The session directory is created at 0700 (stale
// contents recovered, a live listener refused), the socket is bound at 0600, and every
// accepted connection dials the upstream daemon socket within the dial bound, forwards
// the allowed frames up and pipes the replies down, with half-close propagation. An upstream dial failure destroys the
// downstream connection at once. close() destroys every active socket, closes the
// listener and removes the socket and its directory; it is idempotent and never throws:
// a cleanup failure must not mask the agent exit code (F-7).
//
// Residual availability note (F-5): if the private root under sticky /tmp is pre-created
// by another uid, startup fails closed with SCHEMA_INVALID and the foreign directory is
// left in place (the victim cannot remove another uid's directory), so that uid's
// session is DoS'd — but no hijack is possible because the foreign root is never
// trusted. This is inherent to a predictable path under a sticky-bit directory; the
// per-user private root confines it to a fail-closed refusal.
export async function startBroker(options: StartBrokerOptions): Promise<BrokerHandle> {
  const tmpRoot = resolveTmpRoot(options.tmpRoot, options.env);
  const socketPath = brokerSocketPathFor(options.sessionId, tmpRoot);
  const dialTimeoutMs = options.dialTimeoutMs ?? DIAL_TIMEOUT_MS;
  const own: ControlSelection = { workspaceRoot: options.workspaceRoot, sessionId: options.sessionId };
  if (
    !own.workspaceRoot.startsWith("/") ||
    !options.upstreamSocketPath.startsWith("/") ||
    !(dialTimeoutMs > 0) ||
    !Number.isFinite(dialTimeoutMs)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const dir = brokerDirFor(options.sessionId, tmpRoot);
  try {
    mkdirSync(tmpRoot, { recursive: true, mode: BROKER_DIR_MODE });
    const rootStat = lstatSync(tmpRoot);
    const euid = typeof (process as unknown as { geteuid?: () => number }).geteuid === "function" ? (process as unknown as { geteuid: () => number }).geteuid() : undefined;
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (euid !== undefined && rootStat.uid !== euid) || (rootStat.mode & 0o777) !== BROKER_DIR_MODE) {
      if (euid !== undefined && rootStat.uid === euid && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        try { chmodSync(tmpRoot, BROKER_DIR_MODE); } catch { throw makeRealmError("SCHEMA_INVALID"); }
      } else {
        throw makeRealmError("SCHEMA_INVALID");
      }
    }
  } catch (error) {
    if (error instanceof RealmError) throw error;
    throw makeRealmError("SCHEMA_INVALID");
  }
  await ensureBrokerDir(dir, socketPath);
  const actives = new Set<Socket>();
  let closed = false;
  const server: Server = createServer({ allowHalfOpen: true }, (downstream: Socket) => {
    actives.add(downstream);
    let upstream: Socket | undefined;
    let downstreamEnded = false;
    let upstreamEnded = false;
    // The POLICY_DENIED line owed to the client once the daemon's replies are through.
    let denial = "";
    downstream.on("end", () => {
      if (!downstreamEnded) {
        downstreamEnded = true;
        upstream?.end();
      }
    });
    downstream.on("error", () => {
      upstream?.destroy();
    });
    downstream.on("close", () => {
      actives.delete(downstream);
      if (!downstreamEnded) {
        upstream?.destroy();
      }
    });
    void dialWithin(options.upstreamSocketPath, dialTimeoutMs, "TOOL_TIMEOUT").then(
      (connected) => {
        upstream = connected;
        if (closed || downstream.destroyed) {
          connected.destroy();
          return;
        }
        actives.add(connected);
        connected.on("end", () => {
          if (!upstreamEnded) {
            upstreamEnded = true;
            downstream.end(denial);
          }
        });
        connected.on("error", () => {
          downstream.destroy();
        });
        connected.on("close", () => {
          actives.delete(connected);
          if (!upstreamEnded) {
            downstream.destroy();
          }
        });
        connected.pipe(downstream, { end: false });
        downstream.on(
          "data",
          frameFilter(
            own,
            (frame) => {
              if (!connected.write(frame)) {
                downstream.pause();
                connected.once("drain", () => {
                  downstream.resume();
                });
              }
            },
            (id) => {
              if (id === null) {
                downstream.destroy();
                connected.destroy();
                return;
              }
              denial = encodeReply({ id, error: { code: "POLICY_DENIED" } });
              connected.end();
            },
          ),
        );
        if (downstreamEnded) {
          connected.end();
        }
      },
      () => {
        downstream.destroy();
      },
    );
  });
  server.on("error", () => {
    for (const socket of [...actives]) {
      socket.destroy();
    }
  });
  try {
    await listenBounded(server, socketPath);
  } catch (error) {
    if (errorCodeOf(error) === "EADDRINUSE") {
      throw makeRealmError("LOCK_CONFLICT");
    }
    try { removeBrokerPath(dir); } catch { /* start error already decided */ }
    throw makeRealmError("SCHEMA_INVALID");
  }
  try {
    chmodSync(socketPath, BROKER_SOCKET_MODE);
  } catch {
    await closeServerQuietly(server);
    try { removeBrokerPath(dir); } catch { /* start error already decided */ }
    throw makeRealmError("SCHEMA_INVALID");
  }
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closePromise ??= ((): Promise<void> => {
      closed = true;
      for (const socket of [...actives]) {
        socket.destroy();
      }
      actives.clear();
      const done = closeServerQuietly(server);
      try {
        removeBrokerPath(dir);
      } catch {
        // Cleanup failure must not throw from close(): it would mask the agent exit
        // code the caller already decided.
      }
      return done;
    })();
    return closePromise;
  };
  return { socketPath, close };
}
