// Control channel tests (RT-06, P6-D2, P6-D3, P6-D10, P6-D11). Every test drives the
// real module: NDJSON framing over live Unix sockets, catalogue-code-only failures,
// timeout bounds, and the 0700/0600 filesystem guards. No live daemon is started.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RealmError, ERROR_CATALOGUE, type ErrorCode } from "../../src/core/errors.js";
import {
  DaemonAbsentError,
  CONTROL_METHODS,
  MAX_CONTROL_LINE_BYTES,
  oversizedLineReply,
  createControlLineReader,
  CONTROL_TIMEOUT_MS,
  type ControlMethod,
  SOCKET_TIMEOUT_MS,
  chmodSocket,
  decodeReply,
  decodeRequest,
  encodeReply,
  encodeRequest,
  ensureSocketDir,
  isControlMethod,
  replyForMalformedLine,
  sendRequest,
  SentRequestError,
  unknownMethodReply,
  parseControlSelection,
} from "../../src/daemon/channel.js";
import { validate } from "../../src/contract/validate.js";
import { TOOL_CALL_TIMEOUT_MS } from "../../src/tools/dispatch.js";
import { TEARDOWN_TIMEOUT_MS } from "../../src/lifecycle/bounds.js";
import { DAEMON_REPLY_ALLOWANCE_MS } from "../../src/daemon/sessions.js";

const SECRET = "sk-test-0123456789abcdefghijkl";

function assertRefusesSchemaInvalid(action: () => unknown): void {
  assert.throws(
    action,
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
}

async function assertRejectsSchemaInvalid(action: () => Promise<unknown>): Promise<void> {
  await assert.rejects(
    action(),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
}

function scratchBase(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-channel-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

async function listenUnix(t: TestContext, server: Server): Promise<string> {
  const socketPath = join(scratchBase(t), "control.sock");
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
  });
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  return socketPath;
}

async function startServer(t: TestContext, respond: (line: string) => string): Promise<string> {
  return listenUnix(
    t,
    createServer((socket) => {
      let text = "";
      socket.on("data", (chunk) => {
        text += String(chunk);
        const end = text.indexOf("\n");
        if (end === -1) {
          return;
        }
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        socket.write(respond(line));
        socket.end();
      });
    }),
  );
}

void test("RT-06: requests and replies round-trip over a live socket with matching ids for every control method (P6-D2)", async (t) => {
  const socketPath = await startServer(t, (line) => {
    const request = decodeRequest(line);
    if (!isControlMethod(request.method)) {
      return encodeReply(unknownMethodReply(request.id));
    }
    return encodeReply({ id: request.id, result: { method: request.method } });
  });
  let nextId = 1;
  for (const method of CONTROL_METHODS) {
    const id = nextId;
    nextId += 1;
    const reply = await sendRequest(socketPath, { id, method });
    assert.equal(reply.id, id);
    assert.deepEqual(reply.result, { method });
  }
});

void test("RT-06: the control methods are exactly status, up, down, doctor, tool, metrics, broker, host-boot, egress-phase, capability-attach, desktop-attach, rollback-plan, rollback-execute, snapshot-boundary, lease, verify-clean, break-glass, break-glass-approve, directory-grants, directory-grants-admin, confinement-proof, crew, session-budgets and dataplane, and tool outlasts one dispatcher call (P6-D2, P6-D12)", () => {
  assert.deepEqual(
    [...CONTROL_METHODS].sort(),
    ["break-glass", "break-glass-approve", "broker", "capability-attach", "confinement-proof", "crew", "dataplane", "desktop-attach", "directory-grants", "directory-grants-admin", "doctor", "down", "egress-phase", "host-boot", "lease", "metrics", "rollback-execute", "rollback-plan", "session-budgets", "snapshot-boundary", "status", "tool", "up", "verify-clean"],
  );
  assert.ok(
    CONTROL_TIMEOUT_MS.tool > TOOL_CALL_TIMEOUT_MS,
    "a tool request must outlast one dispatcher call",
  );
});

void test("RT-06: the up request outlasts the policy startup budget by a positive margin, and the other methods keep their bounds", () => {
  const policy = validate("policy", {});
  assert.ok(policy.ok, "an empty policy resolves to the schema defaults");
  assert.ok(
    CONTROL_TIMEOUT_MS.up > policy.value.startupBudgetMs,
    "an up request must not time out inside the default startup budget",
  );
  assert.equal(CONTROL_TIMEOUT_MS.status, 5_000);
  // The down bound follows the teardown bound: the bound, the reply allowance twice (the waiter check in releaseSession), and DOWN_QUEUE_WAIT_MS of queue wait (58 evidence: 5 s blew under load).
  // Mirrors DOWN_QUEUE_WAIT_MS in src/daemon/channel.ts (not exported there).
  const DOWN_QUEUE_WAIT_MS = 30_000;
  assert.equal(CONTROL_TIMEOUT_MS.down, TEARDOWN_TIMEOUT_MS + 2 * DAEMON_REPLY_ALLOWANCE_MS + DOWN_QUEUE_WAIT_MS);
  assert.equal(CONTROL_TIMEOUT_MS.doctor, 60_000);
  assert.equal(CONTROL_TIMEOUT_MS.tool, TOOL_CALL_TIMEOUT_MS + 10_000);
  assert.equal(CONTROL_TIMEOUT_MS["host-boot"], 5_000);
  assert.equal(CONTROL_TIMEOUT_MS["capability-attach"], 5_000);
  assert.equal(CONTROL_TIMEOUT_MS.broker, 5_000);
});

void test("RT-06: the schema maximum of startupBudgetMs equals its default and the channel's mirrored default, and the up request outlasts it plus the reply margin", () => {
  // Mirrors UP_REPLY_MARGIN_MS in src/daemon/channel.ts (not exported there).
  const UP_REPLY_MARGIN_MS = 30_000;
  // The compiled test lives in dist/test/daemon, so three levels up is the repository root.
  const schemaPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "src",
    "core",
    "policy.schema.json",
  );
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    properties: { startupBudgetMs: { maximum: number; default: number } };
  };
  const { maximum, default: budgetDefault } = schema.properties.startupBudgetMs;
  assert.equal(maximum, budgetDefault);
  assert.equal(CONTROL_TIMEOUT_MS.up - UP_REPLY_MARGIN_MS, maximum);
  assert.ok(maximum + UP_REPLY_MARGIN_MS <= CONTROL_TIMEOUT_MS.up);
});

