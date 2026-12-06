import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyProbeFailure,
  IDENTITY_DENIED,
  type ClassifyProbeFailureInput,
  type RefreshDecision,
} from "../../src/lifecycle/refresh-classify.js";

// Full truth table: [input, expected, label].
const CASES: ReadonlyArray<
  readonly [ClassifyProbeFailureInput, RefreshDecision, string]
> = [
  // Core rules.
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: true, denialCode: null },
    "hydrate",
    "runner dead but sandbox listed -> hydrate",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: false, denialCode: null },
    "refresh",
    "runner dead and sandbox removed -> refresh",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: false, sandboxListed: true, denialCode: null },
    "transient",
    "gateway down -> transient",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: true, denialCode: IDENTITY_DENIED },
    "refresh",
    "identity denial -> refresh",
  ],
  // Boundary combos.
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: true, denialCode: IDENTITY_DENIED },
    "refresh",
    "denial dominates listed sandbox -> refresh",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: false, sandboxListed: false, denialCode: IDENTITY_DENIED },
    "transient",
    "gateway down dominates denial -> transient",
  ],
  [
    { probeOutcome: "healthy", gatewayAnswers: true, sandboxListed: true, denialCode: null },
    "transient",
    "healthy probe on listed sandbox needs no action -> transient",
  ],
  [
    { probeOutcome: "healthy", gatewayAnswers: true, sandboxListed: false, denialCode: null },
    "refresh",
    "sandbox removed even with a healthy probe -> refresh",
  ],
  // Unknown / unparseable / empty inputs never destroy: always transient.
  [{}, "transient", "empty input -> transient"],
  [
    { probeOutcome: null, gatewayAnswers: null, sandboxListed: null, denialCode: null },
    "transient",
    "all-null input -> transient",
  ],
  [
    { probeOutcome: "unknown", gatewayAnswers: true, sandboxListed: true, denialCode: null },
    "transient",
    "unparseable probe on listed sandbox -> transient",
  ],
  [
    { probeOutcome: "unknown", gatewayAnswers: true, sandboxListed: false, denialCode: null },
    "refresh",
    "unparseable probe on removed sandbox -> refresh",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: null, denialCode: null },
    "transient",
    "unknown listing -> transient",
  ],
  [
    { probeOutcome: null, gatewayAnswers: true, sandboxListed: true, denialCode: null },
    "transient",
    "null probe on listed sandbox -> transient",
  ],
  // Only the identity-denial literal forces refresh; other catalogue codes do not.
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: true, denialCode: "POLICY_DENIED" },
    "hydrate",
    "non-identity catalogue denial leaves the listing signal -> hydrate",
  ],
  [
    { probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: false, denialCode: "POLICY_DENIED" },
    "refresh",
    "removed sandbox refreshes regardless of denial code",
  ],
  // Gateway must explicitly answer: null and absent both back off.
  [
    { probeOutcome: "unhealthy", gatewayAnswers: null, sandboxListed: true, denialCode: null },
    "transient",
    "null gateway -> transient",
  ],
  [
    { probeOutcome: "unhealthy", sandboxListed: true, denialCode: null },
    "transient",
    "absent gateway -> transient",
  ],
];

for (const [input, expected, label] of CASES) {
  void test(`classifyProbeFailure: ${label}`, () => {
    assert.equal(classifyProbeFailure(input), expected);
  });
}

void test("classifyProbeFailure: shared identity-denial literal is exact", () => {
  assert.equal(IDENTITY_DENIED, "IDENTITY_DENIED");
});

void test("classifyProbeFailure: pure across repeats", () => {
  const input: ClassifyProbeFailureInput = {
    probeOutcome: "unhealthy",
    gatewayAnswers: true,
    sandboxListed: true,
    denialCode: null,
  };
  assert.equal(classifyProbeFailure(input), classifyProbeFailure(input));
  assert.deepEqual(input, {
    probeOutcome: "unhealthy",
    gatewayAnswers: true,
    sandboxListed: true,
    denialCode: null,
  });
});
