// The git credential relay and the in-sandbox helper. The relay's framing runs against a fake relay process; the end-to-end
// cases run the real sandbox/git-credential-realm.cjs script as the relay child and as the git credential helper, against a
// real unix socket in a temporary directory, so the whole path from `git-credential-realm get` to the broker and back is
// exercised without Podman or OpenShell.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { GitCredentialsPolicy } from "../../src/contract/validate.js";
import { createGitBroker } from "../../src/daemon/git-broker.js";
import { createTicketBroker } from "../../src/daemon/broker-tickets.js";
import { createGitBrokerRelay, type RelaySpawner } from "../../src/daemon/git-broker-relay.js";

const TOKEN = "ghp_" + "RELAYSECRETTOKEN" + "0123456789abcdef";
const NOW = 1_800_000_000_000;
const POLICY: GitCredentialsPolicy = { enabled: true, source: "git-helper", hosts: ["github.com"], repos: ["acme/widgets"], ttlSeconds: 90 };
// The compiled test lives in dist/test/daemon, so three levels up is the repository root.
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sandbox", "git-credential-realm.cjs");

function fixedBroker(audits: AuditEntryInput[] = []): ReturnType<typeof createGitBroker> {
  return createGitBroker({
    sessionId: "sess-relay",
    stateDir: "/unused",
    policy: POLICY,
    readState: () => "active",
    resolve: () => Promise.resolve({ username: "x-access-token", password: TOKEN }),
    nowMs: () => NOW,
    audit: (_dir, input) => {
      audits.push(input);
    },
  });
}

// ---- Framing, against a fake relay process --------------------------------------------------------------------------------

interface Fake extends ReturnType<RelaySpawner> {
  readonly written: string[];
  killed: number;
  emit(line: string): void;
  exit(): void;
}

function fakeProcess(): Fake {
  let lineListener: ((line: string) => void) | undefined;
  let exitListener: (() => void) | undefined;
  const fake: Fake = {
    written: [],
    killed: 0,
    onLine: (listener) => {
      lineListener = listener;
    },
    write: (line) => {
      fake.written.push(line);
    },
    onExit: (listener) => {
      exitListener = listener;
    },
    kill: () => {
      fake.killed += 1;
    },
    emit: (line) => {
      lineListener?.(line);
    },
    exit: () => {
      exitListener?.();
    },
  };
  return fake;
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function spawner(processes: Fake[], argvs: (readonly string[])[] = []): RelaySpawner {
  return (argv) => {
    argvs.push(argv);
    const next = fakeProcess();
    processes.push(next);
    return next;
  };
}

void test("start runs one exec child for the session's sandbox that executes the baked helper in relay mode, and is idempotent", (t) => {
  const processes: Fake[] = [];
  const argvs: (readonly string[])[] = [];
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: fixedBroker(), startRelay: spawner(processes, argvs) });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  relay.start();
  assert.equal(processes.length, 1);
  const argv = argvs[0] ?? [];
  assert.equal(argv[0], "openshell");
  assert.ok(argv.includes("realm-sess-relay"));
  assert.deepEqual(argv.slice(-3), ["--", "/usr/local/bin/git-credential-realm", "relay"]);
});

void test("a valid request frame is answered with the grant under its id, and a refused one with ok:false and no code", async (t) => {
  const processes: Fake[] = [];
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: fixedBroker(), startRelay: spawner(processes) });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const child = processes[0];
  assert.ok(child !== undefined);
  child.emit(JSON.stringify({ id: 7, host: "github.com", path: "acme/widgets.git" }));
  child.emit(JSON.stringify({ id: 8, host: "github.com", path: "acme/other" }));
  await settle();
  // The refused request settles before the one that resolves a credential, so compare by id, not by arrival order.
  const answers = child.written.map((line) => JSON.parse(line) as { readonly id: number });
  answers.sort((a, b) => a.id - b.id);
  assert.deepEqual(answers, [
    { id: 7, ok: true, username: "x-access-token", password: TOKEN, expiresAtMs: NOW + 90_000 },
    { id: 8, ok: false },
  ]);
  assert.ok(child.written.every((line) => line.endsWith("\n")));
});

