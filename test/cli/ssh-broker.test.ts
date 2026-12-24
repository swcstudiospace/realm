// The ssh-session broker (Phase 101 revised): a filtering relay between a per-session socket
// and the daemon control socket, forwarding only the confined child's frames. Hermetic: temp roots and echo
// upstream servers on real unix sockets; no daemon, no confinement launcher.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brokerRuntimeDirFor, brokerSocketPathFor, startBroker } from "../../src/cli/ssh-broker.js";
import { RealmError } from "../../src/core/errors.js";
import { MAX_CONTROL_LINE_BYTES } from "../../src/daemon/channel.js";

const SESSION_ID = "p0123456789ab";
const WORKSPACE = "/work/project";
const SELECTION = { workspaceRoot: WORKSPACE, sessionId: SESSION_ID };

function frame(method: string, params: unknown, id = 1): string {
  return `${JSON.stringify({ id, method, params })}\n`;
}

const STATUS = frame("status", { selection: SELECTION });

function denied(id: number): string {
  return `${JSON.stringify({ id, error: { code: "POLICY_DENIED" } })}\n`;
}

// Writes the chunks with a turn between them, then collects everything until the broker closes.
function converse(socketPath: string, chunks: readonly string[], halfClose = false): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const received: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("the broker did not close within the bound"));
    }, 3_000);
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
    });
    // A destroyed connection may surface as a write error; the close below settles the call.
    socket.on("error", () => undefined);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(received).toString("utf8"));
    });
    socket.once("connect", () => {
      const send = (index: number): void => {
        const chunk = chunks[index];
        if (chunk === undefined) {
          if (halfClose) {
            socket.end();
          }
          return;
        }
        socket.write(chunk);
        setTimeout(send, 20, index + 1);
      };
      send(0);
    });
  });
}

// A broker over an echo upstream that records every byte it is sent.
async function withRecordingBroker(run: (socketPath: string, forwarded: () => string) => Promise<void>): Promise<void> {
  const root = tmpRoot();
  const upstreamPath = join(root, "upstream.sock");
  const received: Buffer[] = [];
  const upstream = createServer((socket: Socket) => {
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
    });
    socket.pipe(socket);
  });
  await listenOn(upstream, upstreamPath);
  const broker = await startBroker({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    await run(broker.socketPath, () => Buffer.concat(received).toString("utf8"));
  } finally {
    await broker.close();
    await closeServer(upstream);
    rmSync(root, { recursive: true, force: true });
  }
}

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "realm-broker-test-"));
}

function listenOn(server: Server, path: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

async function echoUpstream(path: string): Promise<Server> {
  const server = createServer((socket: Socket) => {
    socket.pipe(socket);
  });
  await listenOn(server, path);
  return server;
}

function exchange(socketPath: string, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("exchange timed out"));
    }, 3_000);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length >= payload.length) {
        clearTimeout(timer);
        socket.end();
        resolve(text);
      }
    });
    socket.once("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      socket.write(payload);
    });
  });
}

function closedWithin(socket: Socket): Promise<void> {
  socket.on("error", () => undefined);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("socket did not close within the bound"));
    }, 3_000);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

void test("brokerSocketPathFor derives the private-root per-session path and refuses unsafe session ids", () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "realm-broker-runtime-"));
  chmodSync(runtimeDir, 0o700);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  assert.equal(
    brokerSocketPathFor(SESSION_ID, undefined, { XDG_RUNTIME_DIR: runtimeDir }),
    join(runtimeDir, `realm-${String(uid)}`, `realm-broker-${SESSION_ID}`, "broker.sock"),
  );
  const notPrivate = mkdtempSync(join(tmpdir(), "realm-broker-notprivate-"));
  chmodSync(notPrivate, 0o775);
  assert.throws(
    () => brokerSocketPathFor(SESSION_ID, undefined, { XDG_RUNTIME_DIR: notPrivate, HOME: notPrivate }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  rmSync(notPrivate, { recursive: true, force: true });
  rmSync(runtimeDir, { recursive: true, force: true });
  assert.equal(brokerSocketPathFor(SESSION_ID, "/tmp"), `/tmp/realm-broker-${SESSION_ID}/broker.sock`);
  assert.equal(brokerSocketPathFor(SESSION_ID, "/tmp/root"), `/tmp/root/realm-broker-${SESSION_ID}/broker.sock`);
  for (const bad of ["", "../evil", "a/b", "two words", ".hidden"]) {
    assert.throws(
      () => brokerSocketPathFor(bad),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  }
});

void test("brokerRuntimeDirFor returns only the private XDG branch value, else undefined", () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "realm-broker-runtime-"));
  chmodSync(runtimeDir, 0o700);
  assert.equal(brokerRuntimeDirFor({ XDG_RUNTIME_DIR: runtimeDir }), runtimeDir);
  const notPrivate = mkdtempSync(join(tmpdir(), "realm-broker-notprivate-"));
  chmodSync(notPrivate, 0o775);
  assert.equal(brokerRuntimeDirFor({ XDG_RUNTIME_DIR: notPrivate }), undefined);
  assert.equal(brokerRuntimeDirFor({}), undefined);
  assert.equal(brokerRuntimeDirFor({ XDG_RUNTIME_DIR: "relative/dir" }), undefined);
  assert.equal(brokerRuntimeDirFor({ XDG_RUNTIME_DIR: "/no/such/realm-dir-xyz" }), undefined);
  assert.equal(brokerRuntimeDirFor(undefined), undefined);
  rmSync(notPrivate, { recursive: true, force: true });
  rmSync(runtimeDir, { recursive: true, force: true });
});

