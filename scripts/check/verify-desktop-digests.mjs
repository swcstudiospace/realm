// Verifies the Phase 70 desktop image against sandbox/expected-digests-desktop.json.
//
//   node scripts/check/verify-desktop-digests.mjs --dir <dir>     hash the manifest under <dir>
//   node scripts/check/verify-desktop-digests.mjs --image <ref>   copy the packages manifest out of a
//                                                                podman image and compare the labels
//
// The .deb sha256 gates run inside the Dockerfile build itself (fail-closed before install),
// so post-build verification compares the manifest the build generated and the labels that
// repeat the digests file. Exit 0: every digest and label matches. Exit 1: the manifest is
// missing or a digest or label differs. Exit 2: bad arguments, an unreadable or malformed
// digests file, or an image that is not in local podman storage (the image is never pulled).
// Output names each failing entry and the first 12 characters of digests, never file contents.
//
// This script never reads sandbox/expected-digests.json or the runtime verify script's entries.

import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_EXPECTED = join(ROOT, "sandbox", "expected-digests-desktop.json");
const PODMAN_TIMEOUT_MS = 120_000;

// Image labels that must repeat values of the desktop digests file (label name, field).
export const LABEL_CHECKS = [
  ["io.realm.desktop.base.index.sha256", "ubuntuBase.indexDigest"],
  ["io.realm.desktop.apt.snapshot", "aptSnapshot"],
  ["io.realm.desktop.packages.manifest.sha256", "packagesManifest"],
];

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SNAPSHOT_PATTERN = /^[0-9]{8}T[0-9]{6}Z$/;

function fail(message) {
  throw new Error(`expected-digests-desktop: ${message}`);
}

function short(value) {
  return value === null ? "none" : value.slice(0, 12);
}

export function formatDesktopFinding(finding) {
  return `${finding.name}: ${finding.kind} (expected ${short(finding.expected)}, actual ${short(finding.actual)})`;
}

function requireDigest(value, field) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    fail(`${field} must be a 64-character lowercase hex sha256`);
  }
  return value;
}

