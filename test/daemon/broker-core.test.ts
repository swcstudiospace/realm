// The generic broker (Realm 20, E9): one registry of declared capabilities, decided by one core. The broker runs against a
// temporary state directory and a recording resolver; the audit writer is the real appendAudit unless a test injects a
// recording or failing function. The legacy git credential front must decide exactly as an equal declared capability does.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { BrokerCapabilityPolicy, GitCredentialsPolicy } from "../../src/contract/validate.js";
import { compileBrokerRegistry, type BrokeredCapability } from "../../src/core/broker-registry.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { STATES, type State } from "../../src/core/states.js";
import { createBroker, type Broker, type BrokerGrant, type BrokerResolver } from "../../src/daemon/broker-core.js";
import { createGitBroker } from "../../src/daemon/git-broker.js";

const TOKEN = "npm_" + "BROKERCORESECRET" + "0123456789abcdef";
const TOKEN_FILE = "/host/tokens/npm-registry";
const SESSION = "sess-broker-core";
const NOW = 1_800_000_000_000;

const GIT: GitCredentialsPolicy = {
  enabled: true,
  source: "git-helper",
  hosts: ["github.com"],
  repos: ["acme/widgets"],
  ttlSeconds: 120,
};

const NPM: BrokerCapabilityPolicy = {
  id: "npm",
  kind: "file-token",
  tokenFile: TOKEN_FILE,
  hosts: ["registry.npmjs.org"],
  paths: ["/@acme/", "/left-pad"],
  ttlSeconds: 90,
  rate: { requests: 3, windowSeconds: 10 },
};

interface Resolved {
  readonly capability: string;
  readonly host: string;
  readonly path: string;
}

interface Harness {
  readonly broker: Broker;
  readonly stateDir: string;
  readonly audits: AuditEntryInput[];
  readonly resolved: Resolved[];
  readonly clock: { now: number; mono: number };
  readonly setState: (state: State) => void;
}

interface HarnessOptions {
  readonly capabilities?: readonly BrokeredCapability[];
  readonly state?: State;
  readonly resolve?: BrokerResolver;
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
  readonly realAudit?: boolean;
}

function registryOf(brokers: readonly BrokerCapabilityPolicy[], gitCredentials: GitCredentialsPolicy = GIT): readonly BrokeredCapability[] {
  return compileBrokerRegistry({ gitCredentials, brokers });
}

function harness(t: TestContext, options: HarnessOptions = {}): Harness {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-broker-core-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const audits: AuditEntryInput[] = [];
  const resolved: Resolved[] = [];
  const clock = { now: NOW, mono: 5_000 };
  let state: State = options.state ?? "active";
  const recording = (_dir: string, input: AuditEntryInput): void => {
    audits.push(input);
  };
  const broker = createBroker({
    sessionId: SESSION,
    stateDir,
    capabilities: options.capabilities ?? registryOf([NPM]),
    readState: () => state,
    resolve:
      options.resolve ??
      ((capability, host, path) => {
        resolved.push({ capability: capability.id, host, path });
        return Promise.resolve({ username: capability.kind === "file-token" ? "token" : "x-access-token", password: TOKEN });
      }),
    nowMs: () => clock.now,
    monotonicMs: () => clock.mono,
    ...(options.realAudit === true ? {} : { audit: options.audit ?? recording }),
  });
  return {
    broker,
    stateDir,
    audits,
    resolved,
    clock,
    setState: (next) => {
      state = next;
    },
  };
}

async function refusedWith(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a refusal is a RealmError");
    return error.code;
  }
  return assert.fail("expected a refusal");
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...filesUnder(path));
    } else {
      out.push(path);
    }
  }
  return out;
}

