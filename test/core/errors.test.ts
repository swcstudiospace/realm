import { test } from "node:test";
import assert from "node:assert/strict";
import {
  stackFramesOf,
  ERROR_CATALOGUE,
  ERROR_CODES,
  makeRealmError,
  RealmError,
  type ErrorCode,
} from "../../src/core/errors.js";

// The D-10 catalogue, pinned as literals so the test does not read the table under test.
const EXPECTED_CODES: readonly ErrorCode[] = [
  "REALM_UNBOUND",
  "REALM_NOT_ACTIVE",
  "REALM_STOPPING",
  "REALM_INVALID_TRANSITION",
  "STARTUP_BUDGET_EXCEEDED",
  "DAEMON_START_TIMEOUT",
  "TOOL_TIMEOUT",
  "PODMAN_MISSING",
  "PODMAN_MACHINE_DOWN",
  "PODMAN_UNSUPPORTED_VERSION",
  "OPENSHELL_START_FAILED",
  "OPENSHELL_LABEL_AMBIGUOUS",
  "AGENTOS_CRASH_LOOP",
  "AGENTOS_NOT_CONFIGURED",
  "AGENTOS_STOP_FAILED",
  "POLICY_DENIED",
  "PATH_ESCAPE",
  "CREDENTIAL_PATH_DENIED",
  "LOCK_CONFLICT",
  "SANDBOX_NAME_IN_USE",
  "WRITE_NOT_ATOMIC",
  "EGRESS_DENIED",
  "SHELL_NOT_ALLOWED",
  "SCHEMA_INVALID",
  "AUDIT_WRITE_FAILED",
  "MCP_INPUT_FAILED",
  "CLEANUP_FAILED",
  "AUDIT_OUTCOME_UNKNOWN",
  "OPENSHELL_GATEWAY_LOST",
  "ROLLBACK_REFUSED",
  "ROLLBACK_STORE_FAILED",
  "DAEMON_CONFINED",
  "REALM_SANDBOX_OFF",
  "BUDGET_EXCEEDED",
  "LEASE_HELD",
  "LEASE_STALE_TOKEN",
  "SESSION_FENCED",
  "LEASE_STORE_FAILED",
  "RESET_INVENTORY_DIRTY",
  "RESET_REFUSED",
  "RESET_ROLLED_BACK",
  "RESET_ROLLBACK_FAILED",
  "CREW_REFUSED",
  "CREW_HANDOFF_ROLLED_BACK",
  "CREW_ROLLBACK_FAILED",
  "INTERNAL_ERROR",
  "PODMAN_REQUEST_FAILED",
  "CAPABILITY_SESSION_STALE",
];

// D-10: retryable true for these codes. AUDIT_WRITE_FAILED is retryable because the tool call did not run.
const RETRYABLE_TRUE: readonly ErrorCode[] = [
  "PODMAN_REQUEST_FAILED",
  "REALM_NOT_ACTIVE",
  "STARTUP_BUDGET_EXCEEDED",
  "DAEMON_START_TIMEOUT",
  "TOOL_TIMEOUT",
  "PODMAN_MACHINE_DOWN",
  "OPENSHELL_START_FAILED",
  "AGENTOS_CRASH_LOOP",
  "AGENTOS_STOP_FAILED",
  "LOCK_CONFLICT",
  "WRITE_NOT_ATOMIC",
  "AUDIT_WRITE_FAILED",
  "OPENSHELL_GATEWAY_LOST",
  "LEASE_HELD",
  "CAPABILITY_SESSION_STALE",
];

// D-10, amended by plan 01-06, the 2026-10-22 closure and phase 14 (AUDIT_OUTCOME_UNKNOWN: it only labels a
// historical line, so it must not invite a blind retry): retryable false for every other code.
const RETRYABLE_FALSE: readonly ErrorCode[] = [
  "REALM_UNBOUND",
  "REALM_STOPPING",
  "REALM_INVALID_TRANSITION",
  "PODMAN_MISSING",
  "PODMAN_UNSUPPORTED_VERSION",
  "OPENSHELL_LABEL_AMBIGUOUS",
  "AGENTOS_NOT_CONFIGURED",
  "POLICY_DENIED",
  "PATH_ESCAPE",
  "CREDENTIAL_PATH_DENIED",
  "EGRESS_DENIED",
  "SHELL_NOT_ALLOWED",
  "SCHEMA_INVALID",
  "MCP_INPUT_FAILED",
  "CLEANUP_FAILED",
  "AUDIT_OUTCOME_UNKNOWN",
  "SANDBOX_NAME_IN_USE",
  "ROLLBACK_REFUSED",
  "ROLLBACK_STORE_FAILED",
  "DAEMON_CONFINED",
  "REALM_SANDBOX_OFF",
  "BUDGET_EXCEEDED",
  "LEASE_STALE_TOKEN",
  "SESSION_FENCED",
  "LEASE_STORE_FAILED",
  "RESET_INVENTORY_DIRTY",
  "RESET_REFUSED",
  "RESET_ROLLED_BACK",
  "RESET_ROLLBACK_FAILED",
  "CREW_REFUSED",
  "CREW_HANDOFF_ROLLED_BACK",
  "CREW_ROLLBACK_FAILED",
  "INTERNAL_ERROR",
];

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