function requirePackage(value, index) {
  const field = `packages[${index}]`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${field} must be an object with name, version, filename, size and sha256`);
  }
  if (typeof value.name !== "string" || value.name.length === 0) {
    fail(`${field}.name must be a non-empty string`);
  }
  if (typeof value.version !== "string" || value.version.length === 0) {
    fail(`${field}.version must be a non-empty string`);
  }
  if (
    typeof value.filename !== "string" ||
    value.filename.length === 0 ||
    value.filename.split("/").includes("..") ||
    value.filename.includes("/")
  ) {
    fail(`${field}.filename must be a bare file name without directories`);
  }
  if (typeof value.size !== "number" || !Number.isInteger(value.size) || value.size <= 0) {
    fail(`${field}.size must be a positive integer`);
  }
  return {
    name: value.name,
    version: value.version,
    filename: value.filename,
    size: value.size,
    sha256: requireDigest(value.sha256, `${field}.sha256`),
  };
}

// Parses and validates the desktop digests file text. Throws an Error naming the first bad field.
export function parseExpectedDesktop(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail("file is not valid JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail("file must hold a JSON object");
  }
  if (data.schema !== 1) {
    fail("schema must be 1");
  }
  const base = data.ubuntuBase;
  if (typeof base !== "object" || base === null || Array.isArray(base)) {
    fail("ubuntuBase must be an object with tag, indexDigest and amd64Digest");
  }
  if (typeof base.tag !== "string" || base.tag.length === 0) {
    fail("ubuntuBase.tag must be a non-empty string");
  }
  const indexDigest = requireDigest(base.indexDigest, "ubuntuBase.indexDigest");
  const amd64Digest = requireDigest(base.amd64Digest, "ubuntuBase.amd64Digest");
  if (typeof data.aptSnapshot !== "string" || !SNAPSHOT_PATTERN.test(data.aptSnapshot)) {
    fail("aptSnapshot must be exactly YYYYMMDDTHHMMSSZ");
  }
  if (!Array.isArray(data.packages) || data.packages.length === 0) {
    fail("packages must be a non-empty array");
  }
  const seen = new Set();
  const packages = data.packages.map((entry, index) => {
    const parsed = requirePackage(entry, index);
    if (seen.has(parsed.name)) {
      fail(`packages[${index}].name duplicates ${parsed.name}`);
    }
    seen.add(parsed.name);
    return parsed;
  });
  const manifest = data.packagesManifest;
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    fail("packagesManifest must be an object with path and sha256");
  }
  if (
    typeof manifest.path !== "string" ||
    manifest.path.length === 0 ||
    manifest.path.split("/").includes("..")
  ) {
    fail("packagesManifest.path must be a non-empty path without \"..\" segments");
  }
  return {
    ubuntuBase: { tag: base.tag, indexDigest, amd64Digest },
    aptSnapshot: data.aptSnapshot,
    packages,
    packagesManifest: {
      path: manifest.path,
      sha256: requireDigest(manifest.sha256, "packagesManifest.sha256"),
    },
  };
}

// The canonical manifest text the Dockerfile generates from the verified .debs:
// LC_ALL=C filename sort, one `sha256sum` two-space line per file.
export function canonicalManifest(expected) {
  const rows = [...expected.packages].sort((a, b) => (a.filename < b.filename ? -1 : 1));
  return rows.map((entry) => `${entry.sha256}  ${entry.filename}\n`).join("");
}

// sha256 of a file as lowercase hex, or null when the file does not exist.
export function sha256OfFile(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (error !== null && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function constantTimeHexEqual(a, b) {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

// Hashes the packages manifest under dir. One finding when it is missing or differs.
export function compareManifest(expected, dir) {
  const actual = sha256OfFile(join(dir, expected.packagesManifest.path));
  if (actual === null) {
    return [
      {
        name: "packagesManifest",
        kind: "missing",
        expected: expected.packagesManifest.sha256,
        actual: null,
      },
    ];
  }
  if (!constantTimeHexEqual(actual, expected.packagesManifest.sha256)) {
    return [
      {
        name: "packagesManifest",
        kind: "mismatch",
        expected: expected.packagesManifest.sha256,
        actual,
      },
    ];
  }
  return [];
}

// Compares the image labels that must repeat values of the desktop digests
// file. Returns one finding per missing or mismatched label.
export function compareDesktopLabels(expected, labels) {
  const findings = [];
  for (const [name, field] of LABEL_CHECKS) {
    const want =
      field === "packagesManifest"
        ? expected.packagesManifest.sha256
        : field.split(".").reduce((value, part) => value?.[part], expected);
    const actual = labels?.[name] ?? null;
    if (actual === null || actual === undefined) {
      findings.push({ name, kind: "missing", expected: want, actual: null });
    } else if (actual !== want) {
      findings.push({ name, kind: "mismatch", expected: want, actual });
    }
  }
  return findings;
}

// Builds a runner that invokes the given podman command with an argument vector, never a shell.
export function createDesktopPodmanRunner(command) {
  return function run(args, options = {}) {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: PODMAN_TIMEOUT_MS,
      ...options,
    });
  };
}

const runPodman = createDesktopPodmanRunner("podman");

// A missing local image is a different failure from a manifest that is missing inside an image.
export class DesktopImageNotFoundError extends Error {}

// A copy that podman could not complete for a reason other than an absent file: a timeout, an
// unwritable destination, a podman failure. The message names the entry and nothing else, so no
// host path or digest reaches the output.
export class DesktopImageReadError extends Error {}

// True only for the podman message of a file that is absent from the container filesystem.
function isAbsentFile(error) {
  const text = `${error?.stderr ?? ""} ${error?.message ?? ""}`;
  return /no such file/i.test(text);
}

// Throws DesktopImageNotFoundError when podman reports the image absent (`podman image exists`
// exits 1). Any other failure, such as a timeout or a podman error, is rethrown unchanged.
function requireLocalDesktopImage(ref, run) {
  try {
    run(["image", "exists", ref]);
  } catch (error) {
    if (error !== null && typeof error === "object" && error.status === 1) {
      throw new DesktopImageNotFoundError(`desktop image not in local storage: ${ref}`);
    }
    throw error;
  }
}

// A failing removal must never hide the findings or turn them into a tool failure: it is
// reported on its own stderr line and the caller keeps the findings and their exit code.
function removeDesktopContainer(container, run) {
  try {
    run(["rm", "-f", container], { stdio: "pipe" });
  } catch {
    console.error(`verify:desktop-digests: could not remove helper container (${container})`);
  }
}

// Copies the packages manifest out of the image to destination/manifest.txt. A file that
// podman reports absent from the image leaves no copy behind, and the caller reports it
// as missing. Any other copy failure throws DesktopImageReadError.
export function extractDesktopManifest(ref, expected, destination, run = runPodman) {
  requireLocalDesktopImage(ref, run);
  const container = `realm-verify-desktop-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  try {
    run(["create", "--name", container, ref, "true"], { stdio: "pipe" });
  } catch {
    throw new DesktopImageReadError("desktop image container could not be created: packagesManifest");
  }
  try {
    const source = `${container}:${expected.packagesManifest.path}`;
    try {
      run(["cp", source, join(destination, "manifest.txt")], { stdio: "pipe" });
    } catch (error) {
      if (!isAbsentFile(error)) {
        throw new DesktopImageReadError("desktop image manifest could not be copied: packagesManifest");
      }
    }
  } finally {
    removeDesktopContainer(container, run);
  }
}