void test("malformed, oversized, extra-key and out-of-range frames are dropped without an answer or a broker call", async (t) => {
  const audits: AuditEntryInput[] = [];
  const processes: Fake[] = [];
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: fixedBroker(audits), startRelay: spawner(processes) });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const child = processes[0];
  assert.ok(child !== undefined);
  for (const line of [
    "not json",
    "[]",
    "null",
    JSON.stringify({ id: 1, host: "github.com" }),
    JSON.stringify({ id: 1, host: "github.com", path: "acme/widgets", extra: true }),
    JSON.stringify({ id: -1, host: "github.com", path: "acme/widgets" }),
    JSON.stringify({ id: 1.5, host: "github.com", path: "acme/widgets" }),
    JSON.stringify({ id: 2 ** 31, host: "github.com", path: "acme/widgets" }),
    JSON.stringify({ id: "1", host: "github.com", path: "acme/widgets" }),
    JSON.stringify({ id: 1, host: "github.com", path: `acme/${"w".repeat(3000)}` }),
  ]) {
    child.emit(line);
  }
  await settle();
  assert.deepEqual(child.written, []);
  assert.deepEqual(audits, []);
});

void test("requests beyond four in flight are answered ok:false at once", async (t) => {
  const release: (() => void)[] = [];
  const slow = createGitBroker({
    sessionId: "sess-relay",
    stateDir: "/unused",
    policy: POLICY,
    readState: () => "active",
    resolve: () =>
      new Promise((resolve) => {
        release.push(() => {
          resolve({ username: "u", password: TOKEN });
        });
      }),
    nowMs: () => NOW,
    audit: () => undefined,
  });
  const processes: Fake[] = [];
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: slow, startRelay: spawner(processes) });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const child = processes[0];
  assert.ok(child !== undefined);
  for (let id = 1; id <= 5; id += 1) {
    child.emit(JSON.stringify({ id, host: "github.com", path: "acme/widgets" }));
  }
  await settle();
  assert.deepEqual(child.written.map((line) => JSON.parse(line) as unknown), [{ id: 5, ok: false }]);
  assert.equal(release.length, 4);
  for (const resolve of release) {
    resolve();
  }
  await settle();
  assert.equal(child.written.length, 5);
});

void test("stop ends the child and ignores later lines, and a start after stop runs a new child", async (t) => {
  const processes: Fake[] = [];
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: fixedBroker(), startRelay: spawner(processes) });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const first = processes[0];
  assert.ok(first !== undefined);
  relay.stop();
  assert.equal(first.killed, 1);
  first.emit(JSON.stringify({ id: 1, host: "github.com", path: "acme/widgets" }));
  await settle();
  assert.deepEqual(first.written, []);
  relay.start();
  assert.equal(processes.length, 2);
});

// A real short delay is the only way to observe that no further start happens (a negative), so the two give-up cases below
// wait a fixed 25 ms after the last start; every positive step awaits the spawn itself.
const NO_FURTHER_START_MS = 25;

// The relay's restart timer is unref'd, so a test that awaits it holds the loop open itself.
function holdEventLoop(t: TestContext): void {
  const keepAlive = setInterval(() => undefined, 1_000);
  t.after(() => {
    clearInterval(keepAlive);
  });
}

void test("a child that exits is started again after the delay, is held past maxRestarts, and is never started after stop", async (t) => {
  holdEventLoop(t);
  const processes: Fake[] = [];
  let announce: (() => void) | undefined;
  const spawned = (): Promise<void> =>
    new Promise((resolve) => {
      announce = resolve;
    });
  const relay = createGitBrokerRelay({
    sessionId: "sess-relay",
    broker: fixedBroker(),
    startRelay: (argv) => {
      const child = spawner(processes)(argv);
      announce?.();
      return child;
    },
    restartDelayMs: 1,
    maxRestarts: 2,
  });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  for (let round = 1; round <= 2; round += 1) {
    const next = spawned();
    processes.at(-1)?.exit();
    await next;
  }
  assert.equal(processes.length, 3, "one start plus two restarts");
  processes.at(-1)?.exit();
  await new Promise<void>((resolve) => setTimeout(resolve, NO_FURTHER_START_MS));
  assert.equal(processes.length, 3, "a held relay waits its long delay");
  assert.deepEqual(relay.status(), { held: true, restarts: 3 });
  relay.stop();
  relay.start();
  assert.equal(processes.length, 4, "a start after stop begins again");
  relay.stop();
  processes.at(-1)?.exit();
  await new Promise<void>((resolve) => setTimeout(resolve, NO_FURTHER_START_MS));
  assert.equal(processes.length, 4, "no restart after stop");
});

