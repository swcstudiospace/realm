// The relay and the in-sandbox helper carrying brokered capabilities beyond git (Realm 20, E9): a request frame may name a
// capability, and `git-credential-realm token` asks for one. The framing runs against a fake relay process; the end-to-end
// cases run the real sandbox/git-credential-realm.cjs as the relay child and as the token client, against a real unix socket
// in a temporary directory and a real broker, so the whole path is exercised without Podman or OpenShell.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { BrokerCapabilityPolicy } from "../../src/contract/validate.js";
import { compileBrokerRegistry } from "../../src/core/broker-registry.js";
import { createBroker, type Broker, type BrokerRequester } from "../../src/daemon/broker-core.js";
import { createTicketBroker } from "../../src/daemon/broker-tickets.js";
import { createGitBrokerRelay, type RelaySpawner } from "../../src/daemon/git-broker-relay.js";

const TOKEN = "npm_" + "RELAYBROKERSECRET" + "0123456789abcdef";
const NOW = 1_800_000_000_000;
const NPM: BrokerCapabilityPolicy = {
  id: "npm",
  kind: "file-token",
  tokenFile: "/host/tokens/npm",
  hosts: ["registry.npmjs.org"],
  paths: ["/@acme/"],
  ttlSeconds: 60,
};
// The compiled test lives in dist/test/daemon, so three levels up is the repository root.
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sandbox", "git-credential-realm.cjs");

function realBroker(audits: AuditEntryInput[] = []): Broker {
  return createBroker({
    sessionId: "sess-broker-relay",
    stateDir: "/unused",
    capabilities: compileBrokerRegistry({ brokers: [NPM] }),
    readState: () => "active",
    resolve: () => Promise.resolve({ username: "token", password: TOKEN }),
    nowMs: () => NOW,
    audit: (_dir, input) => {
      audits.push(input);
    },
  });
}

// ---- Framing, against a fake relay process --------------------------------------------------------------------------------

interface Fake extends ReturnType<RelaySpawner> {
  readonly written: string[];
  emit(line: string): void;
}