const NPM_REQUEST = { capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" };

void test("a declared file-token capability grants an allowlisted host and path with its own ttl, normalizing the host case and a trailing slash", async (t) => {
  const h = harness(t);
  const grant = await h.broker.request({ capability: "npm", host: "Registry.NPMJS.org", path: "/@acme/pkg/" });
  assert.deepEqual(grant, { username: "token", password: TOKEN, expiresAtMs: NOW + 90_000 });
  assert.deepEqual(h.resolved, [{ capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" }]);
});

void test("a path entry without a trailing slash is exact, and one with it covers the directory and everything under it", async (t) => {
  const h = harness(t, { capabilities: registryOf([{ ...NPM, rate: { requests: 100, windowSeconds: 10 } }]) });
  for (const path of ["/left-pad", "/left-pad/", "/@acme", "/@acme/deep/er"]) {
    assert.equal((await h.broker.request({ capability: "npm", host: "registry.npmjs.org", path })).password, TOKEN, path);
  }
  for (const path of ["/left-pad/x", "/left-padding", "/@acmee/pkg", "/other", "/"]) {
    assert.equal(await refusedWith(h.broker.request({ capability: "npm", host: "registry.npmjs.org", path })), "POLICY_DENIED", path);
  }
});

void test("a capability that is not declared is refused POLICY_DENIED, never resolved, and audited as an undeclared broker request", async (t) => {
  const h = harness(t);
  assert.equal(await refusedWith(h.broker.request({ capability: "pypi", host: "pypi.org", path: "/simple" })), "POLICY_DENIED");
  assert.deepEqual(h.resolved, []);
  assert.deepEqual(
    h.audits.map((line) => [line.tool, line.phase, line.outcome, line.path]),
    [
      ["broker.undeclared", "admission", "ok", "pypi.org/simple"],
      ["broker.undeclared", "result", "POLICY_DENIED", "pypi.org/simple"],
    ],
  );
  assert.equal(h.broker.describe().unattributedRefused, 1);
});

void test("a request that names no capability addresses the legacy git capability, which is refused when only another is declared", async (t) => {
  const h = harness(t, { capabilities: compileBrokerRegistry({ brokers: [NPM] }) });
  assert.equal(await refusedWith(h.broker.request({ host: "github.com", path: "acme/widgets" })), "POLICY_DENIED");
  assert.deepEqual(h.resolved, []);
  assert.equal(h.audits[0]?.tool, "git.credential");
});

void test("a host outside the capability's allowlist is refused POLICY_DENIED and never resolved, whichever capability is named", async (t) => {
  const h = harness(t, { capabilities: registryOf([NPM]) });
  for (const request of [
    { capability: "npm", host: "registry.yarnpkg.com", path: "/@acme/pkg" },
    { capability: "npm", host: "registry.npmjs.org.evil.example", path: "/@acme/pkg" },
    { capability: "npm", host: "github.com", path: "/@acme/pkg" },
    { capability: "git", host: "registry.npmjs.org", path: "acme/widgets" },
    { capability: "git", host: "github.com", path: "acme/other" },
  ]) {
    assert.equal(await refusedWith(h.broker.request(request)), "POLICY_DENIED", JSON.stringify(request));
  }
  assert.deepEqual(h.resolved, []);
});

void test("each capability has its own rate window: the one over its limit is refused POLICY_DENIED without resolving, another is unaffected, and the window reopens", async (t) => {
  const h = harness(t);
  for (let index = 0; index < 3; index += 1) {
    await h.broker.request(NPM_REQUEST);
  }
  assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "POLICY_DENIED");
  assert.equal(h.resolved.length, 3);
  assert.equal((await h.broker.request({ host: "github.com", path: "acme/widgets" })).password, TOKEN, "the git capability has its own window");
  h.clock.mono += 10_000;
  assert.equal((await h.broker.request(NPM_REQUEST)).password, TOKEN);
});

void test("the rate windows follow the monotonic clock: a wall clock stepped back does not lock the capability out, and one stepped forward does not reopen a full window", async (t) => {
  const h = harness(t);
  for (let index = 0; index < 3; index += 1) {
    await h.broker.request(NPM_REQUEST);
  }
  h.clock.now += 3_600_000;
  assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "POLICY_DENIED", "a wall clock step forward is not time passing");
  h.clock.now -= 7_200_000;
  h.clock.mono += 10_000;
  assert.equal((await h.broker.request(NPM_REQUEST)).password, TOKEN, "a wall clock step back does not extend the window");
});

void test("a request refused at the host or path allowlist, or while the session is not active, is not charged to the capability window", async (t) => {
  const h = harness(t);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(await refusedWith(h.broker.request({ capability: "npm", host: "evil.example.org", path: "/@acme/pkg" })), "POLICY_DENIED");
    assert.equal(await refusedWith(h.broker.request({ capability: "npm", host: "registry.npmjs.org", path: "/other" })), "POLICY_DENIED");
  }
  h.setState("stopping");
  assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "REALM_NOT_ACTIVE");
  h.setState("active");
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await h.broker.request(NPM_REQUEST)).password, TOKEN, `granted ${String(index)}`);
  }
  assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "POLICY_DENIED", "only decided requests that reached the resolver fill the window");
  assert.equal(h.resolved.length, 3);
});

