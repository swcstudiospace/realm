// The pure break-glass rules (Realm 20, E20): grant parsing, the ceiling, the lifetime cap, the derived status and the widening.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import {
  breakGlassConfigOf,
  breakGlassRecordDigest,
  ceilingAllows,
  grantedTtlSeconds,
  isBreakGlassRequestId,
  liveGrants,
  parseBreakGlassGrant,
  parseReason,
  parseTtlSeconds,
  statusAt,
  widenEgress,
  widenPolicy,
  type BreakGlassRecord,
} from "../../src/core/break-glass.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };
const T0 = Date.parse("2026-12-19T10:00:00.000Z");

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok);
  return result.value;
}

function recordOf(overrides: Partial<BreakGlassRecord> & Pick<BreakGlassRecord, "kind" | "grant">): BreakGlassRecord {
  return {
    id: "bg-0123456789ab",
    sessionId: "p0123456789ab",
    reason: "fetch the lockfile",
    requestedTtlSeconds: 600,
    requestedAt: new Date(T0).toISOString(),
    requestedBy: 1000,
    status: "pending",
    ...overrides,
  };
}

function activeOf(kind: "egress" | "path", grant: string, expiresAtMs: number): BreakGlassRecord {
  return recordOf({
    kind,
    grant,
    status: "active",
    approvedAt: new Date(T0).toISOString(),
    approvedBy: 1000,
    ttlSeconds: 600,
    expiresAt: new Date(expiresAtMs).toISOString(),
  });
}

function refuses(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof Error && "code" in error && error.code === code);
}

void test("E20: a grant is a canonical lowercase host:port or an absolute normalised path, and anything else is SCHEMA_INVALID", () => {
  assert.deepEqual(parseBreakGlassGrant("Registry.NPMJS.org:443"), { kind: "egress", grant: "registry.npmjs.org:443", rule: NPM });
  assert.deepEqual(parseBreakGlassGrant("/srv/shared/data"), { kind: "path", grant: "/srv/shared/data" });
  for (const bad of [
    "",
    "registry.npmjs.org",
    "registry.npmjs.org:0",
    "registry.npmjs.org:65536",
    "registry.npmjs.org:44x",
    "*.npmjs.org:443",
    "localhost:80",
    "10.0.0.5:22",
    ":443",
    "/",
    "/srv/shared/",
    "/srv/../etc",
    "/srv//shared",
    "relative/path",
    "/srv/a\nb",
    `/${"a".repeat(4100)}`,
    7,
    null,
  ]) {
    refuses(() => parseBreakGlassGrant(bad), "SCHEMA_INVALID");
  }
});

void test("E20: a policy without the breakGlass key is off with an empty ceiling, and a disabled key allows nothing", () => {
  const absent = breakGlassConfigOf(policyOf({}));
  assert.deepEqual(absent, { enabled: false, maxTtlSeconds: 3600, ceiling: [] });
  const disabled = breakGlassConfigOf(policyOf({ breakGlass: { ceiling: ["registry.npmjs.org:443"] } }));
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.ceiling, []);
  assert.equal(ceilingAllows(disabled, parseBreakGlassGrant("registry.npmjs.org:443")), false);
});

void test("E20: the ceiling admits an exact host:port or a path equal to or inside a ceiling path, and nothing else", () => {
  const config = breakGlassConfigOf(
    policyOf({ breakGlass: { enabled: true, maxTtlSeconds: 900, ceiling: ["registry.npmjs.org:443", "/srv/shared"] } }),
  );
  assert.equal(config.maxTtlSeconds, 900);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("registry.npmjs.org:443")), true);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("registry.npmjs.org:80")), false);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("github.com:443")), false);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("/srv/shared")), true);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("/srv/shared/data")), true);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("/srv/shared-other")), false);
  assert.equal(ceilingAllows(config, parseBreakGlassGrant("/srv")), false);
  // A host:port in the ceiling never admits a path and a path never admits a host.
  assert.equal(ceilingAllows(breakGlassConfigOf(policyOf({ breakGlass: { enabled: true, ceiling: ["/srv/shared"] } })), parseBreakGlassGrant("github.com:443")), false);
});

void test("E20: a malformed ceiling entry refuses the policy even when the feature is off", () => {
  refuses(() => breakGlassConfigOf(policyOf({ breakGlass: { ceiling: ["*.example.org:443"] } })), "SCHEMA_INVALID");
  refuses(() => breakGlassConfigOf(policyOf({ breakGlass: { enabled: true, ceiling: ["srv/relative"] } })), "SCHEMA_INVALID");
});