void test("a child that stays up clears the restart count before the relay is ever held", async (t) => {
  holdEventLoop(t);
  const processes: Fake[] = [];
  let announce: (() => void) | undefined;
  const relay = createGitBrokerRelay({
    sessionId: "sess-relay",
    broker: fixedBroker(),
    startRelay: (argv) => {
      const child = spawner(processes)(argv);
      announce?.();
      return child;
    },
    restartDelayMs: 1,
    maxRestarts: 2,
    stableMs: 5,
  });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const next = new Promise<void>((resolve) => {
    announce = resolve;
  });
  processes[0]?.exit();
  await next;
  assert.equal(relay.status().restarts, 1);
  await new Promise<void>((resolve) => setTimeout(resolve, NO_FURTHER_START_MS));
  assert.deepEqual(relay.status(), { held: false, restarts: 0 });
});

void test("a spawn that throws is retried like an exit and never escapes start", async (t) => {
  holdEventLoop(t);
  let attempts = 0;
  let announce: (() => void) | undefined;
  const third = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const relay = createGitBrokerRelay({
    sessionId: "sess-relay",
    broker: fixedBroker(),
    startRelay: () => {
      attempts += 1;
      if (attempts === 3) {
        announce?.();
      }
      throw new Error("spawn failed");
    },
    restartDelayMs: 1,
    maxRestarts: 2,
  });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  await third;
  await new Promise<void>((resolve) => setTimeout(resolve, NO_FURTHER_START_MS));
  assert.equal(attempts, 3, "the first attempt and two retries");
});

void test("a held relay is still restarted, and reports itself held once", async (t) => {
  holdEventLoop(t);
  let attempts = 0;
  const held: number[] = [];
  let announce: (() => void) | undefined;
  const fifth = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const relay = createGitBrokerRelay({
    sessionId: "sess-relay",
    broker: fixedBroker(),
    startRelay: () => {
      attempts += 1;
      if (attempts === 5) {
        announce?.();
      }
      throw new Error("spawn failed");
    },
    restartDelayMs: 1,
    heldDelayMs: 1,
    maxRestarts: 2,
    onHeld: (restarts) => {
      held.push(restarts);
    },
  });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  await fifth;
  assert.deepEqual(held, [3]);
  assert.equal(relay.status().held, true);
});

// ---- End to end: the real helper script as relay and as git credential helper -----------------------------------------------

interface Rig {
  readonly socket: string;
  readonly dir: string;
  readonly audits: AuditEntryInput[];
}

// Adapts a spawned `git-credential-realm relay` to the relay process the daemon side drives.
function helperRelay(socket: string): RelaySpawner {
  return () => {
    const child: ChildProcess = spawn(process.execPath, [HELPER, "relay"], {
      env: { PATH: process.env["PATH"] ?? "", REALM_GIT_BROKER_SOCKET: socket },
      stdio: ["pipe", "pipe", "ignore"],
    });
    return {
      onLine(listener): void {
        let buffer = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          buffer += chunk;
          for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
            listener(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
          }
        });
      },
      write(line): void {
        child.stdin?.write(line);
      },
      onExit(listener): void {
        child.on("exit", listener);
      },
      kill(): void {
        child.stdin?.end();
        child.kill("SIGTERM");
      },
    };
  };
}

