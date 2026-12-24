import { test } from "node:test";
import assert from "node:assert/strict";
import { driftSummaryOf, evaluateDrift, isDriftReport, isDriftReportStale } from "../../src/health/drift.js";
import { AT, BASELINE, driftReport, IMAGE_DIGEST, INTERVAL_MS, MATCHING, POLICY_DIGEST, SESSION, TOOLCHAINS_LABEL } from "../support/health-fixtures.js";

function drifted(report: { readonly dimensions: readonly { readonly id: string; readonly status: string }[] }): string[] {
  return report.dimensions.filter((entry) => entry.status === "drifted").map((entry) => entry.id);
}

void test("a matching environment is clean in all four dimensions, in the stable order", () => {
  const report = driftReport();
  assert.equal(report.drifted, false);
  assert.deepEqual(report.dimensions.map((entry) => entry.id), ["image", "toolchains", "policy", "hardening"]);
  assert.ok(report.dimensions.every((entry) => entry.status === "ok"));
  assert.equal(report.schema, 1);
  assert.equal(report.sessionId, SESSION);
  assert.equal(report.at, AT);
  assert.equal(report.intervalMs, INTERVAL_MS);
});

void test("the toolchain label is compared as a set of name=version pairs, whatever its order", () => {
  assert.equal(driftReport({ toolchainsLabel: "python=3.11.2,rust=1.98.1,typescript=5.9.3" }).drifted, false);
  const [, toolchains] = driftReport().dimensions;
  assert.equal(toolchains?.expected, "python=3.11.2,rust=1.98.1,typescript=5.9.3");
  assert.equal(toolchains.actual, "python=3.11.2,rust=1.98.1,typescript=5.9.3");
});

void test("a different image digest drifts the image dimension only, with expected and actual", () => {
  const other = `sha256:${"c".repeat(64)}`;
  const report = driftReport({ imageDigest: other });
  assert.equal(report.drifted, true);
  assert.deepEqual(drifted(report), ["image"]);
  const [image] = report.dimensions;
  assert.equal(image?.expected, IMAGE_DIGEST);
  assert.equal(image.actual, other);
});

void test("a changed, missing or extra toolchain version drifts the toolchains dimension only", () => {
  for (const label of [
    TOOLCHAINS_LABEL.replace("python=3.11.2", "python=3.12.0"),
    "rust=1.98.1,typescript=5.9.3",
    `${TOOLCHAINS_LABEL},php=8.2.36`,
  ]) {
    const report = driftReport({ toolchainsLabel: label });
    assert.deepEqual(drifted(report), ["toolchains"], label);
  }
  const report = driftReport({ toolchainsLabel: TOOLCHAINS_LABEL.replace("python=3.11.2", "python=3.12.0") });
  assert.equal(report.dimensions[1]?.expected, "python=3.11.2,rust=1.98.1,typescript=5.9.3");
  assert.equal(report.dimensions[1].actual, "python=3.12.0,rust=1.98.1,typescript=5.9.3");
});

void test("an unparsable toolchain label is drift, never a pass", () => {
  for (const label of ["", "typescript", "typescript=", "=1.0", "a=1,a=2"]) {
    const report = driftReport({ toolchainsLabel: label });
    assert.deepEqual(drifted(report), ["toolchains"], JSON.stringify(label));
    assert.equal(report.dimensions[1]?.actual, "unparsable");
  }
});

void test("a policy digest that is not the recorded one drifts the policy dimension only", () => {
  const report = driftReport({ policyDigest: "d".repeat(64) });
  assert.deepEqual(drifted(report), ["policy"]);
  assert.equal(report.dimensions[2]?.expected, POLICY_DIGEST);
  assert.equal(report.dimensions[2].actual, "d".repeat(64));
});

void test("hardening failures drift the hardening dimension and name each failed property", () => {
  const report = driftReport({ hardeningFailures: ["privileged", "live-seccomp"] });
  assert.deepEqual(drifted(report), ["hardening"]);
  assert.equal(report.dimensions[3]?.expected, "conforming");
  assert.equal(report.dimensions[3].actual, "failed: privileged,live-seccomp");
});

void test("what cannot be observed is drifted as unavailable, never assumed fine", () => {
  const gone: Parameters<typeof evaluateDrift>[4] = { imageDigest: undefined, toolchainsLabel: undefined, policyDigest: undefined, hardeningFailures: undefined };
  const report = evaluateDrift(SESSION, AT, INTERVAL_MS, BASELINE, gone);
  assert.deepEqual(drifted(report), ["image", "toolchains", "policy", "hardening"]);
  assert.ok(report.dimensions.every((entry) => entry.actual === "unavailable"));
});

void test("a baseline without declared toolchains is drifted whatever the container reports", () => {
  const report = evaluateDrift(SESSION, AT, INTERVAL_MS, { ...BASELINE, toolchains: undefined }, MATCHING);
  assert.deepEqual(drifted(report), ["toolchains"]);
  assert.equal(report.dimensions[1]?.expected, "unavailable");
});