void test("RT-06: a request line over MAX_CONTROL_LINE_BYTES is refused with a null-id SCHEMA_INVALID and never reaches the dispatcher (P6-D2, P6-D12)", async (t) => {
  const dispatched: string[] = [];
  const socketPath = await listenUnix(
    t,
    createServer((socket) => {
      // The same read-then-dispatch order the daemon uses: an oversized line is refused before any dispatch.
      void createControlLineReader(socket).next(SOCKET_TIMEOUT_MS)
        .then((read) => {
          if (!read.ok) {
            socket.end(encodeReply(oversizedLineReply()));
            return;
          }
          dispatched.push(read.line);
          socket.end(encodeReply({ id: 1, result: {} }));
        })
        .catch(() => {
          socket.destroy();
        });
    }),
  );
  const raw = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let text = "";
    socket.on("data", (chunk) => {
      text += String(chunk);
      const end = text.indexOf("\n");
      if (end !== -1) {
        socket.destroy();
        resolve(text.slice(0, end));
      }
    });
    socket.once("error", reject);
    socket.write(`${"x".repeat(MAX_CONTROL_LINE_BYTES + 1)}\n`);
  });
  assert.deepEqual(decodeReply(raw), { id: null, error: { code: "SCHEMA_INVALID" } });
  assert.deepEqual(dispatched, []);
});

void test("RT-06: an unknown method replies with a catalogue code, never a raw message (P6-D2)", async (t) => {
  const socketPath = await startServer(t, (line) => {
    const request = decodeRequest(line);
    if (!isControlMethod(request.method)) {
      return encodeReply(unknownMethodReply(request.id));
    }
    return encodeReply({ id: request.id, result: {} });
  });
  const reply = await sendRequest(socketPath, { id: 41, method: "restart-everything" });
  assert.equal(reply.id, 41);
  assert.equal(reply.result, undefined);
  assert.ok(reply.error !== undefined, "unknown method must answer with an error reply");
  assert.equal(reply.error.code, "SCHEMA_INVALID");
  assert.ok(reply.error.code in ERROR_CATALOGUE, "error code must come from the catalogue");
  assert.deepEqual(Object.keys(reply).sort(), ["error", "id"]);
  assert.deepEqual(Object.keys(reply.error).sort(), ["code"]);
});

void test("RT-06: encoding a reply with a non-catalogue code is refused, and decoding one throws SCHEMA_INVALID (P6-D2)", () => {
  const bogus = "BOGUS" as unknown as ErrorCode;
  assertRefusesSchemaInvalid(() => {
    encodeReply({ id: 1, error: { code: bogus } });
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":1,"error":{"code":"BOGUS"}}\n');
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":1,"result":1,"error":{"code":"SCHEMA_INVALID"}}\n');
  });
});

void test("RT-06: an error reply carries a catalogue causeCode when it has one, and decoding refuses any other error field (P6-D2)", () => {
  const withCause = encodeReply({
    id: 1,
    error: { code: "OPENSHELL_START_FAILED", causeCode: "PODMAN_MACHINE_DOWN" },
  });
  assert.deepEqual(decodeReply(withCause), {
    id: 1,
    error: { code: "OPENSHELL_START_FAILED", causeCode: "PODMAN_MACHINE_DOWN" },
  });
  const withoutCause = encodeReply({ id: 2, error: { code: "TOOL_TIMEOUT" } });
  const decoded = decodeReply(withoutCause);
  assert.deepEqual(decoded, { id: 2, error: { code: "TOOL_TIMEOUT" } });
  assert.equal(Object.hasOwn(decoded.error, "causeCode"), false);
  assertRefusesSchemaInvalid(() => {
    encodeReply({ id: 3, error: { code: "TOOL_TIMEOUT", causeCode: "BOGUS" as unknown as ErrorCode } });
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":4,"error":{"code":"TOOL_TIMEOUT","causeCode":"BOGUS"}}\n');
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":5,"error":{"code":"TOOL_TIMEOUT","message":"raw text"}}\n');
  });
});

