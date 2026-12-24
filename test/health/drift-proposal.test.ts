import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePoolDrift, poolFindingKey, poolProposalOf, sessionProposalOf } from "../../src/health/drift-proposal.js";
import type { WarmSlot } from "../../src/session/warm-pool.js";
import { driftReport, IMAGE_DIGEST } from "../support/health-fixtures.js";

const IMAGE = `registry.example/realm@${IMAGE_DIGEST}`;
const NOW = 2_000_000;
const MAX_AGE = 300_000;

function slot(slotId: string, overrides: Partial<WarmSlot> = {}): WarmSlot {
  return { slotId, createdAtMs: NOW - 1_000, readyAtMs: NOW - 1_000, image: IMAGE, ...overrides };
}

void test("FF-H-10: a slot for the configured image inside its window is not drifted", () => {
  const findings = evaluatePoolDrift({ valid: [slot("wa00000000aa")], malformedIds: [] }, IMAGE, NOW, MAX_AGE);
  assert.equal(findings.length, 0);
  assert.equal(poolProposalOf(findings), undefined);
});

void test("FF-H-10: a slot probed for another image, a slot past its window and an unreadable slot are each a finding, in slot id order", () => {
  const findings = evaluatePoolDrift(
    {
      valid: [
        slot("wc00000000cc", { image: "registry.example/realm@sha256:other" }),
        slot("wb00000000bb", { readyAtMs: NOW - MAX_AGE - 1 }),
        slot("wd00000000dd", { readyAtMs: NOW - MAX_AGE }),
      ],
      malformedIds: ["wa00000000aa"],
    },
    IMAGE,
    NOW,
    MAX_AGE,
  );
  assert.deepEqual(
    findings.map((finding) => [finding.slotId, finding.reason]),
    [
      ["wa00000000aa", "malformed"],
      ["wb00000000bb", "expired"],
      ["wc00000000cc", "image-changed"],
    ],
    "a slot exactly at the window's end is still usable",
  );
  assert.equal(poolFindingKey(findings[0] ?? { slotId: "x", reason: "malformed" }), "wa00000000aa:malformed");
});

void test("FF-H-10: the pool proposal names the slots and the reasons, and is the same for the same findings", () => {
  const findings = evaluatePoolDrift({ valid: [slot("wb00000000bb", { image: "other" }), slot("wa00000000aa", { image: "other" })], malformedIds: [] }, IMAGE, NOW, MAX_AGE);
  const proposal = poolProposalOf(findings);
  assert.ok(proposal !== undefined);
  assert.equal(proposal.target, "pool");
  assert.deepEqual(proposal.subjects, ["wa00000000aa", "wb00000000bb"]);
  assert.deepEqual(proposal.grounds, ["image-changed"]);
  assert.match(proposal.digest, /^[0-9a-f]{64}$/);
  assert.equal(poolProposalOf(findings)?.digest, proposal.digest);
});

void test("FF-H-10: a session proposal is made for an observed drift and never for a dimension that could not be observed", () => {
  const drifted = driftReport({ imageDigest: "sha256:other", hardeningFailures: ["privileged"] });
  const proposal = sessionProposalOf(drifted, ["image", "hardening"]);
  assert.ok(proposal !== undefined);
  assert.equal(proposal.target, "session");
  assert.deepEqual(proposal.subjects, [drifted.sessionId]);
  assert.deepEqual(proposal.grounds, ["image", "hardening"]);
  assert.match(proposal.action, /realm down, then realm up/);
  const blip = driftReport({ imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined });
  assert.equal(blip.drifted, true);
  assert.equal(sessionProposalOf(blip, ["image", "toolchains", "hardening"]), undefined, "unavailable proves nothing to act on");
  assert.equal(sessionProposalOf(drifted, []), undefined, "a drift that is not new is not proposed again");
});
