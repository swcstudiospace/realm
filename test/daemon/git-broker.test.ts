// The host-side git credential broker and its host resolver. The broker runs against a temporary state directory and a
// fake resolver; the audit writer is the real appendAudit unless a test injects a recording or failing function.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { GitCredentialsPolicy } from "../../src/contract/validate.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { STATES, type State } from "../../src/core/states.js";
import { createGitBroker, type GitCredential } from "../../src/daemon/git-broker.js";
import type { HostCommandRunner } from "../../src/daemon/git-broker-host.js";
import { createHostCredentialResolver } from "../../src/daemon/git-credential-source.js";

const TOKEN = "ghp_" + "BROKERSECRETTOKEN" + "0123456789abcdef";
const SESSION = "sess-broker";
const NOW = 1_800_000_000_000;

const POLICY: GitCredentialsPolicy = {
  enabled: true,
  source: "git-helper",
  hosts: ["github.com"],
  repos: ["acme/widgets"],
  ttlSeconds: 120,
};

interface Harness {
  readonly broker: ReturnType<typeof createGitBroker>;
  readonly stateDir: string;
  readonly audits: AuditEntryInput[];
  readonly resolved: { host: string; repo: string }[];
  readonly clock: { now: number; mono: number };
  readonly setState: (state: State) => void;
}

interface HarnessOptions {
  readonly policy?: GitCredentialsPolicy;
  readonly state?: State;
  readonly resolve?: (host: string, repo: string) => Promise<GitCredential>;
  // Real appendAudit when false (the default is a recording writer).
  readonly realAudit?: boolean;
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
  // The E5 fence gate: throws while the session is fenced.
  readonly fenceGate?: () => void;
}

