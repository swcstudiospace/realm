import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SMOKE = fileURLToPath(new URL("./smoke-toolchains.mjs", import.meta.url));
const LABEL = "typescript=5.9.3,python=3.11.2,rust=1.98.1,elixir=1.14.0,php=8.2.36,csharp=10.0.405";
const LANGUAGES = ["typescript", "python", "rust", "elixir", "php", "csharp"];
const VERSIONS = {
  typescript: "5.9.3",
  python: "3.11.2",
  rust: "1.98.1",
  elixir: "1.14.0",
  php: "8.2.36",
  csharp: "10.0.405",
};
const TIMEOUT_MS = 60000;

// A stand-in for podman. `image inspect` prints the label from FAKE_LABEL. `run` identifies the
// language from the command its container script runs, then prints the version and the marker.
const FAKE_PODMAN = `#!/usr/bin/env node
const DEFAULT_LABEL = ${JSON.stringify(LABEL)};
const MARKERS = [
  ["typescript", "tsc --version"],
  ["python", "python3 --version"],
  ["rust", "rustc --version"],
  ["elixir", "elixir -e"],
  ["php", "php -r"],
  ["csharp", "dotnet --version"],
];
function list(name) {
  return (process.env[name] ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
}
function parseLabel(text) {
  const versions = new Map();
  for (const entry of text.split(",")) {
    const [name, version] = entry.split("=");
    if (name !== undefined && version !== undefined) {
      versions.set(name.trim(), version.trim());
    }
  }
  return versions;
}
const label = process.env.FAKE_LABEL ?? DEFAULT_LABEL;
const command = process.argv[2];
if (command === "image") {
  process.stdout.write(label + "\\n");
} else if (command === "run") {
  const script = process.argv[process.argv.length - 1];
  const found = MARKERS.find(([, marker]) => script.includes(marker));
  if (found === undefined) {
    process.stderr.write("fake-podman: unknown container script\\n");
    process.exitCode = 3;
  } else {
    const language = found[0];
    if (list("FAKE_FAIL").includes(language)) {
      process.stderr.write("boom\\n");
      process.exitCode = 1;
    } else {
      const overrides = JSON.parse(process.env.FAKE_VERSIONS ?? "{}");
      const version = overrides[language] ?? parseLabel(label).get(language) ?? "";
      let out = "realm-version " + version + "\\n";
      if (!list("FAKE_NO_MARKER").includes(language)) {
        out += "REALM_SMOKE_OK " + language + "\\n";
      }
      process.stdout.write(out);
    }
  }
} else {
  process.stderr.write("fake-podman: unexpected command\\n");
  process.exitCode = 3;
}
`;

const passLine = (language) => `PASS ${language} ${VERSIONS[language]}`;
const languageOrder = (lines) => lines.map((line) => line.split(" ")[1].replace(/:$/, ""));

// The environment of the smoke run: the caller's environment without any FAKE_ variable, then the case's overrides.
function smokeEnv(overrides) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("FAKE_")) {
      env[key] = value;
    }
  }
  return { ...env, ...overrides };
}

function runSmoke(fakePath, extraArgs, overrides = {}) {
  const result = spawnSync(process.execPath, [SMOKE, "--tag", "test:1", "--podman", fakePath, ...extraArgs], {
    env: smokeEnv(overrides),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `smoke run did not complete: ${result.error?.message}`);
  assert.equal(result.signal, null);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    lines: result.stdout.split("\n").filter((line) => line !== ""),
  };
}

describe("smoke-toolchains CLI", () => {
  let dir;
  let fakePath;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "smoke-toolchains-test-"));
    fakePath = join(dir, "fake-podman");
    writeFileSync(fakePath, FAKE_PODMAN, { mode: 0o755 });
    chmodSync(fakePath, 0o755);
  });

  after(() => {
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("all six toolchains pass with the label's versions, in order", () => {
    const run = runSmoke(fakePath, [], {});
    assert.equal(run.status, 0);
    assert.equal(run.stderr, "");
    assert.deepEqual(run.lines, LANGUAGES.map(passLine));
  });

  test("a reported version that differs from the label fails only that language", () => {
    const run = runSmoke(fakePath, [], { FAKE_VERSIONS: JSON.stringify({ php: "8.3.0" }) });
    assert.equal(run.status, 1);
    assert.deepEqual(languageOrder(run.lines), LANGUAGES);
    const php = run.lines[LANGUAGES.indexOf("php")];
    assert.ok(php.startsWith("FAIL php:"), php);
    assert.ok(php.includes("8.3.0"), `reported version missing from: ${php}`);
    assert.ok(php.includes("8.2.36"), `label version missing from: ${php}`);
    assert.deepEqual(
      run.lines.filter((line) => line.startsWith("PASS ")),
      LANGUAGES.filter((language) => language !== "php").map(passLine),
    );
  });

  test("a container without the smoke marker fails that language, naming the marker", () => {
    const run = runSmoke(fakePath, [], { FAKE_NO_MARKER: "rust" });
    assert.equal(run.status, 1);
    assert.deepEqual(languageOrder(run.lines), LANGUAGES);
    const rust = run.lines[LANGUAGES.indexOf("rust")];
    assert.match(rust, /^FAIL rust: .*marker/);
    assert.deepEqual(
      run.lines.filter((line) => line.startsWith("PASS ")),
      LANGUAGES.filter((language) => language !== "rust").map(passLine),
    );
  });

  test("an empty label fails every language, naming the missing label", () => {
    const run = runSmoke(fakePath, [], { FAKE_LABEL: "" });
    assert.equal(run.status, 1);
    assert.equal(run.lines.length, LANGUAGES.length);
    LANGUAGES.forEach((language, index) => {
      assert.ok(run.lines[index].startsWith(`FAIL ${language}: `), run.lines[index]);
      assert.match(run.lines[index], /io\.realm\.toolchains label is missing/);
    });
  });

  test("an unknown flag exits 2 with the usage line on stderr and nothing on stdout", () => {
    const run = runSmoke(fakePath, ["--bogus"], {});
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /unknown argument --bogus/);
    assert.match(run.stderr, /^usage: node scripts\/image\/smoke-toolchains\.mjs --tag <image-ref>/m);
  });

  test("a failing container fails that language with its first stderr line, and the rest still pass", () => {
    const run = runSmoke(fakePath, [], { FAKE_FAIL: "elixir" });
    assert.equal(run.status, 1);
    assert.deepEqual(
      run.lines,
      LANGUAGES.map((language) => (language === "elixir" ? "FAIL elixir: boom" : passLine(language))),
    );
  });
});
