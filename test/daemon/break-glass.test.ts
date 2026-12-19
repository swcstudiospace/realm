// The break-glass service (Realm 20, E20): a request widens nothing, only an owner approval does, a grant is capped, lies inside
// the ceiling and always expires (by timer and by the clock at every use), a revoke reverts at once, the base policy bytes never
// change, and every decision is an audit pair that carries the owner decision.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { validate, type EgressRule, type Policy } from "../../src/contract/validate.js";
import { breakGlassConfigOf, breakGlassRecordDigest, type BreakGlassRecord } from "../../src/core/break-glass.js";
import { RealmError } from "../../src/core/errors.js";
import { BreakGlass, type BreakGlassOptions } from "../../src/daemon/break-glass.js";
import { BreakGlassStore } from "../../src/session/break-glass-store.js";
import { breakGlassFileOf } from "../../src/session/paths.js";

const SESSION = "p0123456789ab";
const UID = 4242;
const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };
const BASE_RULES: readonly EgressRule[] = [GITHUB];
const T0 = Date.parse("2026-12-19T10:00:00.000Z");

interface Scheduled {
  readonly callback: () => void;
  readonly atMs: number;
  live: boolean;
}

interface Harness {
  readonly base: string;
  readonly stateDir: string;
  readonly shared: string;
  readonly policyFile: string;
  readonly audits: AuditEntryInput[];
  readonly warnings: string[];
  readonly timers: Scheduled[];
  readonly store: BreakGlassStore;
  readonly service: BreakGlass;
  readonly policy: Policy;
  // Moves the clock and fires every live timer that has come due, in order.
  advance(ms: number): void;
  // Moves the clock without firing any timer: a timer that is late.
  jump(ms: number): void;
  make(overrides?: Partial<BreakGlassOptions>, policyInput?: unknown): BreakGlass;
}

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok);
  return result.value;
}

function harness(t: TestContext, policyInput?: unknown): Harness {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const shared = join(base, "shared");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(shared, "data"), { recursive: true });
  const policyFile = join(base, "policy.json");
  const policyDoc = policyInput ?? {
    egressAllow: BASE_RULES,
    breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: ["registry.npmjs.org:443", shared] },
  };
  writeFileSync(policyFile, JSON.stringify(policyDoc));
  const audits: AuditEntryInput[] = [];
  const warnings: string[] = [];
  const timers: Scheduled[] = [];
  const store = new BreakGlassStore(stateDir);
  let nowMs = T0;
  let nextId = 0;
  const parts: Omit<Harness, "service"> = {
    base,
    stateDir,
    shared,
    policyFile,
    audits,
    warnings,
    timers,
    store,
    policy: policyOf(policyDoc),
    advance(ms) {
      nowMs += ms;
      for (const entry of [...timers].sort((left, right) => left.atMs - right.atMs)) {
        if (entry.live && entry.atMs <= nowMs) {
          entry.live = false;
          entry.callback();
        }
      }
    },
    jump(ms) {
      nowMs += ms;
    },
    make(overrides = {}, input = policyDoc) {
      return new BreakGlass({
        stateDir,
        config: breakGlassConfigOf(policyOf(input)),
        protectedPaths: [stateDir, policyFile],
        uid: UID,
        clock: () => new Date(nowMs),
        audit: (line) => {
          audits.push(line);
        },
        logger: {
          warn: (event) => {
            warnings.push(event);
          },
        },
        store,
        timer: (callback, delayMs) => {
          const entry: Scheduled = { callback, atMs: nowMs + delayMs, live: true };
          timers.push(entry);
          return () => {
            entry.live = false;
          };
        },
        newId: () => {
          nextId += 1;
          return `bg-${String(nextId).padStart(12, "0")}`;
        },
        correlationId: () => `corr-${String(audits.length)}`,
        ...overrides,
      });
    },
  };
  return { ...parts, service: parts.make() };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
  throw new Error("expected a refusal");
}