void test("RT-06: an error reply carries a bounded printable detail, and an unbounded or non-printable one is refused (P6-D2)", () => {
  const withDetail = encodeReply({
    id: 1,
    error: { code: "POLICY_DENIED", detail: "(2 of 2 sandboxes active)" },
  });
  assert.deepEqual(decodeReply(withDetail), {
    id: 1,
    error: { code: "POLICY_DENIED", detail: "(2 of 2 sandboxes active)" },
  });
  const withoutDetail = decodeReply(encodeReply({ id: 2, error: { code: "TOOL_TIMEOUT" } }));
  assert.ok(withoutDetail.error);
  assert.equal(Object.hasOwn(withoutDetail.error, "detail"), false);
  assertRefusesSchemaInvalid(() => {
    encodeReply({ id: 3, error: { code: "POLICY_DENIED", detail: "line\nbreak" } });
  });
  assertRefusesSchemaInvalid(() => {
    encodeReply({ id: 3, error: { code: "POLICY_DENIED", detail: "x".repeat(201) } });
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":4,"error":{"code":"POLICY_DENIED","detail":"\\u2603"}}\n');
  });
  assertRefusesSchemaInvalid(() => {
    decodeReply('{"id":5,"error":{"code":"POLICY_DENIED","detail":7}}\n');
  });
});

void test("RT-06: a malformed line is rejected with fixed text and never throws a raw error across the boundary (P6-D2)", () => {
  const fixed = ERROR_CATALOGUE["SCHEMA_INVALID"].reason;
  for (const line of [`not json {{{ ${SECRET}`, `["an", "array"]`, `{"method":"status"}`, ""]) {
    assert.throws(
      () => {
        decodeRequest(line);
      },
      (error: unknown) =>
        error instanceof RealmError &&
        error.code === "SCHEMA_INVALID" &&
        error.message === fixed &&
        !error.message.includes(SECRET),
    );
    assert.throws(
      () => {
        decodeReply(line);
      },
      (error: unknown) =>
        error instanceof RealmError &&
        error.code === "SCHEMA_INVALID" &&
        error.message === fixed &&
        !error.message.includes(SECRET),
    );
  }
  assert.equal(replyForMalformedLine(`garbage {{{ ${SECRET}`), null);
  assert.equal(replyForMalformedLine('{"method":"status"}'), null);
  assert.equal(
    replyForMalformedLine(encodeRequest({ id: 9, method: "status" })),
    null,
    "a well-formed line is not malformed",
  );
  const recovered = replyForMalformedLine('{"id":7,"method":42}');
  assert.deepEqual(recovered, { id: 7, error: { code: "SCHEMA_INVALID" } });
});

void test("RT-06: a peer that never answers rejects with TOOL_TIMEOUT inside the injected bound (P6-D2)", async (t) => {
  assert.equal(SOCKET_TIMEOUT_MS, 5000, "the default bound stays 5000 ms per OQ-P6-01");
  const socketPath = await listenUnix(
    t,
    createServer(() => {
      // Accept and hold silent: the client must bound the wait itself.
    }),
  );
  const start = Date.now();
  await assert.rejects(
    sendRequest(socketPath, { id: 1, method: "status" }, { timeoutMs: 50 }),
    (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT",
  );

  assert.ok(Date.now() - start < 2000, "the bounded wait must return promptly, never hang");
});
void test("58-cleanup: a down reply delayed within the bound succeeds, past a smaller bound it is TOOL_TIMEOUT (P6-D2)", async (t) => {
  // The 58 failure mode was the bound value, not the wait: the CLI must honor the full allotted wait.
  // Genuine 30 ms delay (exception to no-real-timers): the client timeout races a real-socket reply,
  // which fake timers cannot drive; margins are wide (30 ms vs 10/5000 ms bounds).
  const socketPath = await listenUnix(
    t,
    createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const line = buf.split("\n")[0];
        if (!line) return;
        const req = decodeRequest(line);
        setTimeout(() => {
          socket.write(encodeReply({ id: req.id, result: { ok: true } }) + "\n");
        }, 30);
      });
    }),
  );
  await assert.rejects(
    sendRequest(socketPath, { id: 1, method: "down" }, { timeoutMs: 10 }),
    (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT",
  );
  const reply = await sendRequest(socketPath, { id: 2, method: "down" }, { timeoutMs: 5_000 });
  assert.deepEqual(reply, { id: 2, result: { ok: true } });
});

void test("RT-04: a missing socket path and a path that refuses the connection are DaemonAbsentError, still REALM_NOT_ACTIVE", async (t) => {
  const base = scratchBase(t);
  const refusing = join(base, "not-a-socket");
  writeFileSync(refusing, "");
  for (const socketPath of [join(base, "missing.sock"), refusing]) {
    await assert.rejects(
      sendRequest(socketPath, { id: 1, method: "status" }),
      (error: unknown) =>
        error instanceof DaemonAbsentError &&
        error instanceof RealmError &&
        error.code === "REALM_NOT_ACTIVE" &&
        error.message === ERROR_CATALOGUE["REALM_NOT_ACTIVE"].reason &&
        error.causeCode === undefined,
    );
  }
});

void test("RT-04: a silent daemon is TOOL_TIMEOUT and a peer that closes before replying is a plain REALM_NOT_ACTIVE, neither is DaemonAbsentError", async (t) => {
  const silentPath = await listenUnix(t, createServer(() => undefined));
  await assert.rejects(
    sendRequest(silentPath, { id: 1, method: "status" }, { timeoutMs: 50 }),
    (error: unknown) =>
      error instanceof RealmError && !(error instanceof DaemonAbsentError) && error.code === "TOOL_TIMEOUT",
  );
  const droppingPath = await listenUnix(
    t,
    createServer((socket) => {
      socket.on("data", () => {
        socket.destroy();
      });
    }),
  );
  await assert.rejects(
    sendRequest(droppingPath, { id: 1, method: "status" }),
    (error: unknown) =>
      error instanceof RealmError && !(error instanceof DaemonAbsentError) && error.code === "REALM_NOT_ACTIVE",
  );
});

