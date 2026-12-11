// refusalReply tests (Phase 90): the daemon-side reply builder forwards a refusal detail only when it is a
// bounded printable-ASCII string, so the admission counts reach the operator without letting arbitrary text
// cross the control socket.

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { refusalReply } from "../../src/daemon/seams.js";

class DetailedRefusal extends RealmError {
  readonly detail: string;

  constructor(detail: string) {
    super("POLICY_DENIED");
    this.detail = detail;
    this.message = `${this.reason} ${detail}`;
  }
}

void test("refusalReply carries a valid detail beside the catalogue code", () => {
  const reply = refusalReply(1, new DetailedRefusal("(2 of 2 sandboxes active)"));
  assert.deepEqual(reply, { id: 1, error: { code: "POLICY_DENIED", detail: "(2 of 2 sandboxes active)" } });
});

void test("refusalReply omits an invalid detail and keeps the code (fail-safe)", () => {
  for (const detail of ["line\nbreak", "x".repeat(201), ""]) {
    const reply = refusalReply(2, new DetailedRefusal(detail));
    assert.deepEqual(reply, { id: 2, error: { code: "POLICY_DENIED" } });
    assert.equal(Object.hasOwn(reply.error, "detail"), false);
  }
  const nonString = makeRealmError("POLICY_DENIED");
  Object.defineProperty(nonString, "detail", { value: 7, enumerable: true });
  assert.deepEqual(refusalReply(3, nonString), { id: 3, error: { code: "POLICY_DENIED" } });
  const plain = new Error("boom");
  Object.defineProperty(plain, "detail", { value: "(2 of 2 sandboxes active)", enumerable: true });
  assert.deepEqual(refusalReply(4, plain), { id: 4, error: { code: "SCHEMA_INVALID" } });
});

void test("refusalReply carries causeCode and detail together", () => {
  const refused = makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN");
  Object.defineProperty(refused, "detail", { value: "(1 of 1 sandboxes active)", enumerable: true });
  assert.deepEqual(refusalReply(5, refused), {
    id: 5,
    error: { code: "OPENSHELL_START_FAILED", causeCode: "PODMAN_MACHINE_DOWN", detail: "(1 of 1 sandboxes active)" },
  });
});
