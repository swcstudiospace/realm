// realm confinement (Realm 20, E4 and E10): derive prints a deterministic report and exits 1 on any refusal, and phase
// reads or switches the session's confinement phase over the control socket.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type Policy } from "../../src/contract/validate.js";
import type { ControlReply, ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { runConfinementCommand } from "../../src/cli/confinement.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };

const POLICY: Policy = (() => {
  const result = validate("policy", { workspaceRoots: ["/ws"], egressAllow: [GITHUB], shellEnabled: false });
  assert.ok(result.ok);
  return result.value;
})();

interface Sent {
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

interface Scratch {
  readonly dir: string;
  readonly deps: Parameters<typeof runConfinementCommand>[1];
  readonly sent: Sent[];
  readonly graph: (name: string, content: string) => string;
}

function scratch(t: TestContext, reply: (request: ControlRequest) => Promise<ControlReply> = (request) => Promise.resolve({ id: request.id, result: {} })): Scratch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-confinement-cli-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const sent: Sent[] = [];
  const deps: Parameters<typeof runConfinementCommand>[1] = {
    socketPath: join(dir, "control.sock"),
    send: (_socketPath, request, timeoutMs) => {
      sent.push({ request, timeoutMs });
      return reply(request);
    },
    timeoutMs: undefined,
    policyPath: join(dir, "policy.json"),
    cwd: dir,
    readBasePolicy: () => POLICY,
  };
  return {
    dir,
    deps,
    sent,
    graph: (name, content) => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    },
  };
}

function graphOf(hosts: readonly object[], paths: readonly string[], tools: readonly string[]): string {
  return JSON.stringify({
    version: 1,
    phases: [{ id: "build", justification: "the whole task", needs: { hosts, paths, tools } }],
    edges: [],
  });
}

const NARROW = graphOf([GITHUB], ["/ws/src"], ["fs.read"]);
const WIDENING = graphOf([GITHUB, NPM], ["/ws", "/etc"], ["fs.read", "exec.shell"]);

void test("E4: derive prints the verdict, the trace, the comparison and the overlay, and exits 0 for a narrowing graph", async (t) => {
  const s = scratch(t);
  const result = await runConfinementCommand(["derive", "--graph", s.graph("narrow.json", NARROW)], s.deps);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^realm confinement derive: ok\n/);
  assert.ok(result.stdout.includes("external baseline not yet consumed"));
  assert.ok(result.stdout.includes("granted egress:github.com:443 (phases build; covered by egress:github.com:443)"));
  assert.ok(result.stdout.includes('"kind": "realm-confinement-overlay"'));
  assert.ok(!result.stdout.includes("refused"), "nothing was refused");
});

void test("E4: derive --json is one deterministic document and the same bytes on every run", async (t) => {
  const s = scratch(t);
  const graph = s.graph("narrow.json", NARROW);
  const first = await runConfinementCommand(["derive", "--graph", graph, "--json"], s.deps);
  const second = await runConfinementCommand(["derive", "--json", "--graph", graph], s.deps);
  assert.equal(first.stdout, second.stdout);
  const parsed = JSON.parse(first.stdout) as { ok: boolean; overlay: { egressAllow: unknown[] }; trace: unknown[]; comparison: { source: string; widened: number } };
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.overlay.egressAllow, [GITHUB]);
  assert.ok(parsed.trace.length > 0);
  assert.equal(parsed.comparison.source, "in-repo-derived");
  assert.equal(parsed.comparison.widened, 0);
});

void test("E4: a graph that asks for what the base denies exits 1, naming each refused grant in the trace", async (t) => {
  const s = scratch(t);
  const graph = s.graph("widening.json", WIDENING);
  const text = await runConfinementCommand(["derive", "--graph", graph], s.deps);
  assert.equal(text.exitCode, 1);
  assert.match(text.stdout, /^realm confinement derive: refused\n/);
  for (const grant of ["egress:registry.npmjs.org:443", "workspace-root:/etc", "capability:*:exec.shell"]) {
    assert.ok(text.stdout.includes(`refused ${grant} (phases build; POLICY_DENIED not-in-base)`), grant);
  }
  const json = await runConfinementCommand(["derive", "--graph", graph, "--json"], s.deps);
  assert.equal(json.exitCode, 1);
  const parsed = JSON.parse(json.stdout) as { ok: boolean; overlay: { egressAllow: unknown[]; workspaceRoots: string[] } };
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.overlay.egressAllow, [GITHUB], "the refused grants are not in the overlay");
  assert.deepEqual(parsed.overlay.workspaceRoots, ["/ws"]);
});

void test("E4: a malformed, missing or oversized graph fails closed with SCHEMA_INVALID and prints nothing on stdout", async (t) => {
  const s = scratch(t);
  const inputs = [
    s.graph("bad.json", "{"),
    s.graph("cycle.json", JSON.stringify({ version: 1, initial: "a", phases: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "a" }] })),
    join(s.dir, "missing.json"),
    s.graph("big.json", `{"pad":"${"x".repeat(300_000)}"}`),
  ];
  for (const graph of inputs) {
    const result = await runConfinementCommand(["derive", "--graph", graph], s.deps);
    assert.deepEqual(result, { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm confinement: SCHEMA_INVALID\n" }, graph);
  }
});