async function rig(t: TestContext, options: { readonly enabledRelay?: boolean } = {}): Promise<Rig> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-gcr-")));
  const socket = join(dir, "relay.sock");
  const audits: AuditEntryInput[] = [];
  // The helper asks in two steps, so the daemon side is the ticket layer over the broker; its own audit lines are not under test here.
  const tickets = createTicketBroker({
    sessionId: "sess-relay",
    stateDir: "/unused",
    broker: fixedBroker(audits),
    readState: () => "active",
    nowMs: () => NOW,
    audit: () => undefined,
  });
  const relay = createGitBrokerRelay({ sessionId: "sess-relay", broker: tickets, startRelay: helperRelay(socket) });
  t.after(() => {
    relay.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  if (options.enabledRelay !== false) {
    relay.start();
    for (let waited = 0; waited < 100; waited += 1) {
      try {
        if (statSync(socket).isSocket()) {
          break;
        }
      } catch {
        // The relay has not bound its socket yet.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }
  return { socket, dir, audits };
}

interface HelperRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runHelper(operation: string, stdin: string, socket: string): Promise<HelperRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, operation], {
      env: { PATH: process.env["PATH"] ?? "", REALM_GIT_BROKER_SOCKET: socket },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

const GET_INPUT = (path: string): string => `protocol=https\nhost=github.com\npath=${path}\n\n`;

void test("e2e: `get` for an allowlisted repository prints username, password and the expiry to git, and the broker audited the request", async (t) => {
  const { socket, audits } = await rig(t);
  const run = await runHelper("get", GET_INPUT("acme/widgets.git"), socket);
  assert.equal(run.code, 0);
  assert.equal(run.stdout, `username=x-access-token\npassword=${TOKEN}\npassword_expiry_utc=${String((NOW + 90_000) / 1000)}\n`);
  assert.equal(run.stderr, "");
  assert.deepEqual(
    audits.map((line) => [line.phase, line.outcome, line.path]),
    [
      ["admission", "ok", "github.com/acme/widgets"],
      ["result", "ok", "github.com/acme/widgets"],
    ],
  );
});

void test("e2e: `get` for a repository the broker refuses prints nothing on stdout, a hint on stderr and exits 0 so git falls through", async (t) => {
  const { socket } = await rig(t);
  const run = await runHelper("get", GET_INPUT("acme/other.git"), socket);
  assert.equal(run.code, 0);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /no credential from the realm broker/);
  assert.equal(run.stderr.includes(TOKEN), false);
});

void test("e2e: `get` with no relay listening, a non-https protocol or no path prints nothing credential-shaped and exits 0", async (t) => {
  const { socket } = await rig(t, { enabledRelay: false });
  const absent = await runHelper("get", GET_INPUT("acme/widgets"), socket);
  assert.equal(absent.code, 0);
  assert.equal(absent.stdout, "");
  assert.match(absent.stderr, /no credential from the realm broker/);
  const live = await rig(t);
  const http = await runHelper("get", "protocol=http\nhost=github.com\npath=acme/widgets\n\n", live.socket);
  assert.deepEqual([http.code, http.stdout, http.stderr], [0, "", ""]);
  const noPath = await runHelper("get", "protocol=https\nhost=github.com\n\n", live.socket);
  assert.deepEqual([noPath.code, noPath.stdout, noPath.stderr], [0, "", ""]);
  assert.deepEqual(live.audits, [], "a request git did not make reaches no broker");
});

void test("e2e: `store` and `erase` consume git's input, print nothing, exit 0 and write nothing", async (t) => {
  const { socket, dir, audits } = await rig(t);
  const before = readdirSync(dir).sort();
  const attributes = `protocol=https\nhost=github.com\npath=acme/widgets\nusername=x-access-token\npassword=${TOKEN}\n\n`;
  for (const operation of ["store", "erase"]) {
    const run = await runHelper(operation, attributes, socket);
    assert.deepEqual([run.code, run.stdout, run.stderr], [0, "", ""], operation);
  }
  assert.deepEqual(readdirSync(dir).sort(), before);
  assert.deepEqual(audits, [], "store and erase never reach the broker");
});

void test("e2e: an unknown operation is a usage error", async (t) => {
  const { socket } = await rig(t, { enabledRelay: false });
  const run = await runHelper("frobnicate", "", socket);
  assert.equal(run.code, 2);
  assert.equal(run.stdout, "");
});
