import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageNotFoundError, ImageReadError } from "../check/verify-image-digests.mjs";
import { main, parseArgs } from "./build-image.mjs";

const REVISION = "a".repeat(40);
const CARGO_LOCK = "b".repeat(64);
const RUNTIME = "c".repeat(64);
const RUNNER = "d".repeat(64);
const PROBE = "e".repeat(64);
const RUN_CODE = "1".repeat(64);
const RUST = "2".repeat(64);
const DOTNET = "3".repeat(128);
const EPOCH = 1797638400;
const SNAPSHOT = "20261216T000000Z";
const INTEGRITY = `sha512-${"A".repeat(86)}==`;

function fixture() {
  return {
    schema: 1,
    openshellRevision: REVISION,
    cargoLockSha256: CARGO_LOCK,
    runtime: { path: "/usr/local/lib/realm/openshell-sandbox", sha256: RUNTIME },
    agentosRunner: { path: "/usr/local/lib/realm/agentos-runner.js", sha256: RUNNER },
    agentosProbe: { path: "/usr/local/lib/realm/agentos-probe.js", sha256: PROBE },
    runCode: { path: "/usr/local/lib/realm/run-code", sha256: RUN_CODE },
    determinism: { sourceDateEpoch: EPOCH, debianSnapshot: SNAPSHOT, acceptedUnpinned: [] },
    toolchains: {
      typescript: { version: "5.9.3", integrity: INTEGRITY },
      python: { version: "3.11.2" },
      rust: { version: "1.98.1", sha256: RUST },
      elixir: { version: "1.14.0" },
      php: { version: "8.2.36" },
      csharp: { version: "10.0.405", sha512: DOTNET },
      bun: { version: "1.4.0", integrity: INTEGRITY },
    },
  };
}

// Runs body with a temp directory holding the digests file and with console output captured.
function withHarness(body, text = JSON.stringify(fixture())) {
  const dir = mkdtempSync(join(tmpdir(), "realm-build-image-"));
  const expected = join(dir, "expected-digests.json");
  writeFileSync(expected, text);
  try {
    return body({ dir, expected });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeIo({ buildFails = false, findings = [], verifyThrows = null } = {}) {
  const calls = { build: [], verify: [] };
  return {
    calls,
    io: {
      build(command, args, cwd) {
        calls.build.push({ command, args, cwd });
        if (buildFails) {
          throw new Error("build failed");
        }
      },
      verify(ref, expected, command) {
        calls.verify.push({ ref, expected, command });
        if (verifyThrows !== null) {
          throw verifyThrows;
        }
        return findings;
      },
    },
  };
}

function capture(context) {
  const output = { out: [], err: [] };
  context.mock.method(console, "log", (line) => {
    output.out.push(line);
  });
  context.mock.method(console, "error", (line) => {
    output.err.push(line);
  });
  return output;
}

test("parseArgs applies the defaults and reads every option", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.tag, "localhost/realm-agentos:build");
  assert.equal(defaults.podman, "podman");
  assert.match(defaults.expected, /sandbox[\\/]expected-digests\.json$/);
  assert.deepEqual(parseArgs(["--tag", "t:1", "--context", "c", "--expected", "e.json", "--podman", "p"]), {
    tag: "t:1",
    context: "c",
    expected: "e.json",
    podman: "p",
  });
  assert.throws(() => parseArgs(["--tag"]), /--tag needs a value/);
  assert.throws(() => parseArgs(["--bogus", "x"]), /unknown argument --bogus/);
});

test("a clean run builds with the exact argv taken from the digests file and exits 0", (context) => {
  const output = capture(context);
  withHarness(({ dir, expected }) => {
    const { calls, io } = fakeIo();
    const code = main(["--expected", expected, "--context", dir, "--tag", "realm:t", "--podman", "podman-x"], io);
    assert.equal(code, 0);
    assert.equal(calls.build.length, 1);
    assert.equal(calls.build[0].command, "podman-x");
    assert.equal(calls.build[0].cwd, dir);
    assert.deepEqual(calls.build[0].args, [
      "build",
      "-f",
      "sandbox/Dockerfile",
      "--format",
      "oci",
      "--no-cache",
      "--omit-history",
      "--identity-label=false",
      "--timestamp",
      String(EPOCH),
      "--build-arg",
      `RUNTIME_SHA256=${RUNTIME}`,
      "--build-arg",
      `CARGO_LOCK_SHA256=${CARGO_LOCK}`,
      "--build-arg",
      `AGENTOS_RUNNER_SHA256=${RUNNER}`,
      "--build-arg",
      `AGENTOS_PROBE_SHA256=${PROBE}`,
      "--build-arg",
      `OPENSHELL_REVISION=${REVISION}`,
      "--build-arg",
      `RUN_CODE_SHA256=${RUN_CODE}`,
      "--build-arg",
      "TYPESCRIPT_VERSION=5.9.3",
      "--build-arg",
      `TYPESCRIPT_INTEGRITY=${INTEGRITY}`,
      "--build-arg",
      "PYTHON_VERSION=3.11.2",
      "--build-arg",
      "RUST_VERSION=1.98.1",
      "--build-arg",
      `RUST_SHA256=${RUST}`,
      "--build-arg",
      "ELIXIR_VERSION=1.14.0",
      "--build-arg",
      "PHP_VERSION=8.2.36",
      "--build-arg",
      "DOTNET_SDK_VERSION=10.0.405",
      "--build-arg",
      `DOTNET_SDK_SHA512=${DOTNET}`,
      "--build-arg",
      "BUN_VERSION=1.4.0",
      "--build-arg",
      `BUN_INTEGRITY=${INTEGRITY}`,
      "--build-arg",
      `SOURCE_DATE_EPOCH=${EPOCH}`,
      "--build-arg",
      `DEBIAN_SNAPSHOT=${SNAPSHOT}`,
      "-t",
      "realm:t",
      dir,
    ]);
    assert.equal(calls.verify.length, 1);
    assert.equal(calls.verify[0].ref, "realm:t");
    assert.equal(calls.verify[0].command, "podman-x");
    assert.equal(calls.verify[0].expected.runtime.sha256, RUNTIME);
  });
  assert.deepEqual(output.err, []);
  assert.deepEqual(output.out, ["build:image: ok (realm:t)"]);
});