void test("RT-06: garbage bytes and an id mismatch from the peer surface SCHEMA_INVALID, never a raw error (P6-D2)", async (t) => {
  const garbagePath = await listenUnix(
    t,
    createServer((socket) => {
      socket.write(`not json {{{ ${SECRET}\n`);
      socket.end();
    }),
  );
  await assert.rejects(
    sendRequest(garbagePath, { id: 1, method: "status" }),
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "SCHEMA_INVALID" &&
      error.message === ERROR_CATALOGUE["SCHEMA_INVALID"].reason &&
      !error.message.includes(SECRET),
  );
  const mismatchPath = await startServer(t, () => encodeReply({ id: 999, result: {} }));
  await assertRejectsSchemaInvalid(() => sendRequest(mismatchPath, { id: 1, method: "status" }));
});

void test("WR-01: a delivered request whose reply is not JSON rejects with SentRequestError carrying SCHEMA_INVALID (P6-D2)", async (t) => {
  const garbagePath = await listenUnix(
    t,
    createServer((socket) => {
      socket.write(`not json {{{ ${SECRET}\n`);
      socket.end();
    }),
  );
  await assert.rejects(
    sendRequest(garbagePath, { id: 1, method: "status" }),
    (error: unknown) =>
      error instanceof SentRequestError &&
      error.code === "SCHEMA_INVALID" &&
      !error.message.includes(SECRET),
  );
});

void test("WR-01: a delivered request whose reply carries another id rejects with SentRequestError carrying SCHEMA_INVALID (P6-D2)", async (t) => {
  const mismatchPath = await startServer(t, () => encodeReply({ id: 999, result: {} }));
  await assert.rejects(
    sendRequest(mismatchPath, { id: 1, method: "status" }),
    (error: unknown) => error instanceof SentRequestError && error.code === "SCHEMA_INVALID",
  );
});

void test("WR-01: a dial refusal is DaemonAbsentError and never a SentRequestError (P6-D2)", async (t) => {
  const missingPath = join(scratchBase(t), "missing.sock");
  await assert.rejects(
    sendRequest(missingPath, { id: 1, method: "status" }),
    (error: unknown) => error instanceof DaemonAbsentError && !(error instanceof SentRequestError),
  );
});

void test("RT-06: ensureSocketDir creates stateDir/run at mode 0700 when absent and accepts it on return (P6-D3)", (t) => {
  const stateDir = join(scratchBase(t), "state");
  const runDir = ensureSocketDir(stateDir);
  assert.equal(runDir, join(stateDir, "run"));
  assert.equal(statSync(runDir).mode & 0o777, 0o700);
  assert.equal(ensureSocketDir(stateDir), runDir, "a compliant directory is accepted again");
});

void test("RT-06: a fresh state directory is created at mode 0700, and so is its run directory (P6-D3)", (t) => {
  const stateDir = join(scratchBase(t), "state");
  const runDir = ensureSocketDir(stateDir);
  assert.equal(statSync(stateDir).mode & 0o777, 0o700, "the fresh state directory must not keep the default mode");
  assert.equal(statSync(runDir).mode & 0o777, 0o700, "the fresh run directory must be 0700");
});

void test("RT-06: ensureSocketDir refuses a wrong mode, a foreign owner, or a non-directory with SCHEMA_INVALID (P6-D3, P6-D11)", (t) => {
  const stateDir = join(scratchBase(t), "state");
  const runDir = ensureSocketDir(stateDir);
  chmodSync(runDir, 0o755);
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(stateDir);
  });
  chmodSync(runDir, 0o700);

  const foreignOwner = {
    stat: () => ({ mode: 0o40700, uid: 11111, isDirectory: () => true }),
    getuid: () => 22222,
  };
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(stateDir, foreignOwner);
  });
  const wrongMode = {
    stat: () => ({ mode: 0o40755, uid: 22222, isDirectory: () => true }),
    getuid: () => 22222,
  };
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(stateDir, wrongMode);
  });
  const notDirectory = {
    stat: () => ({ mode: 0o100700, uid: 22222, isDirectory: () => false }),
  };
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(stateDir, notDirectory);
  });
  const unreadable = {
    stat: (): never => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(stateDir, unreadable);
  });
  const missingStat = {
    stat: (): never => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    },
    mkdir: (): never => {
      throw new Error("cannot create");
    },
  };
  assertRefusesSchemaInvalid(() => {
    ensureSocketDir(join(scratchBase(t), "elsewhere"), missingStat);
  });
});

void test("RT-06: chmodSocket applies mode 0600 after listen, and the injected seam observes the call (P6-D3)", (t) => {
  const base = scratchBase(t);
  const socketPath = join(base, "control.sock");
  writeFileSync(socketPath, "");
  chmodSocket(socketPath);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  const seen: Array<{ path: string; mode: number }> = [];
  chmodSocket(socketPath, {
    chmod: (path, mode) => {
      seen.push({ path, mode });
    },
  });
  assert.deepEqual(seen, [{ path: socketPath, mode: 0o600 }]);
  assertRefusesSchemaInvalid(() => {
    chmodSocket(join(base, "missing.sock"));
  });
});