export function readDesktopLabels(ref, run = runPodman) {
  const output = run(
    ["inspect", "--format", "{{json .Config.Labels}}", ref],
    { stdio: "pipe" },
  );
  return JSON.parse(output || "{}");
}

// Hashes the extracted manifest copy against the digests file, then compares the labels.
// Returns one finding per missing file, mismatch or label difference.
export function verifyDesktopImage(ref, expected, run = runPodman) {
  const destination = mkdtempSync(join(tmpdir(), "realm-verify-desktop-"));
  try {
    extractDesktopManifest(ref, expected, destination, run);
    const actual = sha256OfFile(join(destination, "manifest.txt"));
    const findings =
      actual === null
        ? [{ name: "packagesManifest", kind: "missing", expected: expected.packagesManifest.sha256, actual: null }]
        : actual === expected.packagesManifest.sha256
          ? []
          : [{ name: "packagesManifest", kind: "mismatch", expected: expected.packagesManifest.sha256, actual }];
    return [...findings, ...compareDesktopLabels(expected, readDesktopLabels(ref, run))];
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

export function parseDesktopArgs(argv) {
  const options = { expected: DEFAULT_EXPECTED, dir: null, image: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if ((flag === "--dir" || flag === "--image" || flag === "--expected") && index + 1 < argv.length) {
      index += 1;
      if (flag === "--dir") {
        options.dir = argv[index];
      } else if (flag === "--image") {
        options.image = argv[index];
      } else {
        options.expected = argv[index];
      }
    } else {
      throw new Error(`usage: verify-desktop-digests.mjs (--dir <dir> | --image <ref>) [--expected <file>]`);
    }
  }
  if ((options.dir === null) === (options.image === null)) {
    throw new Error(`usage: verify-desktop-digests.mjs (--dir <dir> | --image <ref>) [--expected <file>]`);
  }
  return options;
}

function main(argv) {
  let options;
  let expected;
  try {
    options = parseDesktopArgs(argv);
    expected = parseExpectedDesktop(readFileSync(options.expected, "utf8"));
  } catch (error) {
    console.error(`verify:desktop-digests: ${error instanceof Error ? error.message : "invalid input"}`);
    return 2;
  }
  try {
    if (options.dir !== null) {
      const findings = compareManifest(expected, resolve(options.dir));
      for (const finding of findings) {
        console.error(`verify:desktop-digests: ${formatDesktopFinding(finding)}`);
      }
      return findings.length > 0 ? 1 : 0;
    }
    const findings = verifyDesktopImage(options.image, expected);
    for (const finding of findings) {
      console.error(`verify:desktop-digests: ${formatDesktopFinding(finding)}`);
    }
    if (findings.length > 0) {
      return 1;
    }
    console.log(`verify:desktop-digests: ok (${options.image})`);
    return 0;
  } catch (error) {
    if (error instanceof DesktopImageNotFoundError || error instanceof DesktopImageReadError) {
      console.error(`verify:desktop-digests: ${error.message}`);
      return 2;
    }
    console.error(`verify:desktop-digests: could not read the image`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