function request(h: Harness, grant: string, ttlSeconds = 300): BreakGlassRecord {
  return h.service.request(SESSION, { grant, reason: "fetch the lockfile", ttlSeconds });
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

void test("E20: a request records a pending request and widens nothing", (t) => {
  const h = harness(t);
  const record = request(h, "Registry.NPMJS.org:443");
  assert.equal(record.status, "pending");
  assert.equal(record.grant, "registry.npmjs.org:443");
  assert.equal(record.requestedBy, UID);
  assert.deepEqual(h.service.liveFor(SESSION), []);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), BASE_RULES);
  assert.deepEqual(h.service.widenPolicy(SESSION, h.policy).egressAllow, BASE_RULES);
  assert.deepEqual(h.service.status(SESSION), { enabled: true, maxTtlSeconds: 600, ceiling: ["registry.npmjs.org:443", h.shared], active: 0, pending: 1 });
  assert.deepEqual(
    h.audits.map((line) => [line.tool, line.outcome, line.phase]),
    [
      ["break-glass.request.begin", "ok", "admission"],
      ["break-glass.request.end", "ok", "result"],
    ],
  );
  assert.equal(h.timers.length, 0, "a pending request arms no timer");
});

void test("E20: approve widens exactly the granted item and records the owner decision as an audit pair", (t) => {
  const h = harness(t);
  const pending = request(h, "registry.npmjs.org:443", 300);
  h.audits.length = 0;
  const active = h.service.approve(SESSION, pending.id);
  assert.equal(active.status, "active");
  assert.equal(active.approvedBy, UID);
  assert.equal(active.ttlSeconds, 300);
  assert.equal(active.approvedAt, new Date(T0).toISOString());
  assert.equal(active.expiresAt, new Date(T0 + 300_000).toISOString());
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), [GITHUB, NPM], "exactly the granted destination is added");
  assert.deepEqual(h.service.widenPolicy(SESSION, h.policy).workspaceRoots, h.policy.workspaceRoots, "no root is added by an egress grant");
  assert.equal(h.audits.length, 2);
  const [begin, end] = h.audits;
  assert.equal(begin?.tool, "break-glass.approve.begin");
  assert.equal(end?.tool, "break-glass.approve.end");
  assert.equal(begin?.outcome, "ok");
  assert.equal(end?.outcome, "ok");
  assert.equal(begin?.correlationId, end?.correlationId, "one correlation id joins the pair");
  assert.equal(end?.path, `${pending.id} egress:registry.npmjs.org:443 uid=${String(UID)} ttl=300`);
  assert.equal(end?.sha256, breakGlassRecordDigest(active), "the line carries the digest of the stored decision record");
  assert.deepEqual(h.store.load(SESSION).map((record) => record.status), ["active"]);
});

void test("E20: a path grant adds its root, and the approval lifetime is the owner's, capped at maxTtlSeconds", (t) => {
  const h = harness(t);
  const pending = request(h, join(h.shared, "data"), 7200);
  const active = h.service.approve(SESSION, pending.id, 9999);
  assert.equal(active.ttlSeconds, 600, "the owner's longer lifetime is capped at maxTtlSeconds");
  assert.equal(active.expiresAt, new Date(T0 + 600_000).toISOString());
  assert.deepEqual(h.service.widenPolicy(SESSION, h.policy).workspaceRoots, [join(h.shared, "data")]);
  assert.deepEqual(h.service.widenPolicy(SESSION, h.policy).egressAllow, BASE_RULES, "a path grant adds no egress rule");
  const shorter = h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 900).id, 60);
  assert.equal(shorter.ttlSeconds, 60, "the owner may grant less than was asked");
  assert.equal(request(h, "registry.npmjs.org:443", 7200).requestedTtlSeconds, 7200, "a longer lifetime may be asked for");
  const capped = h.service.approve(SESSION, h.service.list(SESSION).filter((record) => record.status === "pending")[0]?.id ?? "");
  assert.equal(capped.ttlSeconds, 600, "the requested lifetime is capped when the owner names none");
});