void test("broker echoes bytes through the upstream on repeated connections, guards modes, and close removes socket and dir", async () => {
  const root = tmpRoot();
  const upstreamPath = join(root, "upstream.sock");
  const upstream = await echoUpstream(upstreamPath);
  const broker = await startBroker({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    const dir = dirname(broker.socketPath);
    assert.equal(broker.socketPath, brokerSocketPathFor(SESSION_ID, root));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(broker.socketPath).mode & 0o777, 0o600);
    assert.equal(await exchange(broker.socketPath, STATUS), STATUS);
    const second = frame("status", { selection: SELECTION }, 2);
    assert.equal(await exchange(broker.socketPath, second), second);
  } finally {
    await broker.close();
    await broker.close();
    await closeServer(upstream);
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(existsSync(broker.socketPath), false);
  assert.equal(existsSync(dirname(broker.socketPath)), false);
});

void test("broker destroys the downstream connection quickly when the upstream refuses", async () => {
  const root = tmpRoot();
  const broker = await startBroker({
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
    upstreamSocketPath: join(root, "no-such-upstream.sock"),
    tmpRoot: root,
  });
  try {
    const client = createConnection(broker.socketPath);
    const closed = closedWithin(client);
    client.write("hello");
    await closed;
    assert.equal(client.destroyed, true);
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("broker propagates a client half-close: the upstream sees end and its reply still reaches the client", async () => {
  const root = tmpRoot();
  const upstreamPath = join(root, "upstream.sock");
  let upstreamEnded = false;
  const upstream = createServer((socket: Socket) => {
    socket.resume();
    socket.on("end", () => {
      upstreamEnded = true;
      socket.end("bye");
    });
  });
  await listenOn(upstream, upstreamPath);
  const broker = await startBroker({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(broker.socketPath);
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("half-close reply timed out"));
      }, 3_000);
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      socket.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.once("end", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      socket.once("connect", () => {
        socket.end(STATUS);
      });
    });
    assert.equal(upstreamEnded, true);
    assert.equal(reply, "bye");
  } finally {
    await broker.close();
    await closeServer(upstream);
    rmSync(root, { recursive: true, force: true });
  }
});

void test("broker recovers a stale session directory: dead socket and leftover contents are cleaned", async () => {
  const root = tmpRoot();
  const dir = join(root, `realm-broker-${SESSION_ID}`);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "stale.txt"), "leftover");
  writeFileSync(join(dir, "broker.sock"), "not a socket");
  const upstreamPath = join(root, "upstream.sock");
  const upstream = await echoUpstream(upstreamPath);
  const broker = await startBroker({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    assert.equal(existsSync(join(dir, "stale.txt")), false);
    assert.equal(await exchange(broker.socketPath, STATUS), STATUS);
  } finally {
    await broker.close();
    await closeServer(upstream);
    rmSync(root, { recursive: true, force: true });
  }
});