// The size of the catalogue. Adding a code is a one-line edit here plus one entry in EXPECTED_CODES.
const CATALOGUE_SIZE = 48;

void test("the catalogue holds exactly the expected codes: the 20 D-10 codes, PODMAN_UNSUPPORTED_VERSION, AUDIT_WRITE_FAILED, the three 2026-10-22 closure codes, MCP_INPUT_FAILED, CLEANUP_FAILED, DAEMON_START_TIMEOUT, SANDBOX_NAME_IN_USE, AUDIT_OUTCOME_UNKNOWN, OPENSHELL_GATEWAY_LOST, ROLLBACK_REFUSED, ROLLBACK_STORE_FAILED, DAEMON_CONFINED, REALM_SANDBOX_OFF, BUDGET_EXCEEDED, the four lease codes, the four Great-Reset codes, the three loop-crew codes, INTERNAL_ERROR, PODMAN_REQUEST_FAILED and CAPABILITY_SESSION_STALE", () => {
  assert.equal(EXPECTED_CODES.length, CATALOGUE_SIZE);
  assert.equal(ERROR_CODES.length, CATALOGUE_SIZE);
  assert.deepEqual(sorted(ERROR_CODES), sorted(EXPECTED_CODES));
});

void test("the catalogue carries no code of the removed bridge", () => {
  const names: readonly string[] = ERROR_CODES;
  const removed = ["unreachable", "version_mismatch"].map((suffix) => ["anda", suffix].join("_").toUpperCase());
  for (const code of removed) {
    assert.equal(names.includes(code), false, `${code} must not be in the catalogue`);
  }
});

void test("the catalogue record has exactly the expected codes and no others", () => {
  const keys = Object.keys(ERROR_CATALOGUE);
  assert.equal(keys.length, CATALOGUE_SIZE);
  assert.deepEqual(sorted(keys), sorted(EXPECTED_CODES));
  assert.equal(Object.isFrozen(ERROR_CATALOGUE), true);
});

void test("the retryable true and false lists partition the catalogue", () => {
  assert.equal(RETRYABLE_FALSE.length, CATALOGUE_SIZE - RETRYABLE_TRUE.length);
  assert.deepEqual(sorted([...RETRYABLE_TRUE, ...RETRYABLE_FALSE]), sorted(EXPECTED_CODES));
});

void test("the retryable values produced by the catalogue match the D-10 lists exactly", () => {
  const actualTrue = ERROR_CODES.filter((code) => makeRealmError(code).retryable);
  const actualFalse = ERROR_CODES.filter((code) => !makeRealmError(code).retryable);
  assert.deepEqual(sorted(actualTrue), sorted(RETRYABLE_TRUE));
  assert.deepEqual(sorted(actualFalse), sorted(RETRYABLE_FALSE));
});

for (const code of EXPECTED_CODES) {
  const retryable = RETRYABLE_TRUE.includes(code);
  void test(`${code} builds a RealmError with its code, a non-empty reason, and retryable=${String(retryable)}`, () => {
    const err = makeRealmError(code);
    assert.ok(err instanceof RealmError);
    assert.ok(err instanceof Error);
    assert.equal(err.name, "RealmError");
    assert.equal(err.code, code);
    assert.ok(err.reason.trim().length > 0, `${code} reason must be non-empty`);
    assert.equal(err.reason, ERROR_CATALOGUE[code].reason);
    assert.equal(err.message, err.reason);
    assert.equal(err.retryable, retryable);
  });
}

void test("ERROR_CODES is frozen at runtime", () => {
  assert.equal(Object.isFrozen(ERROR_CODES), true);
});

void test("every catalogue entry is frozen, not only the record that holds it", () => {
  for (const code of ERROR_CODES) {
    assert.equal(Object.isFrozen(ERROR_CATALOGUE[code]), true, `${code} entry must be frozen`);
  }
});

void test("editing a catalogue entry in place throws a TypeError", () => {
  const entry: { retryable: boolean } = ERROR_CATALOGUE.REALM_UNBOUND;
  assert.throws(() => {
    entry.retryable = true;
  }, TypeError);
  assert.equal(makeRealmError("REALM_UNBOUND").retryable, false);
});

void test("replacing or adding a catalogue key throws a TypeError", () => {
  const record = ERROR_CATALOGUE as Record<string, unknown>;
  assert.throws(() => {
    record.REALM_UNBOUND = { reason: "changed", retryable: true };
  }, TypeError);
  assert.throws(() => {
    record.NOT_A_CODE = { reason: "added", retryable: false };
  }, TypeError);
  assert.equal(Object.keys(ERROR_CATALOGUE).length, CATALOGUE_SIZE);
});