void test("RT-06: a reply longer than twice MAX_CONTROL_LINE_BYTES is refused with SCHEMA_INVALID, and its socket closes (P6-D2)", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-reply-cap-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "stub.sock");
  // A valid reply about 2 MiB long: a client that read it whole would accept it.
  const payload = `${JSON.stringify({ id: "big-1", result: "x".repeat(2 * 1024 * 1024) })}\n`;
  const stub = createServer((socket) => {
    // The client refuses the reply and closes, so the stub's write may fail after that.
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.end(payload);
    });
  });
  await new Promise<void>((resolve) => {
    stub.listen(socketPath, resolve);
  });
  t.after(() => {
    stub.close();
  });
  const failure: unknown = await sendRequest(socketPath, { id: "big-1", method: "status" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof RealmError && failure.code === "SCHEMA_INVALID");
});

const SELECTION_SESSION = "p0123456789ab";
const SELECTION = { workspaceRoot: "/srv/project", sessionId: SELECTION_SESSION };

void test("MULTI-03: up takes only workspaceRoot, and a sessionId on up is refused with SCHEMA_INVALID", () => {
  assert.deepEqual(parseControlSelection("up", { workspaceRoot: "/x" }), { selection: null });
  assertRefusesSchemaInvalid(() => parseControlSelection("up", { workspaceRoot: "/x", sessionId: SELECTION_SESSION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("up", undefined));
  assertRefusesSchemaInvalid(() => parseControlSelection("up", { workspaceRoot: "x" }));
});

void test("MULTI-03: status, down and metrics without a selection are refused with SCHEMA_INVALID", () => {
  for (const method of ["status", "down", "metrics"] as const) {
    assertRefusesSchemaInvalid(() => parseControlSelection(method, undefined));
    assertRefusesSchemaInvalid(() => parseControlSelection(method, {}));
  }
});

void test("MULTI-03: a valid selection is returned as parsed for status, down, metrics and tool", () => {
  for (const method of ["status", "down", "metrics"] as const) {
    assert.deepEqual(parseControlSelection(method, { selection: SELECTION }), { selection: SELECTION });
  }
  assert.deepEqual(parseControlSelection("tool", { tool: { name: "x" }, selection: SELECTION }), {
    selection: SELECTION,
  });
});

void test("BOOT-06: host-boot carries exactly { report } and no selection", () => {
  assert.deepEqual(parseControlSelection("host-boot", { report: { phase: "attached" } }), { selection: null });
  assert.deepEqual(parseControlSelection("host-boot", { report: {} }), { selection: null });
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { report: {}, selection: SELECTION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { selection: SELECTION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { report: {}, extra: 1 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", {}));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { report: [] }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { report: "attached" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", { report: null }));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", [{ report: {} }]));
  assertRefusesSchemaInvalid(() => parseControlSelection("host-boot", undefined));
});

void test("BOOT-06: a host-boot request line round-trips decodeRequest", () => {
  const request = { id: "boot-1", method: "host-boot", params: { report: { phase: "attached" } } };
  const decoded = decodeRequest(encodeRequest(request));
  assert.equal(decoded.id, "boot-1");
  assert.equal(decoded.method, "host-boot");
  assert.equal(isControlMethod(decoded.method), true);
  assert.deepEqual(decoded.params, request.params);
});

void test("MULTI-03: a selection with a missing sessionId or a malformed sessionId is refused", () => {
  assertRefusesSchemaInvalid(() => parseControlSelection("status", { selection: { workspaceRoot: "/x" } }));
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("status", { selection: { workspaceRoot: "/x", sessionId: "p/abc" } }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("status", { selection: { workspaceRoot: "/x", sessionId: "p..abc" } }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("status", { selection: { workspaceRoot: "/x", sessionId: "" } }));
});

void test("MULTI-03: a relative workspaceRoot, an extra selection key and an extra params key are refused", () => {
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("status", { selection: { workspaceRoot: "x", sessionId: SELECTION_SESSION } }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("status", { selection: { ...SELECTION, extra: 1 } }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("status", { selection: SELECTION, extra: 1 }));
});

void test("MULTI-03: a workspaceRoot of 4096 characters is accepted and one of 4097 is refused", () => {
  const longest = `/${"a".repeat(4095)}`;
  assert.equal(longest.length, 4096);
  assert.deepEqual(parseControlSelection("up", { workspaceRoot: longest }), { selection: null });
  const tooLong = `/${"a".repeat(4096)}`;
  assert.equal(tooLong.length, 4097);
  assertRefusesSchemaInvalid(() => parseControlSelection("up", { workspaceRoot: tooLong }));
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("status", { selection: { workspaceRoot: tooLong, sessionId: SELECTION_SESSION } }),
  );
});

void test("MULTI-03: doctor with no params returns no selection; a present but malformed selection is refused", () => {
  assert.deepEqual(parseControlSelection("doctor", undefined), { selection: null });
  assert.deepEqual(parseControlSelection("doctor", { selection: SELECTION }), { selection: SELECTION });
  assertRefusesSchemaInvalid(() => parseControlSelection("doctor", {}));
  assertRefusesSchemaInvalid(() => parseControlSelection("doctor", { selection: { workspaceRoot: "x" } }));
});

void test("CAPT-06: capability-attach carries exactly { selection, host } with a host label of 1 to 32 lowercase characters", () => {
  assert.deepEqual(parseControlSelection("capability-attach", { selection: SELECTION, host: "claude" }), {
    selection: SELECTION,
  });
  assert.deepEqual(parseControlSelection("capability-attach", { selection: SELECTION, host: "kimi-code" }), {
    selection: SELECTION,
  });
  assert.deepEqual(parseControlSelection("capability-attach", { selection: SELECTION, host: "a" }), {
    selection: SELECTION,
  });
  assert.deepEqual(
    parseControlSelection("capability-attach", { selection: SELECTION, host: `a${"b".repeat(31)}` }),
    { selection: SELECTION },
  );
  assert.deepEqual(parseControlSelection("capability-attach", { selection: SELECTION, host: "claude", client: "a1-B_2" }), {
    selection: SELECTION,
  });
  for (const client of ["", "a".repeat(65), "a b", 7]) {
    assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: "claude", client }));
  }
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("capability-attach", { selection: SELECTION, host: "claude", extra: 1 }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: "Claude" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: "1claude" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: "-claude" }));
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("capability-attach", { selection: SELECTION, host: `a${"b".repeat(32)}` }),
  );
  assert.equal(`a${"b".repeat(32)}`.length, 33);
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: "" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { selection: SELECTION, host: 7 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", { host: "claude" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("capability-attach", undefined));
});