void test("broker refuses a second start while a listener owns the session, and restarts after close", async () => {
  const root = tmpRoot();
  const options = { sessionId: SESSION_ID, workspaceRoot: WORKSPACE, upstreamSocketPath: join(root, "upstream.sock"), tmpRoot: root };
  const first = await startBroker(options);
  await assert.rejects(
    startBroker(options),
    (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
  );
  assert.equal(existsSync(first.socketPath), true);
  await first.close();
  const second = await startBroker(options);
  await second.close();
  rmSync(root, { recursive: true, force: true });
});

void test("broker forwards every request the confined child sends byte for byte", async () => {
  const report = { schemaVersion: 1 };
  const frames = [
    STATUS,
    frame("up", { workspaceRoot: WORKSPACE }),
    // Non-canonical spacing and escapes survive: the frame is relayed, not re-encoded.
    `{ "id": "a", "method": "tool", "params": { "tool": { "name": "exec", "text": "\\u00e9 é" }, "selection": ${JSON.stringify(SELECTION)} } }\n`,
    frame("capability-attach", { selection: SELECTION, host: "muse-ssh" }),
    frame("host-boot", { report }),
    frame("lease", { selection: SELECTION, op: "acquire", holder: "muse-ssh" }),
  ];
  await withRecordingBroker(async (socketPath, forwarded) => {
    const sent = frames.join("");
    assert.equal(await converse(socketPath, [sent], true), sent);
    assert.equal(forwarded(), sent);
  });
});

void test("broker refuses with POLICY_DENIED every frame outside the child's own requests and never forwards it", async () => {
  const foreign = { workspaceRoot: "/work/other", sessionId: SESSION_ID };
  const refused: readonly (readonly [string, unknown])[] = [
    ["break-glass-approve", { selection: SELECTION }],
    ["break-glass", { selection: SELECTION }],
    ["down", { selection: SELECTION }],
    ["egress-phase", { selection: SELECTION, phase: "build" }],
    ["session-budgets", { selection: SELECTION }],
    ["rollback-execute", { selection: SELECTION, toSeq: 0, planDigest: "0".repeat(64) }],
    ["crew", { op: "status" }],
    ["no-such-method", { selection: SELECTION }],
    ["status", { selection: foreign }],
    ["status", { selection: { workspaceRoot: WORKSPACE, sessionId: "pffffffffffff" } }],
    ["status", undefined],
    ["up", { workspaceRoot: "/work/other" }],
    ["up", { workspaceRoot: WORKSPACE, graphId: "g1" }],
    ["tool", { selection: foreign, tool: {} }],
    ["capability-attach", { selection: SELECTION, host: "omp" }],
    ["lease", { selection: SELECTION, op: "recover" }],
  ];
  await withRecordingBroker(async (socketPath, forwarded) => {
    for (const [method, params] of refused) {
      assert.equal(await converse(socketPath, [frame(method, params, 7)]), denied(7), `${method} ${JSON.stringify(params)}`);
    }
    // A repeated key is read as the daemon reads it: the last one wins.
    const twice = `{"id":7,"method":"status","method":"down","params":{"selection":${JSON.stringify(SELECTION)}}}\n`;
    assert.equal(await converse(socketPath, [twice]), denied(7));
    assert.equal(forwarded(), "");
  });
});

void test("broker judges split and concatenated frames one line at a time", async () => {
  const down = frame("down", { selection: SELECTION }, 2);
  await withRecordingBroker(async (socketPath, forwarded) => {
    assert.equal(await converse(socketPath, [STATUS.slice(0, 9), STATUS.slice(9)], true), STATUS);
    assert.equal(forwarded(), STATUS);
  });
  await withRecordingBroker(async (socketPath, forwarded) => {
    // The allowed frame is answered first; the refusal follows it and nothing after the refused line passes.
    assert.equal(await converse(socketPath, [`${STATUS}${down}${STATUS}`]), `${STATUS}${denied(2)}`);
    assert.equal(forwarded(), STATUS);
  });
  await withRecordingBroker(async (socketPath, forwarded) => {
    assert.equal(await converse(socketPath, [down.slice(0, 12), down.slice(12)]), denied(2));
    assert.equal(forwarded(), "");
  });
});

void test("broker destroys the connection, forwarding nothing, when no id can be read", async () => {
  const unreadable = [
    "not a frame\n",
    // Two requests on one line.
    `${STATUS.trimEnd()}${frame("down", { selection: SELECTION })}`,
    `${JSON.stringify({ method: "down" })}\n`,
    // Past the line cap, with and without its newline.
    "x".repeat(MAX_CONTROL_LINE_BYTES + 1),
    frame("tool", { selection: SELECTION, tool: "x".repeat(MAX_CONTROL_LINE_BYTES) }),
  ];
  await withRecordingBroker(async (socketPath, forwarded) => {
    for (const payload of unreadable) {
      assert.equal(await converse(socketPath, [payload]), "");
    }
    // An unterminated tail is dropped at half-close.
    assert.equal(await converse(socketPath, [STATUS.trimEnd()], true), "");
    assert.equal(forwarded(), "");
  });
});