void test("D34-1: the POLICY_DENIED reason names capability tokens and realm doctor, is carried as the message, and is not retryable", () => {
  const err = makeRealmError("POLICY_DENIED");
  assert.ok(err.reason.includes("capability token"), err.reason);
  assert.ok(err.reason.includes("realm doctor"), err.reason);
  assert.equal(err.message, err.reason);
  assert.equal(err.retryable, false);
});

void test("AUDIT_WRITE_FAILED has the approved reason and is retryable, because the tool call did not run", () => {
  assert.equal(
    ERROR_CATALOGUE.AUDIT_WRITE_FAILED.reason,
    "audit log could not be written; the tool call did not run",
  );
  assert.equal(ERROR_CATALOGUE.AUDIT_WRITE_FAILED.retryable, true);
});

void test("AGENTOS_NOT_CONFIGURED, AGENTOS_STOP_FAILED, and OPENSHELL_LABEL_AMBIGUOUS have their approved reasons and retryable flags", () => {
  const notConfigured = makeRealmError("AGENTOS_NOT_CONFIGURED");
  assert.equal(
    notConfigured.reason,
    "AgentOS is not configured, so no sandbox session can start. Bind an AgentOS driver before starting a realm.",
  );
  assert.equal(notConfigured.retryable, false);
  const stopFailed = makeRealmError("AGENTOS_STOP_FAILED");
  assert.equal(
    stopFailed.reason,
    "AgentOS did not stop cleanly: its sandbox delete may still be pending, so no success was reported. Its sandbox container is stopped regardless, and the stop can be retried.",
  );
  assert.equal(stopFailed.retryable, true);
  const labelAmbiguous = makeRealmError("OPENSHELL_LABEL_AMBIGUOUS");
  assert.equal(
    labelAmbiguous.reason,
    "More than one container matches this session label, so the sandbox cannot be identified. No container was chosen.",
  );
  assert.equal(labelAmbiguous.retryable, false);
});

void test("OPENSHELL_GATEWAY_LOST has the approved reason, is retryable, and is a different code from AGENTOS_CRASH_LOOP", () => {
  const lost = makeRealmError("OPENSHELL_GATEWAY_LOST");
  assert.equal(
    lost.reason,
    "The OpenShell gateway, or the compute driver behind it, did not answer, so the sandbox cannot be reached; restore the gateway, then retry.",
  );
  assert.equal(lost.retryable, true);
  assert.notEqual(lost.reason, ERROR_CATALOGUE.AGENTOS_CRASH_LOOP.reason);
});

void test("makeRealmError with a cause code carries it as causeCode and keeps the primary reason and retryable flag", () => {
  const err = makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN");
  assert.ok(err instanceof RealmError);
  assert.equal(err.code, "OPENSHELL_START_FAILED");
  assert.equal(err.causeCode, "PODMAN_MACHINE_DOWN");
  assert.equal(err.reason, ERROR_CATALOGUE.OPENSHELL_START_FAILED.reason);
  assert.equal(err.message, err.reason);
  assert.equal(err.retryable, true);
});

void test("causeCode is absent when no cause is given, including an explicit undefined cause", () => {
  for (const err of [
    makeRealmError("REALM_UNBOUND"),
    makeRealmError("REALM_UNBOUND", undefined),
    new RealmError("REALM_UNBOUND"),
  ]) {
    assert.equal(Object.hasOwn(err, "causeCode"), false);
    assert.equal(err.causeCode, undefined);
  }
});

void test("causeCode round-trips for every primary and cause code pair, and no reason contains a cause code", () => {
  for (const code of ERROR_CODES) {
    for (const cause of ERROR_CODES) {
      const err = makeRealmError(code, cause);
      assert.equal(err.code, code);
      assert.equal(err.causeCode, cause);
      assert.equal(err.reason, ERROR_CATALOGUE[code].reason);
      assert.equal(err.retryable, ERROR_CATALOGUE[code].retryable);
      assert.equal(err.message, err.reason);
      assert.equal(err.reason.includes(cause), false, `${code} reason must not contain cause ${cause}`);
    }
  }
});

void test("stack frames keep names and positions and leave out every directory, spaces and parentheses included", () => {
  const error = new Error("secret /home/owner");
  error.stack = [
    "Error: secret /home/owner",
    "    at run (/home/a b/My (old) Projects/realm/src/x.ts:1:2)",
    "    at async /home/a b/src/y.ts:3:4",
    "    at file:///opt/realm/z.js:5:6",
  ].join("\n");
  assert.deepEqual(stackFramesOf(error), ["at run (x.ts:1:2)", "at async y.ts:3:4", "at z.js:5:6"]);
});
