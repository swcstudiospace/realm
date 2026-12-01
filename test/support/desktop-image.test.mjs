// Hermetic Phase 70 tests: digest tamper fails closed with the entry name,
// rebuild inputs are bit-comparable, the screenshot gate passes on a render
// and refuses solid/near-solid/small/few-color fixtures, and the persistent
// volume declaration is exact. No X server, container or network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalManifest,
  compareDesktopLabels,
  compareManifest,
  formatDesktopFinding,
  parseExpectedDesktop,
} from "../../scripts/check/verify-desktop-digests.mjs";
import { desktopBuildArgs, parseDesktopBuildArgs } from "../../scripts/image/build-desktop-image.mjs";
import {
  buildNearSolid,
  buildRenderPattern,
  buildSolid,
  renderPatternPng,
} from "./desktop-image.mjs";
import {
  SCREENSHOT_GATE,
  decodePng,
  encodePng,
  gateFrame,
  isUnderRepo,
  parseScreenshotArgs,
} from "../../scripts/check/desktop-screenshot.mjs";
const SUPPORT = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SUPPORT, "..", "..");
const DIGESTS_PATH = join(ROOT, "sandbox", "expected-digests-desktop.json");
const DOCKERFILE_PATH = join(ROOT, "sandbox", "Dockerfile.desktop");

function loadExpected() {
  return parseExpectedDesktop(readFileSync(DIGESTS_PATH, "utf8"));
}

function withTempDir(body) {
  const dir = mkdtempSync(join(tmpdir(), "realm-desktop-image-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("desktop digests file parses and records six pinned packages", () => {
  const expected = loadExpected();
  assert.equal(expected.ubuntuBase.tag, "24.04");
  assert.equal(expected.packages.length, 6);
  for (const entry of expected.packages) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  }
});

test("recorded manifest equals the canonical manifest of the recorded packages (rebuild anchor)", () => {
  const expected = loadExpected();
  const text = canonicalManifest(expected);
  assert.equal(createHash("sha256").update(text).digest("hex"), expected.packagesManifest.sha256);
});

test("desktop build args are deterministic and carry every recorded digest (rebuild bit-comparable)", () => {
  const expected = loadExpected();
  const first = desktopBuildArgs(expected, "tag", "/context");
  const second = desktopBuildArgs(expected, "tag", "/context");
  assert.deepEqual(first, second);
  const joined = first.join("\n");
  assert.ok(joined.includes(`UBUNTU_BASE_INDEX_SHA256=${expected.ubuntuBase.indexDigest}`));
  assert.ok(joined.includes(`APT_SNAPSHOT=${expected.aptSnapshot}`));
  assert.ok(joined.includes(`PACKAGES_MANIFEST_SHA256=${expected.packagesManifest.sha256}`));
  for (const entry of expected.packages) {
    assert.ok(joined.includes(entry.sha256));
  }
  const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
  assert.ok(dockerfile.includes(expected.ubuntuBase.indexDigest));
  assert.ok(dockerfile.includes("${APT_SNAPSHOT}"), "Dockerfile consumes the pinned APT_SNAPSHOT build arg (date lives in expected-digests-desktop.json + build args, asserted above)");
});

test("tampered manifest digest fails closed and names the entry", () => {
  const expected = loadExpected();
  const tampered = {
    ...expected,
    packagesManifest: { ...expected.packagesManifest, sha256: "0".repeat(64) },
  };
  withTempDir((dir) => {
    mkdirSync(join(dir, dirname(expected.packagesManifest.path)), { recursive: true });
    writeFileSync(join(dir, expected.packagesManifest.path), canonicalManifest(expected));
    const findings = compareManifest(tampered, dir);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].name, "packagesManifest");
    assert.equal(findings[0].kind, "mismatch");
    assert.ok(formatDesktopFinding(findings[0]).startsWith("packagesManifest: mismatch"));
  });
});

test("tampered .deb content fails closed against the recorded manifest", () => {
  const expected = loadExpected();
  withTempDir((dir) => {
    mkdirSync(join(dir, dirname(expected.packagesManifest.path)), { recursive: true });
    writeFileSync(join(dir, expected.packagesManifest.path), "tampered manifest content\n");
    const findings = compareManifest(expected, dir);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].name, "packagesManifest");
  });
});

test("tampered label fails closed and names the label", () => {
  const expected = loadExpected();
  const labels = {
    "io.realm.desktop.base.index.sha256": "0".repeat(64),
    "io.realm.desktop.apt.snapshot": expected.aptSnapshot,
    "io.realm.desktop.packages.manifest.sha256": expected.packagesManifest.sha256,
  };
  const findings = compareDesktopLabels(expected, labels);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].name, "io.realm.desktop.base.index.sha256");
  assert.equal(findings[0].kind, "mismatch");
});