void test("CAPT-06: tool carries exactly { selection, tool } plus an optional token string of at most 8192 characters", () => {
  const call = { read: { path: "a.txt" } };
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, token: "rcap1.a.b" }), {
    selection: SELECTION,
  });
  // The shape is checked here and the secret by the gate, so an empty string passes.
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, token: "" }), {
    selection: SELECTION,
  });
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, token: "x".repeat(8192) }), {
    selection: SELECTION,
  });
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("tool", { selection: SELECTION, tool: call, token: "x".repeat(8193) }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION, tool: call, token: 7 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION, tool: call, token: null }));
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION, tool: call, host: "claude" }));
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("tool", { selection: SELECTION, tool: call, principal: { host: "claude", kid: "k1" } }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("tool", { selection: SELECTION, tool: call, token: "rcap1.a.b", host: "claude" }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION, tool: call, extra: 1 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("tool", { tool: call }));
});

void test("Phase 64: tool accepts an optional caller correlation id, validated and copied through", () => {
  const call = { read: { path: "a.txt" } };
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, correlationId: "caller-1" }), {
    selection: SELECTION,
    correlationId: "caller-1",
  });
  assert.deepEqual(
    parseControlSelection("tool", { selection: SELECTION, tool: call, token: "rcap1.a.b", correlationId: "caller-1" }),
    { selection: SELECTION, correlationId: "caller-1" },
  );
  assert.deepEqual(
    parseControlSelection("tool", { selection: SELECTION, tool: call, correlationId: "A".repeat(64) }),
    { selection: SELECTION, correlationId: "A".repeat(64) },
  );
});

void test("Phase 64: a malformed caller correlation id is dropped, never refused and never minted", () => {
  const call = { read: { path: "a.txt" } };
  for (const malformed of ["has spaces and/slashes!!", "", "A".repeat(65), 7, null, {}]) {
    assert.deepEqual(
      parseControlSelection("tool", { selection: SELECTION, tool: call, correlationId: malformed }),
      { selection: SELECTION },
      `malformed id ${JSON.stringify(malformed)} stays absent instead of refusing`,
    );
    assert.deepEqual(
      parseControlSelection("tool", { selection: SELECTION, tool: call, token: "rcap1.a.b", correlationId: malformed }),
      { selection: SELECTION },
      `malformed id with a token ${JSON.stringify(malformed)} stays absent instead of refusing`,
    );
  }
});

void test("Phase 64: identity and unknown members on tool are still refused", () => {
  const call = { read: { path: "a.txt" } };
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("tool", { selection: SELECTION, tool: call, correlationId: "caller-1", host: "claude" }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("tool", { selection: SELECTION, tool: call, correlationId: "caller-1", extra: 1 }),
  );
});

// Phase 71 U2 (WS2) pins (Refs: phase 71 U2/U3/U4): desktop-attach carries
// only the selection plus the token and/or the caller correlation id. A host,
// a principal, or any other key is refused, so a request cannot name the
// identity the audit records. Observable behavior only.
void test("Phase 71 U2: desktop-attach accepts bare, token, correlationId, and both", () => {
  assert.deepEqual(parseControlSelection("desktop-attach", { selection: SELECTION }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("desktop-attach", { selection: SELECTION, token: "rcap1.a.b" }), {
    selection: SELECTION,
  });
  assert.deepEqual(parseControlSelection("desktop-attach", { selection: SELECTION, correlationId: "caller-1" }), {
    selection: SELECTION,
    correlationId: "caller-1",
  });
  assert.deepEqual(
    parseControlSelection("desktop-attach", { selection: SELECTION, token: "rcap1.a.b", correlationId: "caller-1" }),
    { selection: SELECTION, correlationId: "caller-1" },
  );
  assert.deepEqual(parseControlSelection("desktop-attach", { selection: SELECTION, token: "" }), {
    selection: SELECTION,
  });
});

void test("Phase 71 U2: desktop-attach refuses host, principal, and extra keys", () => {
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", { selection: SELECTION, host: "claude" }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", { selection: SELECTION, token: "rcap1.a.b", host: "claude" }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", { selection: SELECTION, correlationId: "caller-1", host: "claude" }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", {
      selection: SELECTION,
      token: "rcap1.a.b",
      principal: { host: "claude", kid: "k1" },
    }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", { selection: SELECTION, extra: 1 }));
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", { selection: SELECTION, token: "rcap1.a.b", extra: 1 }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", { selection: SELECTION, tool: {} }));
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", { token: "rcap1.a.b" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", undefined));
});