void test("E20: a grant outside the ceiling is refused at request and at approval, and the refusal is an audit pair", (t) => {
  const h = harness(t);
  assert.equal(codeOf(() => request(h, "github.com:22")), "POLICY_DENIED");
  assert.equal(codeOf(() => request(h, "registry.npmjs.org:80")), "POLICY_DENIED");
  mkdirSync(join(h.base, "elsewhere"));
  assert.equal(codeOf(() => request(h, join(h.base, "elsewhere"))), "POLICY_DENIED", "a directory outside every ceiling path");
  assert.deepEqual(h.store.load(SESSION), [], "a refused request stores nothing");
  const refused = h.audits.filter((line) => line.tool === "break-glass.request.end");
  assert.deepEqual(refused.map((line) => line.outcome), ["POLICY_DENIED", "POLICY_DENIED", "POLICY_DENIED"]);
  // Approval re-checks the ceiling: a request recorded under a wider ceiling is refused by a daemon with a narrower one.
  const pending = request(h, "registry.npmjs.org:443");
  const narrower = h.make({}, { egressAllow: BASE_RULES, breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: ["github.com:443"] } });
  assert.equal(codeOf(() => narrower.approve(SESSION, pending.id)), "POLICY_DENIED");
  assert.deepEqual(narrower.liveFor(SESSION), []);
  assert.equal(h.audits.at(-1)?.tool, "break-glass.approve.end");
  assert.equal(h.audits.at(-1)?.outcome, "POLICY_DENIED");
});

void test("E20: a disabled or absent feature refuses every request with POLICY_DENIED", (t) => {
  for (const input of [{ egressAllow: BASE_RULES }, { breakGlass: { ceiling: ["registry.npmjs.org:443"] } }, { breakGlass: { enabled: false, ceiling: ["registry.npmjs.org:443"] } }]) {
    const h = harness(t, input);
    assert.equal(codeOf(() => request(h, "registry.npmjs.org:443")), "POLICY_DENIED");
    assert.deepEqual(h.store.load(SESSION), []);
    assert.deepEqual(h.service.liveFor(SESSION), []);
  }
});

void test("E20: a malformed grant, reason or lifetime is SCHEMA_INVALID and writes no audit line", (t) => {
  const h = harness(t);
  for (const input of [
    { grant: "not a grant", reason: "r", ttlSeconds: 60 },
    { grant: "registry.npmjs.org:443", reason: "", ttlSeconds: 60 },
    { grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 0 },
    { grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: "60" },
  ]) {
    assert.equal(codeOf(() => h.service.request(SESSION, input)), "SCHEMA_INVALID");
  }
  assert.deepEqual(h.audits, []);
});

void test("E20: expiry reverts the effective rules exactly, by timer, and records the expiry as an audit pair", (t) => {
  const h = harness(t);
  const before = h.service.widenEgress(SESSION, BASE_RULES);
  h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 300).id);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), [GITHUB, NPM]);
  h.audits.length = 0;
  h.advance(299_999);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), [GITHUB, NPM], "still live one millisecond before the expiry");
  h.advance(1);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), before, "the rules are exactly the pre-grant rules");
  assert.deepEqual(h.service.liveFor(SESSION), []);
  assert.deepEqual(h.audits.map((line) => [line.tool, line.outcome]), [["break-glass.expire.begin", "ok"], ["break-glass.expire.end", "ok"]]);
  assert.equal(h.store.load(SESSION)[0]?.status, "expired");
  assert.equal(h.store.load(SESSION)[0]?.endedAt, new Date(T0 + 300_000).toISOString());
});

void test("E20: an expired grant is never applied even when its timer has not fired", (t) => {
  const h = harness(t);
  h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 300).id);
  h.jump(301_000);
  assert.equal(h.timers.filter((entry) => entry.live).length, 1, "the timer is late: it has not fired");
  assert.deepEqual(h.service.liveFor(SESSION), []);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), BASE_RULES);
  assert.deepEqual(h.service.widenPolicy(SESSION, h.policy).egressAllow, BASE_RULES);
  assert.equal(h.service.list(SESSION)[0]?.status, "expired", "a read records the expiry the late timer missed");
  assert.equal(h.store.load(SESSION)[0]?.status, "expired");
  h.advance(0);
  assert.equal(h.audits.filter((line) => line.tool === "break-glass.expire.end").length, 1, "the expiry is recorded once");
});