void test("E20: a lifetime is a whole number of seconds and a grant never outlives maxTtlSeconds", () => {
  assert.equal(parseTtlSeconds(1), 1);
  assert.equal(parseTtlSeconds(2_592_000), 2_592_000);
  for (const bad of [0, -5, 1.5, 2_592_001, "60", Number.NaN, null]) {
    refuses(() => parseTtlSeconds(bad), "SCHEMA_INVALID");
  }
  const config = breakGlassConfigOf(policyOf({ breakGlass: { enabled: true, maxTtlSeconds: 600 } }));
  assert.equal(grantedTtlSeconds(config, 300, undefined), 300);
  assert.equal(grantedTtlSeconds(config, 7200, undefined), 600);
  assert.equal(grantedTtlSeconds(config, 60, 9999), 600);
  assert.equal(grantedTtlSeconds(config, 900, 120), 120);
});

void test("E20: a reason is one line of printable ASCII and a request id has one shape", () => {
  assert.equal(parseReason("fetch the lockfile"), "fetch the lockfile");
  for (const bad of ["", "a\nb", "é", "x".repeat(201), 5]) {
    refuses(() => parseReason(bad), "SCHEMA_INVALID");
  }
  assert.equal(isBreakGlassRequestId("bg-0123456789ab"), true);
  for (const bad of ["bg-0123456789a", "BG-0123456789ab", "bg-0123456789ag", "../etc", 7, undefined]) {
    assert.equal(isBreakGlassRequestId(bad), false);
  }
});

void test("E20: the status is derived from the clock at every call, so a grant past its expiry is never live", () => {
  const active = activeOf("egress", "registry.npmjs.org:443", T0 + 600_000);
  assert.equal(statusAt(active, T0), "active");
  assert.equal(statusAt(active, T0 + 599_999), "active");
  assert.equal(statusAt(active, T0 + 600_000), "expired", "the expiry instant itself is already expired");
  assert.equal(statusAt(active, T0 + 10 * 600_000), "expired");
  assert.deepEqual(liveGrants([active], T0 + 600_000), []);
  assert.deepEqual(liveGrants([active], T0), [active]);
  const pending = recordOf({ kind: "egress", grant: "registry.npmjs.org:443" });
  assert.equal(statusAt(pending, T0 + 899_999), "pending");
  assert.equal(statusAt(pending, T0 + 900_000), "lapsed");
  assert.equal(statusAt({ ...pending, status: "revoked" }, T0), "revoked");
  assert.deepEqual(liveGrants([pending], T0), [], "a pending request widens nothing");
});

void test("E20: widening adds exactly the live grants, keeps the base order, and with none live returns the base unchanged", () => {
  const live = [activeOf("egress", "registry.npmjs.org:443", T0 + 1000), activeOf("path", "/srv/shared/data", T0 + 1000)];
  const base = [GITHUB];
  assert.deepEqual(widenEgress(base, live), [GITHUB, NPM]);
  assert.deepEqual(widenEgress(base, []), base);
  assert.deepEqual(widenEgress([NPM, GITHUB], live), [NPM, GITHUB], "a grant already in the rules adds nothing");
  const policy = policyOf({ workspaceRoots: ["/srv/a"], egressAllow: [GITHUB] });
  const widened = widenPolicy(policy, live);
  assert.deepEqual(widened.egressAllow, [GITHUB, NPM]);
  assert.deepEqual(widened.workspaceRoots, ["/srv/a", "/srv/shared/data"]);
  assert.deepEqual(policy.egressAllow, [GITHUB], "the policy value it was given is not modified");
  assert.deepEqual(policy.workspaceRoots, ["/srv/a"]);
  assert.equal(widenPolicy(policy, []), policy);
  // Expiry reverts exactly: with the grants no longer live, widening the base policy gives back the base rules and roots.
  const afterExpiry = widenPolicy(policy, liveGrants(live, T0 + 1000));
  assert.deepEqual(afterExpiry.egressAllow, [GITHUB]);
  assert.deepEqual(afterExpiry.workspaceRoots, ["/srv/a"]);
});

void test("E20: the record digest is canonical: key order does not matter and any member changes it", () => {
  const record = activeOf("egress", "registry.npmjs.org:443", T0 + 1000);
  const reordered = Object.fromEntries(Object.entries(record).reverse()) as unknown as BreakGlassRecord;
  assert.equal(breakGlassRecordDigest(record), breakGlassRecordDigest(reordered));
  assert.match(breakGlassRecordDigest(record), /^[0-9a-f]{64}$/);
  assert.notEqual(breakGlassRecordDigest(record), breakGlassRecordDigest({ ...record, reason: "something else" }));
});