void test("Phase 71 U2: desktop-attach refuses malformed tokens and drops malformed correlation ids", () => {
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("desktop-attach", { selection: SELECTION, token: "x".repeat(8193) }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", { selection: SELECTION, token: 7 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("desktop-attach", { selection: SELECTION, token: null }));
  for (const malformed of ["has spaces and/slashes!!", "", "A".repeat(65), 7, null, {}]) {
    assert.deepEqual(
      parseControlSelection("desktop-attach", { selection: SELECTION, correlationId: malformed }),
      { selection: SELECTION },
      `malformed id ${JSON.stringify(malformed)} stays absent instead of refusing`,
    );
    assert.deepEqual(
      parseControlSelection("desktop-attach", { selection: SELECTION, token: "rcap1.a.b", correlationId: malformed }),
      { selection: SELECTION },
      `malformed id with a token ${JSON.stringify(malformed)} stays absent instead of refusing`,
    );
  }
});

// Phase 71 U2 (WS2) pin: the attach probe runs inside the daemon under the
// transport bound, so the client bound covers only the socket round trip.
void test("Phase 71 U2: desktop-attach timeout is the socket round-trip bound", () => {
  assert.equal(SOCKET_TIMEOUT_MS, 5_000);
  assert.equal(CONTROL_TIMEOUT_MS["desktop-attach"], SOCKET_TIMEOUT_MS);
});

void test("broker carries the selection alone: any other key, no selection or no params is SCHEMA_INVALID (Realm 20, E9)", () => {
  assert.deepEqual(parseControlSelection("broker", { selection: SELECTION }), { selection: SELECTION });
  assertRefusesSchemaInvalid(() => parseControlSelection("broker", { selection: SELECTION, capability: "npm" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("broker", { selection: SELECTION, token: "x" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("broker", {}));
  assertRefusesSchemaInvalid(() => parseControlSelection("broker", undefined));
});

// Rollback (n2-4 SPE-45731) pins: rollback-plan carries exactly selection +
// toSeq; rollback-execute adds the 64-hex plan digest. Anything else is refused,
// so a replay cannot be scoped or confirmed by an unexpected shape.
void test("Rollback: rollback-plan accepts selection plus toSeq", () => {
  assert.deepEqual(parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: 3 }), {
    selection: SELECTION,
    rollback: { toSeq: 3 },
  });
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION }));
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: -1 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: 1.5 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: "3" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: 3, extra: 1 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", undefined));
});

void test("FF-L-3: rollback-execute carries an optional fencing token, a positive integer, and nothing else extra", () => {
  const digest = "a".repeat(64);
  assert.deepEqual(parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: digest, fence: 7 }), {
    selection: SELECTION,
    rollback: { toSeq: 3, planDigest: digest, fence: 7 },
  });
  for (const fence of [0, -1, 1.5, "7", null]) {
    assertRefusesSchemaInvalid(() => parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: digest, fence }));
  }
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-plan", { selection: SELECTION, toSeq: 3, fence: 7 }));
});

void test("Rollback: rollback-execute accepts selection plus toSeq plus digest", () => {
  const digest = "a".repeat(64);
  assert.deepEqual(
    parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: digest }),
    { selection: SELECTION, rollback: { toSeq: 3, planDigest: digest } },
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3 }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: "short" }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: "Z".repeat(64) }),
  );
  assertRefusesSchemaInvalid(() =>
    parseControlSelection("rollback-execute", { selection: SELECTION, toSeq: 3, planDigest: digest, extra: 1 }),
  );
  assertRefusesSchemaInvalid(() => parseControlSelection("rollback-execute", undefined));
});

void test("Rollback: timeout bounds cover a fast plan and a bounded replay", () => {
  assert.equal(CONTROL_TIMEOUT_MS["rollback-plan"], 30_000);
  assert.equal(CONTROL_TIMEOUT_MS["rollback-execute"], 6_300_000);
});

void test("E5: tool optionally carries a fencing token, a positive safe integer, beside the token and the correlation id", () => {
  const call = { write: { path: "a.txt", content: "x" } };
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, fence: 1 }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, fence: Number.MAX_SAFE_INTEGER, token: "rcap1.a.b" }), {
    selection: SELECTION,
  });
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: call, fence: 4, correlationId: "call-1" }), {
    selection: SELECTION,
    correlationId: "call-1",
  });
  for (const fence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1", null, [], {}]) {
    assertRefusesSchemaInvalid(() => parseControlSelection("tool", { selection: SELECTION, tool: call, fence }));
  }
});