void test("E4: derive reads the policy file as written and never writes it", async (t) => {
  const s = scratch(t);
  const workspace = join(s.dir, "ws");
  mkdirSync(workspace);
  const policyPath = join(s.dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ workspaceRoots: [workspace], egressAllow: [GITHUB, NPM], confinement: { overlayPath: join(s.dir, "overlay.json") } }));
  const before = readFileSync(policyPath);
  const graph = s.graph("g.json", graphOf([GITHUB], [workspace], ["fs.read"]));
  const result = await runConfinementCommand(["derive", "--graph", graph, "--json"], {
    socketPath: s.deps.socketPath,
    send: s.deps.send,
    timeoutMs: undefined,
    policyPath,
    cwd: s.dir,
  });
  assert.equal(result.exitCode, 0, "the overlay path is not required to exist for a derivation");
  assert.deepEqual(readFileSync(policyPath), before);
});

void test("E4: a usage error exits 2 with the usage on stderr", async (t) => {
  const s = scratch(t);
  const cases: readonly (readonly string[])[] = [
    [],
    ["derive"],
    ["derive", "--graph"],
    ["derive", "--json"],
    ["derive", "--graph", "a.json", "--graph", "b.json"],
    ["derive", "--graph", "a.json", "--json", "--json"],
    ["derive", "--graph", "a.json", "extra"],
    ["phase", "--to"],
    ["phase", "--bogus", "x"],
    ["phase", "--fence", "3"],
    ["phase", "--receipt", "r.json"],
    ["phase", "--to", "install", "--receipt"],
    ["phase", "--to", "install", "--receipt", "a.json", "--receipt", "b.json"],
    ["unknown"],
  ];
  for (const words of cases) {
    const result = await runConfinementCommand(words, s.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm confinement /);
  }
  assert.deepEqual(s.sent, [], "a usage error contacts no daemon");
});

void test("E10: phase reads the phase in force and switches it, naming the workspace's selection", async (t) => {
  const s = scratch(t, (request) =>
    Promise.resolve({ id: request.id, result: { phase: "install", rules: [NPM], next: [], from: "fetch", switched: true } }),
  );
  const read = await runConfinementCommand(["phase"], s.deps);
  assert.equal(read.exitCode, 0);
  const switched = await runConfinementCommand(["phase", "--workspace", s.dir, "--to", "install"], s.deps);
  assert.equal(switched.exitCode, 0);
  assert.deepEqual(JSON.parse(switched.stdout), { phase: "install", rules: [NPM], next: [], from: "fetch", switched: true });
  assert.equal(s.sent.length, 2);
  const [readSent, switchSent] = s.sent;
  assert.equal(readSent?.request.method, "egress-phase");
  assert.deepEqual(Object.keys(readSent.request.params ?? {}), ["selection"], "a read names no phase");
  assert.equal((switchSent?.request.params as { phase?: string }).phase, "install");
  assert.equal((switchSent?.request.params as { selection: { workspaceRoot: string } }).selection.workspaceRoot, s.dir);
  assert.ok((switchSent?.timeoutMs ?? 0) > 0);
});

void test("E10: a daemon refusal and an absent daemon are refusals with a catalogue code, never a stack", async (t) => {
  const refused = scratch(t, (request) => Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } }));
  assert.deepEqual(await runConfinementCommand(["phase", "--to", "fetch"], refused.deps), {
    exitCode: 1,
    stdout: "POLICY_DENIED\n",
    stderr: "realm confinement: POLICY_DENIED\n",
  });
  const absent = scratch(t, () => Promise.reject(new DaemonAbsentError()));
  assert.deepEqual(await runConfinementCommand(["phase"], absent.deps), {
    exitCode: 1,
    stdout: "REALM_NOT_ACTIVE\n",
    stderr: "realm confinement: REALM_NOT_ACTIVE\n",
  });
});

void test("FF-C-3: a switch carries the binding receipt of --receipt as the bindingReceipt member, and a file that is not JSON is SCHEMA_INVALID before the daemon is asked", async (t) => {
  const s = scratch(t, (request) => Promise.resolve({ id: request.id, result: { phase: "install", switched: true } }));
  const receipt = { contractId: "realm-binding-receipt", digest: "d".repeat(64) };
  const file = s.graph("receipt.json", JSON.stringify(receipt));
  const switched = await runConfinementCommand(["phase", "--to", "install", "--fence", "4", "--receipt", file], s.deps);
  assert.equal(switched.exitCode, 0);
  const params = s.sent[0]?.request.params as { phase: string; fence: number; bindingReceipt: unknown };
  assert.deepEqual({ phase: params.phase, fence: params.fence, bindingReceipt: params.bindingReceipt }, { phase: "install", fence: 4, bindingReceipt: receipt });
  const broken = await runConfinementCommand(["phase", "--to", "install", "--receipt", s.graph("broken.json", "{")], s.deps);
  assert.equal(broken.exitCode, 1);
  assert.equal(broken.stderr, "realm confinement: SCHEMA_INVALID\n");
  assert.equal(s.sent.length, 1, "the unreadable receipt never reached the daemon");
});