void test("E20: revoke reverts at once, and a finished or unknown request cannot be revoked or approved", (t) => {
  const h = harness(t);
  const active = h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 300).id);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), [GITHUB, NPM]);
  const revoked = h.service.revoke(SESSION, active.id);
  assert.equal(revoked.status, "revoked");
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), BASE_RULES);
  assert.equal(h.audits.at(-2)?.tool, "break-glass.revoke.begin");
  assert.equal(h.audits.at(-1)?.tool, "break-glass.revoke.end");
  h.advance(400_000);
  assert.equal(h.audits.filter((line) => line.tool.startsWith("break-glass.expire")).length, 0, "the cancelled timer never fires");
  assert.equal(codeOf(() => h.service.revoke(SESSION, active.id)), "POLICY_DENIED");
  assert.equal(codeOf(() => h.service.approve(SESSION, active.id)), "POLICY_DENIED");
  assert.equal(codeOf(() => h.service.approve(SESSION, "bg-ffffffffffff")), "SCHEMA_INVALID");
  assert.equal(codeOf(() => h.service.revoke(SESSION, "bg-ffffffffffff")), "SCHEMA_INVALID");
});

void test("E20: revoking a pending request denies it, and a request not approved within its window lapses", (t) => {
  const h = harness(t);
  const denied = request(h, "registry.npmjs.org:443");
  h.service.revoke(SESSION, denied.id);
  assert.equal(codeOf(() => h.service.approve(SESSION, denied.id)), "POLICY_DENIED");
  const stale = request(h, "registry.npmjs.org:443");
  h.jump(901_000);
  assert.equal(codeOf(() => h.service.approve(SESSION, stale.id)), "POLICY_DENIED");
  assert.deepEqual(h.service.liveFor(SESSION), []);
  assert.equal(h.service.list(SESSION).find((record) => record.id === stale.id)?.status, "lapsed");
});

void test("E20: the base policy file and the overlay are never edited, and the store is private", (t) => {
  const h = harness(t);
  const before = sha(h.policyFile);
  const active = h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 300).id);
  h.service.approve(SESSION, request(h, join(h.shared, "data"), 300).id);
  assert.equal(sha(h.policyFile), before);
  h.service.revoke(SESSION, active.id);
  h.advance(400_000);
  assert.equal(sha(h.policyFile), before, "request, approve, revoke and expiry leave the policy bytes unchanged");
  assert.equal(statSync(breakGlassFileOf(h.stateDir, SESSION)).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.stateDir, "break-glass")).mode & 0o777, 0o700);
});

void test("E20: a path grant that covers or lies inside a protected path, is a file, or is missing is refused", (t) => {
  const h = harness(t);
  // A ceiling that would allow the whole base directory still cannot cover the state directory or the policy file.
  const service = h.make({}, { egressAllow: BASE_RULES, breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: [h.base] } });
  const grant = (path: string): string => codeOf(() => service.request(SESSION, { grant: path, reason: "r", ttlSeconds: 60 }));
  mkdirSync(join(h.stateDir, "sub"));
  writeFileSync(join(h.shared, "file.txt"), "x");
  assert.equal(grant(h.base), "POLICY_DENIED", "it covers the state directory and the policy file");
  assert.equal(grant(h.stateDir), "POLICY_DENIED", "it is the state directory");
  assert.equal(grant(join(h.stateDir, "sub")), "POLICY_DENIED", "it lies inside the state directory");
  assert.equal(grant(join(h.shared, "file.txt")), "POLICY_DENIED", "a file is not a root");
  assert.equal(grant(join(h.shared, "missing")), "POLICY_DENIED", "a missing directory is not a root");
  assert.deepEqual(h.store.load(SESSION), []);
  assert.equal(service.request(SESSION, { grant: h.shared, reason: "r", ttlSeconds: 60 }).status, "pending", "a sibling directory is fine");
});