void test("the session-wide guard window refuses a looping process however many capabilities it names, and reopens", async (t) => {
  const roomy: BrokerCapabilityPolicy = { ...NPM, rate: { requests: 1000, windowSeconds: 3600 } };
  const h = harness(t, { capabilities: registryOf([roomy]) });
  for (let index = 0; index < 120; index += 1) {
    await h.broker.request(NPM_REQUEST);
  }
  assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "POLICY_DENIED");
  assert.equal(await refusedWith(h.broker.request({ capability: "unknown", host: "pypi.org", path: "/x" })), "POLICY_DENIED");
  assert.equal(h.resolved.length, 120);
  h.clock.mono += 60_000;
  assert.equal((await h.broker.request(NPM_REQUEST)).password, TOKEN);
});

void test("every state but active refuses REALM_NOT_ACTIVE for every capability, and the broker answers again once the session is active", async (t) => {
  const h = harness(t, { capabilities: registryOf([{ ...NPM, rate: { requests: 100, windowSeconds: 10 } }]) });
  for (const state of STATES.filter((candidate) => candidate !== "active")) {
    h.setState(state);
    assert.equal(await refusedWith(h.broker.request(NPM_REQUEST)), "REALM_NOT_ACTIVE", state);
    assert.equal(await refusedWith(h.broker.request({ host: "github.com", path: "acme/widgets" })), "REALM_NOT_ACTIVE", state);
  }
  assert.deepEqual(h.resolved, []);
  h.setState("active");
  assert.equal((await h.broker.request(NPM_REQUEST)).password, TOKEN);
});

