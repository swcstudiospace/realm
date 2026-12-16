// The ssh-session byte-proxy broker (Phase 101 revised): a byte-transparent pipe between a
// per-session /tmp socket and the daemon control socket. Hermetic: temp roots and echo
// upstream servers on real unix sockets; no daemon, no confinement launcher.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brokerRuntimeDirFor, brokerSocketPathFor, startBroker } from "../../src/cli/ssh-broker.js";
import { RealmError } from "../../src/core/errors.js";

const SESSION_ID = "p0123456789ab";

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
  const broker = await startBroker({ sessionId: SESSION_ID, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    const dir = dirname(broker.socketPath);
    assert.equal(broker.socketPath, brokerSocketPathFor(SESSION_ID, root));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(broker.socketPath).mode & 0o777, 0o600);
    assert.equal(await exchange(broker.socketPath, "ping-1"), "ping-1");
    assert.equal(await exchange(broker.socketPath, "a second frame"), "a second frame");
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
  const broker = await startBroker({ sessionId: SESSION_ID, upstreamSocketPath: upstreamPath, tmpRoot: root });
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
        socket.end("ping");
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
  const broker = await startBroker({ sessionId: SESSION_ID, upstreamSocketPath: upstreamPath, tmpRoot: root });
  try {
    assert.equal(existsSync(join(dir, "stale.txt")), false);
    assert.equal(await exchange(broker.socketPath, "recovered"), "recovered");
  } finally {
    await broker.close();
    await closeServer(upstream);
    rmSync(root, { recursive: true, force: true });
  }
});

void test("broker refuses a second start while a listener owns the session, and restarts after close", async () => {
  const root = tmpRoot();
  const options = { sessionId: SESSION_ID, upstreamSocketPath: join(root, "upstream.sock"), tmpRoot: root };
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