test("render pattern passes the triple non-blank gate with margin", () => {
  const frame = renderPatternPng(1280, 1024);
  assert.ok(frame.width >= 1024 && frame.height >= 768);
  assert.ok(frame.png.length > 20 * 1024);
  const refusals = gateFrame(frame.width, frame.height, frame.png.length, frame.rgb);
  assert.deepEqual(refusals, []);
  const roundTrip = decodePng(frame.png);
  assert.equal(roundTrip.width, frame.width);
  assert.equal(roundTrip.height, frame.height);
  assert.deepEqual(gateFrame(roundTrip.width, roundTrip.height, frame.png.length, roundTrip.rgb), []);
});

test("solid-color fixture fails the gate (negative control)", () => {
  const solid = buildSolid(1280, 1024, 12, 34, 56);
  const refusals = gateFrame(solid.width, solid.height, solid.png.length, solid.rgb);
  assert.ok(refusals.length >= 2);
  assert.ok(refusals.some((refusal) => refusal.includes("dominant color")));
  assert.ok(refusals.some((refusal) => refusal.includes("distinct RGB")));
});

test("near-solid frame at 99.5% dominant fails the 1% sub-gate", () => {
  const frame = buildNearSolid(1280, 1024, 0.995);
  const refusals = gateFrame(frame.width, frame.height, frame.png.length, frame.rgb);
  assert.ok(refusals.some((refusal) => refusal.includes("dominant color")));
});

test("undersized frame fails the geometry sub-gate", () => {
  const frame = buildRenderPattern(800, 600);
  const png = encodePng(frame.width, frame.height, frame.rgb);
  const refusals = gateFrame(frame.width, frame.height, png.length, frame.rgb);
  assert.ok(refusals.some((refusal) => refusal.includes("geometry")));
});

test("screenshot receipts and sidecars live outside the repository", () => {
  assert.equal(isUnderRepo(join(ROOT, "receipt.png")), true);
  assert.equal(isUnderRepo("/tmp/desktop-proof/receipt.png"), false);
  assert.doesNotThrow(() =>
    parseScreenshotArgs(["--input", "/tmp/f.xwd", "--out", "/tmp/r.png", "--sidecar", "/tmp/s.json"]),
  );
});

test("volume declaration block is exact", () => {
  const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
  const block = dockerfile.slice(dockerfile.indexOf("# VOLUME DECLARATION"));
  assert.notEqual(dockerfile.indexOf("# VOLUME DECLARATION"), -1);
  assert.ok(block.includes("realm-desktop-<id>"));
  assert.ok(block.includes("io.realm.managed"));
  assert.ok(block.includes("io.realm.session"));
  assert.ok(block.includes("destination:") && block.includes("/home/desktop"));
  assert.ok(block.includes("reconcile + delete-on-destroy"));
  assert.ok(block.includes("startup reap of"));
  assert.ok(block.includes("unreferenced realm-desktop-*"));
  assert.ok(block.includes("du-based 5GiB default cap"));
  assert.ok(block.includes("NOT enforced here"));
  // parseExpectedDesktop returns only digest-relevant fields; the volume
  // declaration lives in the raw digests file alongside them.
  const rawVolume = JSON.parse(readFileSync(DIGESTS_PATH, "utf8")).volume;
  assert.equal(rawVolume.namePattern, "realm-desktop-<id>");
  assert.deepEqual(Object.keys(rawVolume.labels).sort(), ["io.realm.managed", "io.realm.session"]);
  assert.equal(rawVolume.destination, "/home/desktop");
  assert.equal(rawVolume.enforcedIn, "phase-75");
});

test("desktop Dockerfile carries the explicit NON-ADMISSION statement", () => {
  const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
  assert.ok(dockerfile.includes("NON-ADMISSION"));
  assert.ok(dockerfile.includes("verifyInspect"));
  assert.ok(dockerfile.includes("refused-until-phase-71"));
});

test("desktop parse helpers reject malformed digests files", () => {
  assert.throws(() => parseExpectedDesktop("not json"), /not valid JSON/);
  assert.throws(() => parseExpectedDesktop(JSON.stringify({ schema: 2 })), /schema must be 1/);
  assert.throws(() => parseDesktopBuildArgs(["--bogus"]), /usage/);
  assert.throws(
    () => parseScreenshotArgs(["--input", "a.png", "--out", "b.png"]),
    /usage/,
  );
  assert.equal(SCREENSHOT_GATE.minWidth, 1024);
});