function fakeProcess(): Fake {
  let lineListener: ((line: string) => void) | undefined;
  const fake: Fake = {
    written: [],
    onLine: (listener) => {
      lineListener = listener;
    },
    write: (line) => {
      fake.written.push(line);
    },
    onExit: () => undefined,
    kill: () => undefined,
    emit: (line) => {
      lineListener?.(line);
    },
  };
  return fake;
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function started(t: TestContext, broker: BrokerRequester): Fake {
  const processes: Fake[] = [];
  const relay = createGitBrokerRelay({
    sessionId: "sess-broker-relay",
    broker,
    startRelay: () => {
      const next = fakeProcess();
      processes.push(next);
      return next;
    },
  });
  t.after(() => {
    relay.stop();
  });
  relay.start();
  const child = processes[0];
  assert.ok(child !== undefined);
  return child;
}

void test("a frame without a capability asks the broker for { host, path } exactly as the git helper always did, and one with a capability adds it", async (t) => {
  const seen: unknown[] = [];
  const child = started(t, {
    request: (raw) => {
      seen.push(raw);
      return Promise.resolve({ username: "u", password: "p", expiresAtMs: NOW });
    },
  });
  child.emit(JSON.stringify({ id: 1, host: "github.com", path: "acme/widgets" }));
  child.emit(JSON.stringify({ id: 2, capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" }));
  await settle();
  assert.deepEqual(seen, [
    { host: "github.com", path: "acme/widgets" },
    { capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" },
  ]);
});

void test("a frame with a well-formed ticket is passed to the broker with it and answered under its id, and a malformed ticket drops the frame", async (t) => {
  const seen: unknown[] = [];
  const child = started(t, {
    request: (raw) => {
      seen.push(raw);
      return Promise.resolve({ marker: 1 });
    },
  });
  const ticket = "rbt1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  child.emit(JSON.stringify({ id: 1, host: "github.com", path: "acme/widgets", ticket }));
  child.emit(JSON.stringify({ id: 2, capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg", ticket }));
  child.emit(JSON.stringify({ id: 3, host: "github.com", path: "acme/widgets", ticket: "rbt1.short" }));
  child.emit(JSON.stringify({ id: 4, host: "github.com", path: "acme/widgets", ticket: 7 }));
  await settle();
  assert.deepEqual(seen, [
    { host: "github.com", path: "acme/widgets", ticket },
    { host: "registry.npmjs.org", path: "/@acme/pkg", capability: "npm", ticket },
  ]);
  assert.equal(child.written.length, 2);
});

void test("a capability frame is answered with the grant under its id, and a refused one with ok:false and no code", async (t) => {
  const child = started(t, realBroker());
  child.emit(JSON.stringify({ id: 4, capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" }));
  child.emit(JSON.stringify({ id: 5, capability: "npm", host: "registry.npmjs.org", path: "/other" }));
  child.emit(JSON.stringify({ id: 6, capability: "pypi", host: "pypi.org", path: "/simple" }));
  await settle();
  const answers = child.written.map((line) => JSON.parse(line) as { readonly id: number });
  answers.sort((a, b) => a.id - b.id);
  assert.deepEqual(answers, [
    { id: 4, ok: true, username: "token", password: TOKEN, expiresAtMs: NOW + 60_000 },
    { id: 5, ok: false },
    { id: 6, ok: false },
  ]);
});

void test("a capability member that is not a well-formed id, or an extra key beside it, drops the frame without a broker call", async (t) => {
  const seen: unknown[] = [];
  const child = started(t, {
    request: (raw) => {
      seen.push(raw);
      return Promise.reject(new Error("must not be called"));
    },
  });
  for (const line of [
    JSON.stringify({ id: 1, capability: "NPM", host: "registry.npmjs.org", path: "/a" }),
    JSON.stringify({ id: 1, capability: 7, host: "registry.npmjs.org", path: "/a" }),
    JSON.stringify({ id: 1, capability: null, host: "registry.npmjs.org", path: "/a" }),
    JSON.stringify({ id: 1, capability: "", host: "registry.npmjs.org", path: "/a" }),
    JSON.stringify({ id: 1, capability: "npm", host: "registry.npmjs.org", path: "/a", extra: true }),
    JSON.stringify({ id: 1, extra: "npm", host: "registry.npmjs.org", path: "/a", other: 1 }),
  ]) {
    child.emit(line);
  }
  await settle();
  assert.deepEqual(seen, []);
  assert.deepEqual(child.written, []);
});

// ---- End to end: the real helper script as relay and as token client ------------------------------------------------------

interface Rig {
  readonly socket: string;
  readonly audits: AuditEntryInput[];
}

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

async function rig(t: TestContext): Promise<Rig> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-bcr-")));
  const socket = join(dir, "relay.sock");
  const audits: AuditEntryInput[] = [];
  // The helper asks in two steps, so the daemon side is the ticket layer over the broker; its own audit lines are not under test here.
  const tickets = createTicketBroker({
    sessionId: "sess-broker-relay",
    stateDir: "/unused",
    broker: realBroker(audits),
    readState: () => "active",
    nowMs: () => NOW,
    audit: () => undefined,
  });
  const relay = createGitBrokerRelay({ sessionId: "sess-broker-relay", broker: tickets, startRelay: helperRelay(socket) });
  t.after(() => {
    relay.stop();
    rmSync(dir, { recursive: true, force: true });
  });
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
  return { socket, audits };
}

interface HelperRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runHelper(args: readonly string[], socket: string): Promise<HelperRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, ...args], {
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
    child.stdin.end();
  });
}

void test("e2e: `token` for a declared capability prints the token alone on stdout and exits 0, and the broker audited the request under the capability", async (t) => {
  const { socket, audits } = await rig(t);
  const run = await runHelper(["token", "npm", "registry.npmjs.org", "/@acme/pkg"], socket);
  assert.equal(run.code, 0);
  assert.equal(run.stdout, `${TOKEN}\n`);
  assert.equal(run.stderr, "");
  assert.deepEqual(
    audits.map((line) => [line.tool, line.phase, line.outcome, line.path]),
    [
      ["broker.npm", "admission", "ok", "registry.npmjs.org/@acme/pkg"],
      ["broker.npm", "result", "ok", "registry.npmjs.org/@acme/pkg"],
    ],
  );
  assert.equal(JSON.stringify(audits).includes(TOKEN), false);
});

void test("e2e: `token` refused by the broker prints nothing on stdout, a hint on stderr and exits 1, so a script fails rather than using an empty token", async (t) => {
  const { socket } = await rig(t);
  for (const args of [
    ["token", "npm", "registry.npmjs.org", "/other"],
    ["token", "npm", "evil.example", "/@acme/pkg"],
    ["token", "pypi", "pypi.org", "/simple"],
  ]) {
    const run = await runHelper(args, socket);
    assert.equal(run.code, 1, args.join(" "));
    assert.equal(run.stdout, "", args.join(" "));
    assert.match(run.stderr, /no token from the realm broker/);
    assert.equal(run.stderr.includes(TOKEN), false);
  }
});

void test("e2e: `token` with no relay listening exits 1 without output, and with a malformed capability or missing words is a usage error", async (t) => {
  const { socket } = await rig(t);
  const absent = await runHelper(["token", "npm", "registry.npmjs.org", "/@acme/pkg"], `${socket}.absent`);
  assert.deepEqual([absent.code, absent.stdout], [1, ""]);
  for (const args of [["token"], ["token", "npm"], ["token", "npm", "registry.npmjs.org"], ["token", "NPM", "registry.npmjs.org", "/a"], ["token", "", "registry.npmjs.org", "/a"]]) {
    const run = await runHelper(args, socket);
    assert.equal(run.code, 2, args.join(" "));
    assert.equal(run.stdout, "");
  }
});