void test("a request that is not a safe host and path, or that names a malformed capability, is SCHEMA_INVALID, is not audited and is never resolved", async (t) => {
  const h = harness(t, { capabilities: registryOf([{ ...NPM, rate: { requests: 100, windowSeconds: 10 } }]) });
  const malformed: unknown[] = [
    null,
    "npm",
    [],
    { capability: "npm", host: "registry.npmjs.org" },
    { capability: "npm", path: "/@acme/pkg" },
    { capability: "NPM", host: "registry.npmjs.org", path: "/@acme/pkg" },
    { capability: 7, host: "registry.npmjs.org", path: "/@acme/pkg" },
    { capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg", extra: 1 },
    { capability: "npm", host: "registry.npmjs.org:443", path: "/@acme/pkg" },
    { capability: "npm", host: "", path: "/@acme/pkg" },
    { capability: "npm", host: "registry.npmjs.org", path: "" },
    { capability: "npm", host: "registry.npmjs.org", path: "/@acme/../secret" },
    { capability: "npm", host: "registry.npmjs.org", path: "/@acme/%2e%2e/secret" },
    { capability: "npm", host: "registry.npmjs.org", path: "//left-pad" },
    { capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg?token=1" },
    { capability: "npm", host: "registry.npmjs.org", path: `/${"a".repeat(300)}` },
    { capability: "npm", host: "registry.npmjs.org", path: "left-pad" },
    { capability: "git", host: "github.com", path: "acme" },
    { host: "github.com", path: "acme/widgets/extra" },
  ];
  for (const request of malformed) {
    assert.equal(await refusedWith(h.broker.request(request)), "SCHEMA_INVALID", JSON.stringify(request));
  }
  assert.deepEqual(h.audits, []);
  assert.deepEqual(h.resolved, []);
});

void test("an audited grant writes an admission and a result line carrying the capability, host, path and outcome only", async (t) => {
  const h = harness(t);
  await h.broker.request(NPM_REQUEST);
  assert.equal(h.audits.length, 2);
  for (const line of h.audits) {
    assert.equal(line.sessionId, SESSION);
    assert.equal(line.tool, "broker.npm");
    assert.equal(line.path, "registry.npmjs.org/@acme/pkg");
    assert.equal(line.outcome, "ok");
    assert.equal(JSON.stringify(line).includes(TOKEN), false);
  }
  assert.equal(h.audits[0]?.phase, "admission");
  assert.equal(h.audits[1]?.phase, "result");
  assert.equal(h.audits[0].correlationId, h.audits[1].correlationId);
});

void test("a resolver failure is audited as POLICY_DENIED and rethrown as that code, whatever text the failure carried", async (t) => {
  const h = harness(t, { resolve: () => Promise.reject(new Error(`resolver said ${TOKEN}`)) });
  try {
    await h.broker.request(NPM_REQUEST);
    assert.fail("expected a refusal");
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    assert.equal(error.code, "POLICY_DENIED");
    assert.equal(error.message.includes(TOKEN), false);
  }
  assert.equal(h.audits.at(-1)?.outcome, "POLICY_DENIED");
  assert.equal(JSON.stringify(h.audits).includes(TOKEN), false);
});

void test("a failed admission write refuses before any resolution, and a failed result write hands out no grant", async (t) => {
  const admissionFails = harness(t, {
    audit: () => {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    },
  });
  assert.equal(await refusedWith(admissionFails.broker.request(NPM_REQUEST)), "AUDIT_WRITE_FAILED");
  assert.deepEqual(admissionFails.resolved, []);

  let writes = 0;
  const resultFails = harness(t, {
    audit: () => {
      writes += 1;
      if (writes === 2) {
        throw new Error("disk full");
      }
    },
  });
  assert.equal(await refusedWith(resultFails.broker.request(NPM_REQUEST)), "AUDIT_WRITE_FAILED");
});

void test("the real audit chain, the state directory and describe() never contain the token or the token file path, and only the audit lines are persisted", async (t) => {
  const h = harness(t, { realAudit: true });
  const grant: BrokerGrant = await h.broker.request(NPM_REQUEST);
  assert.equal(grant.password, TOKEN);
  await refusedWith(h.broker.request({ capability: "npm", host: "registry.npmjs.org", path: "/other" }));
  await refusedWith(h.broker.request({ capability: "pypi", host: "pypi.org", path: "/simple" }));
  const files = filesUnder(h.stateDir);
  assert.deepEqual(
    files.map((file) => file.slice(h.stateDir.length + 1)),
    [join("audit", `${SESSION}.jsonl`)],
  );
  const text = readFileSync(files[0] ?? "", "utf8");
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes(TOKEN.slice(8)), false);
  assert.equal(text.includes(TOKEN_FILE), false);
  const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    lines.map((line) => [line["tool"], line["phase"], line["outcome"], line["path"]]),
    [
      ["broker.npm", "admission", "ok", "registry.npmjs.org/@acme/pkg"],
      ["broker.npm", "result", "ok", "registry.npmjs.org/@acme/pkg"],
      ["broker.npm", "admission", "ok", "registry.npmjs.org/other"],
      ["broker.npm", "result", "POLICY_DENIED", "registry.npmjs.org/other"],
      ["broker.undeclared", "admission", "ok", "pypi.org/simple"],
      ["broker.undeclared", "result", "POLICY_DENIED", "pypi.org/simple"],
    ],
  );
  const status = JSON.stringify(h.broker.describe());
  assert.equal(status.includes(TOKEN), false);
  assert.equal(status.includes(TOKEN_FILE), false);
});