void test("E5: lease carries the selection and an op with exactly that op's members", () => {
  assert.deepEqual(parseControlSelection("lease", { selection: SELECTION, op: "status" }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("lease", { selection: SELECTION, op: "acquire", holder: "driver-a" }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("lease", { selection: SELECTION, op: "renew", holder: "driver-a", token: 3 }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("lease", { selection: SELECTION, op: "release", holder: "driver-a", token: 3 }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("lease", { selection: SELECTION, op: "recover" }), { selection: SELECTION });
  for (const params of [
    { selection: SELECTION },
    { selection: SELECTION, op: "teleport" },
    { selection: SELECTION, op: 1 },
    { selection: SELECTION, op: "status", holder: "driver-a" },
    { selection: SELECTION, op: "acquire" },
    { selection: SELECTION, op: "acquire", holder: "driver-a", token: 1 },
    { selection: SELECTION, op: "renew", holder: "driver-a" },
    { selection: SELECTION, op: "release", token: 3 },
    { selection: SELECTION, op: "constructor" },
    { selection: SELECTION, op: "recover", holder: "driver-a" },
    { op: "status" },
  ]) {
    assertRefusesSchemaInvalid(() => parseControlSelection("lease", params));
  }
  assertRefusesSchemaInvalid(() => parseControlSelection("lease", undefined));
  assert.equal(CONTROL_TIMEOUT_MS.lease, 5_000);
});

// Clean-room verification (Realm 20, E14) pins: the frame is exactly selection, source, argv and an optional timeoutMs, and the
// request outlasts the sum of the phases the daemon bounds one room by.
void test("E14: verify-clean accepts selection, source and argv with an optional timeoutMs, and refuses any other frame", () => {
  const source = { kind: "ref", ref: "main" };
  assert.deepEqual(parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["npm", "test"] }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["true"], timeoutMs: 5000 }), { selection: SELECTION });
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, argv: ["true"] }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source: "main", argv: ["true"] }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source, argv: "true" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["true"], extra: 1 }));
  // The ref-only gate, a builder claim and the capability token the call is gated by (FF-K-3, FF-K-4).
  assert.deepEqual(parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["true"], gate: true, builder: { exitCode: 0 }, token: "rcap1.abc" }), { selection: SELECTION });
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["true"], token: 5 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", { selection: SELECTION, source, argv: ["true"], builder: "ok" }));
  assertRefusesSchemaInvalid(() => parseControlSelection("verify-clean", undefined));
});

void test("FF-L-4: the mutating control methods that are not tool frames accept an optional fence and capability token, and refuse a malformed one", () => {
  const source = { kind: "ref", ref: "main" };
  const frames: ReadonlyArray<readonly [ControlMethod, Record<string, unknown>]> = [
    ["egress-phase", { selection: SELECTION, phase: "build" }],
    ["snapshot-boundary", { selection: SELECTION, phase: "p1" }],
    ["verify-clean", { selection: SELECTION, source, argv: ["true"] }],
    ["verify-clean", { selection: SELECTION, source, argv: ["true"], timeoutMs: 5000 }],
  ];
  for (const [method, frame] of frames) {
    assert.deepEqual(parseControlSelection(method, { ...frame, fence: 4 }).selection, SELECTION, method);
    assert.deepEqual(parseControlSelection(method, { ...frame, fence: 4, token: "rcap1.abc" }).selection, SELECTION, method);
    for (const bad of [{ fence: 0 }, { fence: "4" }, { fence: 1.5 }, { token: 7 }, { token: "x".repeat(100_000) }, { host: "omp" }]) {
      assertRefusesSchemaInvalid(() => parseControlSelection(method, { ...frame, ...bad }));
    }
  }
});

void test("E14: the verify-clean bound covers staging, the startup budget, one command and the teardown", () => {
  // The phase bounds of src/session/clean-room.ts (not exported there): stage 120 s, open 230 s, one command 30 s, teardown 75 s.
  const phases = 120_000 + 230_000 + 30_000 + 75_000;
  assert.ok(CONTROL_TIMEOUT_MS["verify-clean"] > phases);
});

// Loop crews (Realm 20, E13) pins: the frame is an op and no selection (the key set of each op is the crew host's check), and the
// request outlasts the worst handoff the daemon bounds.
void test("E13: crew carries an op and no selection, and any other frame is refused", () => {
  assert.deepEqual(parseControlSelection("crew", { op: "status" }), { selection: null });
  assert.deepEqual(parseControlSelection("crew", { op: "handoff", crewId: "crew-0123456789ab", token: 3 }), { selection: null });
  assertRefusesSchemaInvalid(() => parseControlSelection("crew", undefined));
  assertRefusesSchemaInvalid(() => parseControlSelection("crew", []));
  assertRefusesSchemaInvalid(() => parseControlSelection("crew", {}));
  assertRefusesSchemaInvalid(() => parseControlSelection("crew", { op: 1 }));
  assertRefusesSchemaInvalid(() => parseControlSelection("crew", { selection: SELECTION }));
});

void test("E13: the crew bound covers two boundary snapshots, an import, a restore, a verification scan and the undo restore", () => {
  // The step bound of the checkpoint library and of the crew service (src/session/crew.ts, not exported there): 300 s.
  const step = 300_000;
  const snapshot = 3 * step + 120_000;
  const restore = 4 * step + 120_000;
  const worst = 2 * snapshot + 2 * step + restore + step + restore;
  assert.ok(CONTROL_TIMEOUT_MS.crew > worst, `${String(CONTROL_TIMEOUT_MS.crew)} must exceed ${String(worst)}`);
});
