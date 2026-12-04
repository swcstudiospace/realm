// Builds the Phase 70 desktop image from sandbox/expected-digests-desktop.json.
//
//   node scripts/image/build-desktop-image.mjs [--tag <ref>] [--context <dir>] [--expected <file>]
//                                              [--podman <command>]
//
// The default --tag (localhost/realm-desktop-proof:build) is a local label only;
// verification compares digests, never tags.
//
// The digests file is parsed and validated first, and its values are passed to
// `podman build` as build arguments, so a rebuild whose packages differ from the recorded
// digests fails the Dockerfile.desktop's own sha256 gates. After a successful build the image is
// verified the same way as `verify-desktop-digests --image <tag>`.
//
// Exit 0: built and the manifest and every label matches. Exit 1: the image built but the
// manifest or a label differs. Exit 2: bad arguments, an unreadable or malformed digests file,
// a missing build context, or a failed build or verification. Output names entries and the first
// 12 characters of digests, never file contents.
//
// This script never reads sandbox/expected-digests.json or the runtime build script's entries.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DesktopImageNotFoundError,
  DesktopImageReadError,
  createDesktopPodmanRunner,
  formatDesktopFinding,
  parseExpectedDesktop,
  verifyDesktopImage,
} from "../check/verify-desktop-digests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_TAG = "localhost/realm-desktop-proof:build";
const DEFAULT_EXPECTED = join(ROOT, "sandbox", "expected-digests-desktop.json");
const DOCKERFILE = "sandbox/Dockerfile.desktop";

export function parseDesktopBuildArgs(argv) {
  const options = { tag: DEFAULT_TAG, context: ROOT, expected: DEFAULT_EXPECTED, podman: "podman" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (
      (flag === "--tag" || flag === "--context" || flag === "--expected" || flag === "--podman") &&
      index + 1 < argv.length
    ) {
      index += 1;
      if (flag === "--tag") {
        options.tag = argv[index];
      } else if (flag === "--context") {
        options.context = argv[index];
      } else if (flag === "--expected") {
        options.expected = argv[index];
      } else {
        options.podman = argv[index];
      }
    } else {
      throw new Error(
        "usage: build-desktop-image.mjs [--tag <ref>] [--context <dir>] [--expected <file>] [--podman <command>]",
      );
    }
  }
  return options;
}

function debSha256(expected, name) {
  const entry = expected.packages.find((row) => row.name === name);
  if (entry === undefined) {
    throw new Error(`expected-digests-desktop: package ${name} is not recorded`);
  }
  return entry.sha256;
}

// The argument vector of the build. Every value is its own element: nothing is joined into a
// shell string. The ubuntu base digest pins FROM; the .deb shas gate the install; the manifest
// sha gates the generated manifest; the snapshot names the frozen apt source.
export function desktopBuildArgs(expected, tag, context) {
  return [
    "build",
    "-f",
    join(context, DOCKERFILE),
    "--build-arg",
    `UBUNTU_BASE_INDEX_SHA256=${expected.ubuntuBase.indexDigest}`,
    "--build-arg",
    `APT_SNAPSHOT=${expected.aptSnapshot}`,
    "--build-arg",
    `DEB_XRDP_SHA256=${debSha256(expected, "xrdp")}`,
    "--build-arg",
    `DEB_XORGXRDP_SHA256=${debSha256(expected, "xorgxrdp")}`,
    "--build-arg",
    `DEB_XORG_SHA256=${debSha256(expected, "xorg")}`,
    "--build-arg",
    `DEB_XSERVER_XORG_CORE_SHA256=${debSha256(expected, "xserver-xorg-core")}`,
    "--build-arg",
    `DEB_X11_XSERVER_UTILS_SHA256=${debSha256(expected, "x11-xserver-utils")}`,
    "--build-arg",
    `DEB_DBUS_X11_SHA256=${debSha256(expected, "dbus-x11")}`,
    "--build-arg",
    `PACKAGES_MANIFEST_SHA256=${expected.packagesManifest.sha256}`,
    "-t",
    tag,
    context,
  ];
}

// The default effects. The build runs in the context directory, so the relative Dockerfile
// path resolves there whatever the caller's working directory is.
export const DEFAULT_DESKTOP_IO = {
  build(command, args, cwd) {
    execFileSync(command, args, { cwd, stdio: "inherit" });
  },
  verify(ref, expected, command) {
    return verifyDesktopImage(ref, expected, createDesktopPodmanRunner(command));
  },
};

// True when path is an existing directory. A path that cannot be examined at all (absent, or
// below a file) is not a usable context, and the caller reports it as such.
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function main(argv, io = DEFAULT_DESKTOP_IO) {
  let options;
  let expected;
  try {
    options = parseDesktopBuildArgs(argv);
    expected = parseExpectedDesktop(readFileSync(options.expected, "utf8"));
  } catch (error) {
    console.error(`build:desktop-image: ${error instanceof Error ? error.message : "invalid input"}`);
    return 2;
  }
  const context = resolve(options.context);
  if (!isDirectory(context)) {
    console.error("build:desktop-image: build context not found");
    return 2;
  }
  try {
    io.build(options.podman, desktopBuildArgs(expected, options.tag, context), context);
  } catch {
    console.error(`build:desktop-image: podman build of ${options.tag} failed`);
    return 2;
  }
  let findings;
  try {
    findings = io.verify(options.tag, expected, options.podman);
  } catch (error) {
    console.error(
      `build:desktop-image: ${
        error instanceof DesktopImageNotFoundError || error instanceof DesktopImageReadError
          ? error.message
          : "could not read the built image"
      }`,
    );
    return 2;
  }
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`build:desktop-image: ${formatDesktopFinding(finding)}`);
    }
    return 1;
  }
  console.log(`build:desktop-image: ok (${options.tag})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