function harness(t: TestContext, options: HarnessOptions = {}): Harness {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-git-broker-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const audits: AuditEntryInput[] = [];
  const resolved: { host: string; repo: string }[] = [];
  const clock = { now: NOW, mono: 5_000 };
  let state: State = options.state ?? "active";
  const recording = (_dir: string, input: AuditEntryInput): void => {
    audits.push(input);
  };
  const broker = createGitBroker({
    sessionId: SESSION,
    stateDir,
    policy: options.policy ?? POLICY,
    readState: () => state,
    resolve:
      options.resolve ??
      ((host, repo) => {
        resolved.push({ host, repo });
        return Promise.resolve({ username: "x-access-token", password: TOKEN });
      }),
    nowMs: () => clock.now,
    monotonicMs: () => clock.mono,
    ...(options.fenceGate === undefined ? {} : { fenceGate: options.fenceGate }),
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

const REQUEST = { host: "github.com", path: "acme/widgets.git" };

void test("an enabled broker grants an allowlisted host and repository with the policy ttl, normalizing case, a leading slash and .git", async (t) => {
  const h = harness(t);
  const grant = await h.broker.request({ host: "GitHub.COM", path: "/Acme/Widgets.git/" });
  assert.deepEqual(grant, { username: "x-access-token", password: TOKEN, expiresAtMs: NOW + 120_000 });
  assert.deepEqual(h.resolved, [{ host: "github.com", repo: "acme/widgets" }]);
});

void test("an audited grant writes an admission and a result line carrying host, repository and outcome only", async (t) => {
  const h = harness(t);
  await h.broker.request(REQUEST);
  assert.equal(h.audits.length, 2);
  const [admission, result] = h.audits;
  assert.ok(admission !== undefined && result !== undefined);
  assert.equal(admission.phase, "admission");
  assert.equal(result.phase, "result");
  for (const line of h.audits) {
    assert.equal(line.sessionId, SESSION);
    assert.equal(line.tool, "git.credential");
    assert.equal(line.path, "github.com/acme/widgets");
    assert.equal(line.outcome, "ok");
    assert.equal(JSON.stringify(line).includes(TOKEN), false);
  }
  assert.equal(admission.correlationId, result.correlationId);
});

void test("a broker that is off refuses every request, without resolving, and audits the refusal", async (t) => {
  const h = harness(t, { policy: { ...POLICY, enabled: false } });
  assert.equal(await refusedWith(h.broker.request(REQUEST)), "POLICY_DENIED");
  assert.deepEqual(h.resolved, []);
  assert.deepEqual(
    h.audits.map((line) => [line.phase, line.outcome]),
    [
      ["admission", "ok"],
      ["result", "POLICY_DENIED"],
    ],
  );
});

void test("a host or a repository outside the allowlists is refused POLICY_DENIED and never resolved", async (t) => {
  const h = harness(t);
  for (const request of [
    { host: "gitlab.com", path: "acme/widgets" },
    { host: "github.com", path: "acme/other" },
    { host: "github.com", path: "other/widgets" },
    { host: "github.com.evil.example", path: "acme/widgets" },
  ]) {
    assert.equal(await refusedWith(h.broker.request(request)), "POLICY_DENIED", JSON.stringify(request));
  }
  assert.deepEqual(h.resolved, []);
});

void test("empty allowlists allow nothing", async (t) => {
  const noHosts = harness(t, { policy: { ...POLICY, hosts: [] } });
  const noRepos = harness(t, { policy: { ...POLICY, repos: [] } });
  assert.equal(await refusedWith(noHosts.broker.request(REQUEST)), "POLICY_DENIED");
  assert.equal(await refusedWith(noRepos.broker.request(REQUEST)), "POLICY_DENIED");
});

void test("every state but active refuses REALM_NOT_ACTIVE, and the broker answers again once the session is active", async (t) => {
  const h = harness(t);
  for (const state of STATES.filter((candidate) => candidate !== "active")) {
    h.setState(state);
    assert.equal(await refusedWith(h.broker.request(REQUEST)), "REALM_NOT_ACTIVE", state);
  }
  assert.deepEqual(h.resolved, []);
  h.setState("active");
  assert.equal((await h.broker.request(REQUEST)).password, TOKEN);
});

void test("E5: a fenced session answers no credential: the gate refuses SESSION_FENCED, nothing is resolved, and the refusal is audited", async (t) => {
  let fenced = true;
  const h = harness(t, {
    fenceGate: () => {
      if (fenced) {
        throw makeRealmError("SESSION_FENCED");
      }
    },
  });
  assert.equal(await refusedWith(h.broker.request(REQUEST)), "SESSION_FENCED");
  assert.deepEqual(h.resolved, []);
  assert.deepEqual(h.audits.map((entry) => [entry.phase, entry.outcome]), [["admission", "ok"], ["result", "SESSION_FENCED"]]);
  fenced = false;
  assert.equal((await h.broker.request(REQUEST)).password, TOKEN, "an unfenced session answers as before");
});

void test("E5: an unreadable lease store refuses the credential, as it refuses a mutating call", async (t) => {
  const h = harness(t, {
    fenceGate: () => {
      throw makeRealmError("LEASE_STORE_FAILED");
    },
  });
  assert.equal(await refusedWith(h.broker.request(REQUEST)), "LEASE_STORE_FAILED");
  assert.deepEqual(h.resolved, []);
});

void test("a request that is not exactly a https host and an owner/name path is SCHEMA_INVALID, is not audited and is never resolved", async (t) => {
  const h = harness(t);
  const malformed: unknown[] = [
    null,
    "github.com/acme/widgets",
    [],
    { host: "github.com" },
    { path: "acme/widgets" },
    { host: "github.com", path: "acme/widgets", extra: 1 },
    { host: 1, path: "acme/widgets" },
    { host: "github.com", path: "acme" },
    { host: "github.com", path: "acme/widgets/extra" },
    { host: "github.com", path: "../acme/widgets" },
    { host: "github.com", path: "acme/../widgets" },
    { host: "git hub.com", path: "acme/widgets" },
    { host: "", path: "acme/widgets" },
    { host: "github.com", path: "" },
  ];
  for (const request of malformed) {
    assert.equal(await refusedWith(h.broker.request(request)), "SCHEMA_INVALID", JSON.stringify(request));
  }
  assert.deepEqual(h.audits, []);
  assert.deepEqual(h.resolved, []);
});

void test("more than 20 requests in a minute are refused POLICY_DENIED without resolving, and the window then reopens", async (t) => {
  const h = harness(t);
  for (let index = 0; index < 20; index += 1) {
    await h.broker.request(REQUEST);
  }
  assert.equal(h.resolved.length, 20);
  assert.equal(await refusedWith(h.broker.request(REQUEST)), "POLICY_DENIED");
  assert.equal(h.resolved.length, 20);
  h.clock.mono += 60_000;
  assert.equal((await h.broker.request(REQUEST)).password, TOKEN);
});

void test("a resolver failure is audited as POLICY_DENIED and rethrown as that code, whatever text the failure carried", async (t) => {
  const h = harness(t, { resolve: () => Promise.reject(new Error(`helper said ${TOKEN}`)) });
  assert.equal(await refusedWith(h.broker.request(REQUEST)), "POLICY_DENIED");
  assert.equal(h.audits.at(-1)?.outcome, "POLICY_DENIED");
  assert.equal(JSON.stringify(h.audits).includes(TOKEN), false);
});

void test("a failed admission write refuses before any resolution, and a failed result write hands out no grant", async (t) => {
  const admissionFails = harness(t, {
    audit: () => {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    },
  });
  assert.equal(await refusedWith(admissionFails.broker.request(REQUEST)), "AUDIT_WRITE_FAILED");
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
  assert.equal(await refusedWith(resultFails.broker.request(REQUEST)), "AUDIT_WRITE_FAILED");
});

void test("the real audit chain and the state directory never contain the token, and the broker persists nothing but its audit lines", async (t) => {
  const h = harness(t, { realAudit: true });
  const grant = await h.broker.request(REQUEST);
  assert.equal(grant.password, TOKEN);
  await refusedWith(h.broker.request({ host: "github.com", path: "acme/other" }));
  const files = filesUnder(h.stateDir);
  assert.deepEqual(
    files.map((file) => file.slice(h.stateDir.length + 1)),
    [join("audit", `${SESSION}.jsonl`)],
  );
  const text = readFileSync(files[0] ?? "", "utf8");
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes(TOKEN.slice(8)), false);
  const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    lines.map((line) => [line["tool"], line["phase"], line["outcome"], line["path"]]),
    [
      ["git.credential", "admission", "ok", "github.com/acme/widgets"],
      ["git.credential", "result", "ok", "github.com/acme/widgets"],
      ["git.credential", "admission", "ok", "github.com/acme/other"],
      ["git.credential", "result", "POLICY_DENIED", "github.com/acme/other"],
    ],
  );
});

// ---- The host resolver ----------------------------------------------------------------------------------------------------

interface Ran {
  file: string;
  args: readonly string[];
  input: string;
  env: Readonly<Record<string, string>>;
}

function fakeRun(outcome: { exitCode: number; stdout: string } | Error): { run: HostCommandRunner; ran: Ran[] } {
  const ran: Ran[] = [];
  const run: HostCommandRunner = (file, args, input, env) => {
    ran.push({ file, args, input, env });
    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
  };
  return { run, ran };
}

const HOST_ENV = { PATH: "/usr/bin", HOME: "/home/op", XDG_CONFIG_HOME: "/home/op/.config", GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN, SSH_AUTH_SOCK: "/tmp/agent" };

void test("the git-helper source runs a fixed `git credential fill` argv, feeds protocol, host and path, and gives the child only the allowlisted environment", async () => {
  const { run, ran } = fakeRun({ exitCode: 0, stdout: `protocol=https\nhost=github.com\nusername=octo\npassword=${TOKEN}\n` });
  const resolve = createHostCredentialResolver("git-helper", HOST_ENV, run);
  assert.deepEqual(await resolve("github.com", "acme/widgets"), { username: "octo", password: TOKEN });
  assert.equal(ran.length, 1);
  assert.equal(ran[0]?.file, "git");
  assert.deepEqual(ran[0].args, ["-c", "credential.useHttpPath=true", "credential", "fill"]);
  assert.equal(ran[0].input, "protocol=https\nhost=github.com\npath=acme/widgets\n\n");
  assert.deepEqual(ran[0].env, {
    PATH: "/usr/bin",
    HOME: "/home/op",
    XDG_CONFIG_HOME: "/home/op/.config",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
  });
});

void test("the gh source runs `gh auth token --hostname <host>` and answers with the token under x-access-token", async () => {
  const { run, ran } = fakeRun({ exitCode: 0, stdout: `${TOKEN}\n` });
  const resolve = createHostCredentialResolver("gh", HOST_ENV, run);
  assert.deepEqual(await resolve("github.com", "acme/widgets"), { username: "x-access-token", password: TOKEN });
  assert.equal(ran[0]?.file, "gh");
  assert.deepEqual(ran[0].args, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(ran[0].input, "");
});

void test("a failing, empty, partial or throwing host command is POLICY_DENIED with no child text", async () => {
  const outcomes: ({ exitCode: number; stdout: string } | Error)[] = [
    { exitCode: 128, stdout: `username=octo\npassword=${TOKEN}\n` },
    { exitCode: 0, stdout: "" },
    { exitCode: 0, stdout: `username=\npassword=${TOKEN}\n` },
    { exitCode: 0, stdout: `username=octo\npassword=${"x".repeat(5000)}\n` },
    new Error(`spawn failed ${TOKEN}`),
  ];
  for (const source of ["git-helper", "gh"] as const) {
    // A fill answer with a username and no password is a refusal only for the git-helper source; for gh the whole stdout is the token.
    const cases = source === "git-helper" ? [...outcomes, { exitCode: 0, stdout: "username=octo\n" }] : outcomes;
    for (const outcome of cases) {
      const { run } = fakeRun(outcome);
      const error: unknown = await createHostCredentialResolver(source, HOST_ENV, run)("github.com", "acme/widgets").then(
        () => undefined,
        (failure: unknown) => failure,
      );
      assert.ok(error instanceof RealmError, `${source} ${JSON.stringify(outcome)}`);
      assert.equal(error.code, "POLICY_DENIED");
      assert.equal(`${error.message} ${error.reason}`.includes(TOKEN), false);
    }
  }
});

void test("cancelling the resolver aborts the signal of every running host command, so its process group is killed, and the request is refused POLICY_DENIED", async () => {
  const signals: AbortSignal[] = [];
  const run: HostCommandRunner = (_file, _args, _input, _env, signal) =>
    new Promise((_resolve, reject) => {
      if (signal !== undefined) {
        signals.push(signal);
        signal.addEventListener("abort", () => {
          reject(makeRealmError("TOOL_TIMEOUT"));
        });
      }
    });
  const cancel = new AbortController();
  const resolve = createHostCredentialResolver("git-helper", HOST_ENV, run, cancel.signal);
  const pending = resolve("github.com", "acme/widgets").then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.equal(signals.length, 1);
  assert.equal(signals.some((signal) => signal.aborted), false);
  cancel.abort();
  assert.equal(signals.every((signal) => signal.aborted), true);
  const error = await pending;
  assert.ok(error instanceof RealmError);
  assert.equal(error.code, "POLICY_DENIED");
  const after = await resolve("github.com", "acme/widgets").then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.ok(after instanceof RealmError);
  assert.equal(signals.length, 1, "a cancelled resolver spawns nothing more");
});

void test("a hung host command is not queued behind: at most four run at once and the next is refused POLICY_DENIED without running", async () => {
  let started = 0;
  const run: HostCommandRunner = (_file, _args, _input, _env, signal) =>
    new Promise((_resolve, reject) => {
      started += 1;
      signal?.addEventListener("abort", () => {
        reject(makeRealmError("TOOL_TIMEOUT"));
      });
    });
  const cancel = new AbortController();
  const resolve = createHostCredentialResolver("gh", HOST_ENV, run, cancel.signal);
  const hung = [0, 1, 2, 3].map(() =>
    resolve("github.com", "acme/widgets").then(
      () => undefined,
      (failure: unknown) => failure,
    ),
  );
  assert.equal(started, 4);
  const over = await resolve("github.com", "acme/widgets").then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.ok(over instanceof RealmError);
  assert.equal(over.code, "POLICY_DENIED");
  assert.equal(started, 4);
  cancel.abort();
  for (const outcome of await Promise.all(hung)) {
    assert.ok(outcome instanceof RealmError);
  }
});