void test("describe lists the declared capabilities with their allowlists and decision counts, and carries no credential, token file or user name", async (t) => {
  const h = harness(t);
  assert.deepEqual(h.broker.describe().capabilities.map((capability) => [capability.id, capability.granted, capability.refused, capability.lastOutcome]), [
    ["git", 0, 0, null],
    ["npm", 0, 0, null],
  ]);
  await h.broker.request(NPM_REQUEST);
  await refusedWith(h.broker.request({ capability: "npm", host: "registry.npmjs.org", path: "/other" }));
  h.setState("stopping");
  await refusedWith(h.broker.request({ host: "github.com", path: "acme/widgets" }));
  await refusedWith(h.broker.request({ capability: "BAD", host: "x", path: "/" }));
  const status = h.broker.describe();
  assert.deepEqual(status.capabilities, [
    {
      id: "git",
      kind: "git-credential",
      source: "git-helper",
      hosts: ["github.com"],
      paths: ["acme/widgets"],
      ttlSeconds: 120,
      rate: { requests: 20, windowSeconds: 60 },
      granted: 0,
      refused: 1,
      lastOutcome: "REALM_NOT_ACTIVE",
    },
    {
      id: "npm",
      kind: "file-token",
      source: "file-token",
      hosts: ["registry.npmjs.org"],
      paths: ["/@acme/", "/left-pad"],
      ttlSeconds: 90,
      rate: { requests: 3, windowSeconds: 10 },
      granted: 1,
      refused: 1,
      lastOutcome: "POLICY_DENIED",
    },
  ]);
  assert.equal(status.unattributedRefused, 1);
  const text = JSON.stringify(status);
  assert.equal(text.includes(TOKEN_FILE), false);
  assert.equal(text.includes('"username"'), false);
});

// ---- The legacy gitCredentials key and an equal declared capability decide alike ----------------------------------------------

async function outcomeOf(request: () => Promise<BrokerGrant>): Promise<string> {
  try {
    const grant = await request();
    return `ok:${String(grant.expiresAtMs)}:${grant.username}`;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
}

void test("the legacy gitCredentials key, normalised into the registry, decides every request as an equal declared git-credential capability does", async (t) => {
  const mirrorPolicy: BrokerCapabilityPolicy = {
    id: "mirror",
    kind: "git-credential",
    source: "git-helper",
    hosts: [...GIT.hosts],
    paths: [...GIT.repos],
    ttlSeconds: GIT.ttlSeconds,
    rate: { requests: 20, windowSeconds: 60 },
  };
  const requests: { readonly host: string; readonly path: string }[] = [
    { host: "github.com", path: "acme/widgets" },
    { host: "GitHub.COM", path: "/Acme/Widgets.git/" },
    { host: "github.com", path: "acme/other" },
    { host: "github.com", path: "other/widgets" },
    { host: "gitlab.com", path: "acme/widgets" },
    { host: "github.com.evil.example", path: "acme/widgets" },
    { host: "github.com", path: "acme" },
    { host: "github.com", path: "acme/widgets/extra" },
    { host: "github.com", path: "../acme/widgets" },
    { host: "", path: "acme/widgets" },
  ];
  for (const state of STATES) {
    const legacy = harness(t, { state, capabilities: compileBrokerRegistry({ gitCredentials: GIT }) });
    const declared = harness(t, { state, capabilities: compileBrokerRegistry({ brokers: [mirrorPolicy] }) });
    for (const request of requests) {
      const left = await outcomeOf(() => legacy.broker.request(request));
      const right = await outcomeOf(() => declared.broker.request({ capability: "mirror", ...request }));
      assert.equal(left, right, `${state} ${JSON.stringify(request)}`);
    }
  }
  const front = createGitBroker({
    sessionId: SESSION,
    stateDir: "/unused",
    policy: GIT,
    readState: () => "active",
    resolve: () => Promise.resolve({ username: "x-access-token", password: TOKEN }),
    nowMs: () => NOW,
    audit: () => undefined,
  });
  assert.deepEqual(await front.request({ host: "github.com", path: "acme/widgets" }), { username: "x-access-token", password: TOKEN, expiresAtMs: NOW + 120_000 });
});