void test("several dimensions drift together and keep the stable order", () => {
  const report = driftReport({ hardeningFailures: ["rootless"], imageDigest: `sha256:${"e".repeat(64)}`, policyDigest: undefined });
  assert.deepEqual(drifted(report), ["image", "policy", "hardening"]);
  assert.deepEqual(driftSummaryOf(report), { drifted: true, dimensions: ["image", "policy", "hardening"], at: AT, digest: report.digest });
});

void test("the report is deterministic: the same inputs give the same bytes and digest, a changed input changes the digest", () => {
  const first = driftReport({ hardeningFailures: ["privileged"] });
  const second = driftReport({ hardeningFailures: ["privileged"] });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.digest, second.digest);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(first.digest, driftReport().digest);
  assert.notEqual(driftReport().digest, driftReport({}, SESSION, "2026-12-19T10:05:00.000Z").digest);
});

void test("expected and actual values are redacted and bounded", () => {
  const secret = `ghp_${"A".repeat(36)}`;
  const report = driftReport({ hardeningFailures: [secret, "x".repeat(2000)] });
  const actual = report.dimensions[3]?.actual ?? "";
  assert.ok(!actual.includes(secret), "a token shape never reaches a report");
  assert.ok(actual.length <= 512);
});

void test("isDriftReport accepts what evaluateDrift produced and refuses every tampering", () => {
  const report = driftReport({ imageDigest: "sha256:other" });
  assert.ok(isDriftReport(JSON.parse(JSON.stringify(report))));
  const tampered = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
  const cases: Record<string, unknown>[] = [
    { ...tampered, drifted: false },
    { ...tampered, sessionId: "pother" },
    { ...tampered, extra: 1 },
    { ...tampered, dimensions: (tampered["dimensions"] as unknown[]).slice().reverse() },
    { ...tampered, dimensions: (tampered["dimensions"] as unknown[]).slice(0, 3) },
    { ...tampered, at: "not a time" },
    { ...tampered, digest: "0".repeat(64) },
    { ...tampered, schema: 2 },
  ];
  for (const candidate of cases) {
    assert.equal(isDriftReport(candidate), false, JSON.stringify(candidate).slice(0, 80));
  }
  assert.equal(isDriftReport(null), false);
  assert.equal(isDriftReport([]), false);
});

void test("a report is stale after three of its own intervals and not before", () => {
  const report = driftReport();
  const at = Date.parse(AT);
  assert.equal(isDriftReportStale(report, at + 3 * INTERVAL_MS), false);
  assert.equal(isDriftReportStale(report, at + 3 * INTERVAL_MS + 1), true);
});

void test("FF-H-10: a container that could not be read this time is unavailable in the three container dimensions, not drifted", () => {
  const report = driftReport({ imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined, unobserved: true });
  assert.deepEqual(report.dimensions.map((entry) => entry.status), ["unavailable", "unavailable", "ok", "unavailable"]);
  assert.equal(report.drifted, false, "a failed read is no finding about the environment");
  assert.ok(isDriftReport(report), "an unavailable report is a report");
  assert.deepEqual(driftSummaryOf(report), { drifted: false, dimensions: [], unavailable: ["image", "toolchains", "hardening"], at: AT, digest: report.digest });
  // A container that is gone is still drift (the engine answered, and the sandbox is not there).
  assert.deepEqual(drifted(driftReport({ imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined })), ["image", "toolchains", "hardening"]);
});

void test("FF-H-10: the toolchains dimension compares what the sandbox reported, so a mislabelled image is drift and a probe that failed is unavailable", () => {
  const versions = { python: "3.11.2", rust: "1.98.1", typescript: "5.9.3" };
  const clean = driftReport({ toolchainsProbed: { status: "probed", versions } });
  assert.equal(clean.dimensions[1]?.status, "ok");
  // The label says the baseline's versions; the sandbox runs another python: the label is not consulted.
  const mislabelled = driftReport({ toolchainsProbed: { status: "probed", versions: { ...versions, python: "3.9.2" } } });
  assert.deepEqual(drifted(mislabelled), ["toolchains"]);
  assert.equal(mislabelled.dimensions[1]?.actual, "python=3.9.2,rust=1.98.1,typescript=5.9.3");
  // A label that disagrees with the baseline does not drift an image whose toolchains report the baseline's versions.
  assert.equal(driftReport({ toolchainsLabel: "python=0", toolchainsProbed: { status: "probed", versions } }).dimensions[1]?.status, "ok");
  const failed = driftReport({ toolchainsProbed: { status: "unavailable" } });
  assert.equal(failed.dimensions[1]?.status, "unavailable");
  assert.equal(failed.drifted, false);
  // A declared toolchain that does not run reports "missing" and drifts.
  assert.deepEqual(drifted(driftReport({ toolchainsProbed: { status: "probed", versions: { ...versions, rust: "missing" } } })), ["toolchains"]);
});