void test("E20: an approval re-resolves a path: a directory swapped for a link to another place is refused", (t) => {
  const h = harness(t);
  const place = join(h.shared, "place");
  mkdirSync(place);
  const pending = request(h, place);
  rmSync(place, { recursive: true });
  const elsewhere = join(h.base, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, place);
  assert.equal(codeOf(() => h.service.approve(SESSION, pending.id)), "POLICY_DENIED");
  assert.deepEqual(h.service.liveFor(SESSION), []);
});

void test("E20: a failed begin line stops the change, and a failed end line puts the previous state back", (t) => {
  const h = harness(t);
  let failAt = 1;
  let calls = 0;
  const failing = h.make({
    audit: (line) => {
      calls += 1;
      if (calls === failAt) {
        throw new RealmError("AUDIT_WRITE_FAILED");
      }
      h.audits.push(line);
    },
  });
  assert.equal(codeOf(() => failing.request(SESSION, { grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 60 })), "AUDIT_WRITE_FAILED");
  assert.deepEqual(h.store.load(SESSION), [], "no begin line, no request");
  failAt = 0;
  const pending = failing.request(SESSION, { grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 60 });
  calls = 0;
  failAt = 2;
  assert.equal(codeOf(() => failing.approve(SESSION, pending.id)), "AUDIT_WRITE_FAILED");
  assert.deepEqual(failing.liveFor(SESSION), [], "a grant whose end line failed is not live");
  assert.deepEqual(h.store.load(SESSION).map((record) => record.status), ["pending"], "the store holds the previous state");
  assert.equal(h.timers.filter((entry) => entry.live).length, 0);
});

void test("E20: a restarted daemon re-arms the timer of a stored grant and records an expiry it missed", (t) => {
  const h = harness(t);
  h.service.approve(SESSION, request(h, "registry.npmjs.org:443", 300).id);
  h.service.dispose();
  h.jump(400_000);
  h.audits.length = 0;
  const restarted = h.make();
  assert.deepEqual(restarted.liveFor(SESSION), [], "a grant that expired while the daemon was down is not applied");
  restarted.restore();
  h.advance(0);
  assert.deepEqual(h.audits.map((line) => line.tool), ["break-glass.expire.begin", "break-glass.expire.end"]);
  const live = harness(t);
  live.service.approve(SESSION, live.service.request(SESSION, { grant: "registry.npmjs.org:443", reason: "r", ttlSeconds: 300 }).id);
  live.service.dispose();
  const again = live.make();
  again.restore();
  assert.deepEqual(again.widenEgress(SESSION, BASE_RULES), [GITHUB, NPM], "a stored grant that has not expired is live again");
});

void test("E20: a session holds at most sixteen pending requests", (t) => {
  const h = harness(t);
  for (let index = 0; index < 16; index += 1) {
    request(h, "registry.npmjs.org:443");
  }
  assert.equal(codeOf(() => request(h, "registry.npmjs.org:443")), "POLICY_DENIED");
  assert.equal(h.store.load(SESSION).length, 16);
});

void test("E20: a store that cannot be read widens nothing, is logged, and refuses a change", (t) => {
  const h = harness(t);
  mkdirSync(join(h.stateDir, "break-glass"), { recursive: true, mode: 0o700 });
  writeFileSync(breakGlassFileOf(h.stateDir, SESSION), "not json");
  assert.deepEqual(h.service.liveFor(SESSION), []);
  assert.deepEqual(h.service.widenEgress(SESSION, BASE_RULES), BASE_RULES);
  assert.deepEqual(h.warnings, ["break-glass.store_unreadable", "break-glass.store_unreadable"]);
  assert.equal(codeOf(() => request(h, "registry.npmjs.org:443")), "SCHEMA_INVALID");
});

void test("E20: the sessions are independent", (t) => {
  const h = harness(t);
  h.service.approve(SESSION, request(h, "registry.npmjs.org:443").id);
  assert.deepEqual(h.service.widenEgress("pbbbbbbbbbbbb", BASE_RULES), BASE_RULES);
  assert.deepEqual(h.service.list("pbbbbbbbbbbbb"), []);
});