test("a malformed digests file exits 2 before any podman call", (context) => {
  const output = capture(context);
  const { determinism, ...withoutDeterminism } = fixture();
  assert.ok(determinism);
  const badEpoch = { ...fixture(), determinism: { sourceDateEpoch: 0, acceptedUnpinned: [] } };
  const badSnapshot = { ...fixture(), determinism: { sourceDateEpoch: EPOCH, debianSnapshot: "yesterday", acceptedUnpinned: [] } };
  for (const text of [
    "not json",
    JSON.stringify({ ...fixture(), runtime: { path: "/x", sha256: "ABC" } }),
    JSON.stringify(withoutDeterminism),
    JSON.stringify(badEpoch),
    JSON.stringify(badSnapshot),
  ]) {
    withHarness(({ expected }) => {
      const { calls, io } = fakeIo();
      assert.equal(main(["--expected", expected], io), 2);
      assert.deepEqual(calls, { build: [], verify: [] });
    }, text);
  }
  assert.equal(output.err.length, 5);
});

test("an unreadable digests file and bad arguments exit 2 before any podman call", (context) => {
  capture(context);
  withHarness(({ dir }) => {
    const { calls, io } = fakeIo();
    assert.equal(main(["--expected", join(dir, "absent.json")], io), 2);
    assert.equal(main(["--unknown", "x"], io), 2);
    assert.deepEqual(calls, { build: [], verify: [] });
  });
});

test("a build failure exits 2 and skips verification", (context) => {
  const output = capture(context);
  withHarness(({ expected }) => {
    const { calls, io } = fakeIo({ buildFails: true });
    assert.equal(main(["--expected", expected, "--tag", "realm:t"], io), 2);
    assert.equal(calls.build.length, 1);
    assert.deepEqual(calls.verify, []);
  });
  assert.deepEqual(output.err, ["build:image: podman build of realm:t failed"]);
});

test("a verification finding exits 1 and names the entry with short digests only", (context) => {
  const output = capture(context);
  withHarness(({ expected }) => {
    const { io } = fakeIo({
      findings: [{ name: "runtime", kind: "mismatch", expected: RUNTIME, actual: "f".repeat(64) }],
    });
    assert.equal(main(["--expected", expected], io), 1);
  });
  assert.deepEqual(output.err, [
    `build:image: runtime: mismatch (expected ${"c".repeat(12)}, actual ${"f".repeat(12)})`,
  ]);
  assert.deepEqual(output.out, []);
});

test("an image that cannot be verified after the build exits 2", (context) => {
  const output = capture(context);
  withHarness(({ expected }) => {
    const { io } = fakeIo({ verifyThrows: new ImageNotFoundError("realm:t") });
    assert.equal(main(["--expected", expected, "--tag", "realm:t"], io), 2);
  });
  assert.match(output.err[0], /image realm:t is not in local podman storage/);
});

test("no argument is joined into a shell string: hostile values stay single argv elements", (context) => {
  capture(context);
  const tag = "realm:t; rm -rf / && echo $(id)";
  withHarness(({ dir, expected }) => {
    const { calls, io } = fakeIo();
    assert.equal(main(["--expected", expected, "--tag", tag, "--context", dir, "--podman", "podman x"], io), 0);
    const [call] = calls.build;
    assert.equal(call.command, "podman x");
    assert.ok(Array.isArray(call.args));
    assert.ok(call.args.every((argument) => typeof argument === "string"));
    assert.equal(call.args[call.args.indexOf("-t") + 1], tag);
    assert.equal(call.args.at(-1), dir);
  });
});

test("a build context that does not exist exits 2 with a short message and no podman call", (context) => {
  const output = capture(context);
  withHarness(({ dir, expected }) => {
    const { calls, io } = fakeIo();
    assert.equal(main(["--expected", expected, "--context", join(dir, "absent")], io), 2);
    assert.equal(main(["--expected", expected, "--context", expected], io), 2);
    assert.deepEqual(calls, { build: [], verify: [] });
  });
  assert.deepEqual(output.err, ["build:image: build context not found", "build:image: build context not found"]);
});

test("a read failure after the build names the entry that could not be copied", (context) => {
  const output = capture(context);
  withHarness(({ expected }) => {
    const { io } = fakeIo({ verifyThrows: new ImageReadError("runtime") });
    assert.equal(main(["--expected", expected, "--tag", "realm:t"], io), 2);
  });
  assert.deepEqual(output.err, ["build:image: could not copy runtime out of the image"]);
});
