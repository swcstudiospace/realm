import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  analyse,
  canonicalJson,
  main,
  manifestDigestOf,
  parseArgs,
} from "./determinism-manifest.mjs";
import { parseDeterminism } from "./build-plan.mjs";
import { parseExpected } from "../check/verify-image-digests.mjs";

const BASE = `docker.io/library/node@sha256:${"a".repeat(64)}`;
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const EPOCH = 1797638400;
const SNAPSHOT = "20261216T000000Z";
const ACCEPTED = [];

function digestsJson(overrides = {}) {
  return {
    schema: 1,
    openshellRevision: "b".repeat(40),
    cargoLockSha256: "c".repeat(64),
    runtime: { path: "/usr/local/lib/realm/openshell-sandbox", sha256: "d".repeat(64) },
    agentosRunner: { path: "/usr/local/lib/realm/agentos-runner.js", sha256: "e".repeat(64) },
    agentosProbe: { path: "/usr/local/lib/realm/agentos-probe.js", sha256: "f".repeat(64) },
    runCode: { path: "/usr/local/lib/realm/run-code", sha256: "1".repeat(64) },
    determinism: { sourceDateEpoch: EPOCH, debianSnapshot: SNAPSHOT, acceptedUnpinned: ACCEPTED },
    toolchains: {
      typescript: { version: "5.9.3", integrity: INTEGRITY },
      python: { version: "3.11.2" },
      rust: { version: "1.98.1", sha256: "2".repeat(64) },
      elixir: { version: "1.14.0" },
      php: { version: "8.2.36" },
      csharp: { version: "10.0.405", sha512: "3".repeat(128) },
      bun: { version: "1.4.0", integrity: INTEGRITY },
    },
    ...overrides,
  };
}

const SNAPSHOT_SOURCE =
  "echo \"deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main\" > /etc/apt/sources.list; ";

function dockerfile({ base = `\${NODE_BASE}`, epoch = String(EPOCH), snapshot = SNAPSHOT, snapshotSource = true, apt = "curl=1.0 jq=2.0", corepack = "+sha512.abc", extra = "" } = {}) {
  return [
    `ARG NODE_BASE=${BASE}`,
    `ARG SOURCE_DATE_EPOCH=${epoch}`,
    `ARG DEBIAN_SNAPSHOT=${snapshot}`,
    "ARG PNPM_VERSION=11.8.0",
    `FROM ${base} AS builder`,
    "COPY package.json ./",
    `RUN set -eu; ${snapshotSource ? SNAPSHOT_SOURCE : ""}apt-get update; apt-get install -y --no-install-recommends ${apt}; rm -rf /var/lib/apt/lists/*`,
    "FROM builder AS runtime",
    "ARG SOURCE_DATE_EPOCH",
    "COPY --from=builder /x /y",
    "COPY --chown=0:0 sandbox/run-code /usr/local/lib/realm/run-code",
    `RUN corepack prepare "pnpm@\${PNPM_VERSION}${corepack}" --activate`,
    extra,
  ].join("\n");
}

const FILES = { "package.json": "{}", "sandbox/run-code": "#!/bin/sh\n" };

/** @param {{ digests?: any, docker?: string, files?: Record<string, string>, builderVersion?: string | null }} [fixture] */
function run({ digests = digestsJson(), docker = dockerfile(), files = FILES, builderVersion = null } = {}) {
  const text = JSON.stringify(digests);
  return analyse({
    expected: parseExpected(text),
    determinism: parseDeterminism(text),
    dockerfileText: docker,
    readContextFile: (path) => (Object.hasOwn(files, path) ? Buffer.from(files[path]) : null),
    builderVersion,
  });
}

function reverseKeys(value) {
  if (Array.isArray(value)) {
    return value.map(reverseKeys);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reverseKeys(entry)]));
  }
  return value;
}

function names(findings) {
  return findings.map((finding) => `${finding.kind} ${finding.input}`);
}

test("a clean input set yields no findings and a self-consistent manifest digest", () => {
  const { manifest, findings } = run();
  assert.deepEqual(findings, []);
  assert.match(manifest.manifestDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(manifestDigestOf(manifest), manifest.manifestDigest);
  assert.equal(manifest.buildArgs.SOURCE_DATE_EPOCH, String(EPOCH));
  assert.deepEqual(manifest.normalisation.builderFlags.slice(-2), ["--timestamp", String(EPOCH)]);
});

test("the manifest is stable across runs and across key order of its inputs", () => {
  const first = run();
  const second = run();
  assert.equal(first.manifest.manifestDigest, second.manifest.manifestDigest);
  assert.equal(canonicalJson(first.manifest), canonicalJson(second.manifest));
  const reordered = run({ digests: reverseKeys(digestsJson()) });
  assert.equal(reordered.manifest.manifestDigest, first.manifest.manifestDigest);
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
});

test("the manifest digest changes when any input changes", () => {
  const baseline = run().manifest.manifestDigest;
  const variants = {
    runtimeDigest: run({ digests: digestsJson({ runtime: { path: "/usr/local/lib/realm/openshell-sandbox", sha256: "9".repeat(64) } }) }),
    cargoLock: run({ digests: digestsJson({ cargoLockSha256: "9".repeat(64) }) }),
    revision: run({ digests: digestsJson({ openshellRevision: "9".repeat(40) }) }),
    toolchain: run({
      digests: digestsJson({
        toolchains: { ...digestsJson().toolchains, rust: { version: "1.98.1", sha256: "9".repeat(64) } },
      }),
    }),
    baseImage: run({ docker: dockerfile().replace("a".repeat(64), "9".repeat(64)) }),
    aptPin: run({ docker: dockerfile({ apt: "curl=1.1 jq=2.0" }) }),
    contextFile: run({ files: { ...FILES, "package.json": '{"x":1}' } }),
    builder: run({ builderVersion: "5.4.2" }),
    snapshot: run({
      digests: digestsJson({ determinism: { sourceDateEpoch: EPOCH, debianSnapshot: "20261217T000000Z", acceptedUnpinned: ACCEPTED } }),
      docker: dockerfile({ snapshot: "20261217T000000Z" }),
    }),
    epoch: run({
      digests: digestsJson({ determinism: { sourceDateEpoch: EPOCH + 1, debianSnapshot: SNAPSHOT, acceptedUnpinned: ACCEPTED } }),
      docker: dockerfile({ epoch: String(EPOCH + 1) }),
    }),
  };
  const seen = new Set([baseline]);
  for (const [name, result] of Object.entries(variants)) {
    assert.deepEqual(result.findings, [], name);
    assert.ok(!seen.has(result.manifest.manifestDigest), `${name} must change the manifest digest`);
    seen.add(result.manifest.manifestDigest);
  }
});

test("an unpinned base image is a named finding", () => {
  const { findings } = run({ docker: dockerfile({ base: "docker.io/library/node:24" }) });
  assert.deepEqual(names(findings), ["unpinned base-image:docker.io/library/node:24"]);
});

test("an apt package without a version pin is a named finding", () => {
  const { findings } = run({ docker: dockerfile({ apt: "curl=1.0 jq" }) });
  assert.deepEqual(names(findings), ["unpinned apt-package:builder/jq"]);
});

test("an unhashed corepack package and a remote ADD are named findings", () => {
  const { findings } = run({
    docker: dockerfile({ corepack: "", extra: "ADD https://example.invalid/tool.tar /opt/" }),
  });
  assert.deepEqual(names(findings).sort(), [
    "unpinned corepack-package:pnpm",
    "unpinned remote-add:https://example.invalid/tool.tar",
  ]);
});

test("apt sources that are not a snapshot.debian.org archive are a named finding unless accepted with a reason", () => {
  const live = run({ docker: dockerfile({ snapshotSource: false }) });
  assert.deepEqual(names(live.findings), ["unpinned apt-update:builder#1"]);
  const accepted = [{ input: "apt-update:builder#1", reason: "live archive accepted for this fixture" }];
  const allowed = run({
    digests: digestsJson({ determinism: { sourceDateEpoch: EPOCH, debianSnapshot: SNAPSHOT, acceptedUnpinned: accepted } }),
    docker: dockerfile({ snapshotSource: false }),
  });
  assert.deepEqual(allowed.findings, []);
  assert.deepEqual(run().findings, []);
});

test("a new stage whose own apt-get update reads the live archive is a finding even when another RUN uses the snapshot", () => {
  const extra = "RUN set -eu; apt-get update; apt-get install -y --no-install-recommends tool=1.0";
  const { findings } = run({ docker: dockerfile({ extra }) });
  assert.deepEqual(names(findings), ["unpinned apt-update:runtime#1"]);
  assert.match(findings[0].detail, /no snapshot\.debian\.org apt source in its own RUN/);
});

test("an accepted unpinned input that is in fact pinned is a stale acceptance", () => {
  const accepted = [...ACCEPTED, { input: "corepack-package:pnpm", reason: "was unhashed" }];
  const { findings } = run({ digests: digestsJson({ determinism: { sourceDateEpoch: EPOCH, debianSnapshot: SNAPSHOT, acceptedUnpinned: accepted } }) });
  assert.deepEqual(names(findings), ["stale-acceptance corepack-package:pnpm"]);
});

test("a missing context file and a Dockerfile epoch that disagrees with the digests file are findings", () => {
  const missing = run({ files: { "sandbox/run-code": "x" } });
  assert.deepEqual(names(missing.findings), ["missing-input context-file:package.json"]);
  const mismatch = run({ docker: dockerfile({ epoch: "1" }) });
  assert.deepEqual(names(mismatch.findings), ["source-date-epoch SOURCE_DATE_EPOCH"]);
  assert.match(mismatch.findings[0].detail, /Dockerfile default 1, digests file 1797638400/);
});

test("a Dockerfile DEBIAN_SNAPSHOT that disagrees with the digests file is a finding", () => {
  const mismatch = run({ docker: dockerfile({ snapshot: "20260101T000000Z" }) });
  assert.deepEqual(names(mismatch.findings), ["debian-snapshot DEBIAN_SNAPSHOT"]);
  assert.match(mismatch.findings[0].detail, /Dockerfile default 20260101T000000Z, digests file 20261216T000000Z/);
  const undeclared = run({ docker: dockerfile().replace(/^ARG DEBIAN_SNAPSHOT=.*\n/m, "") });
  assert.deepEqual(names(undeclared.findings), ["debian-snapshot DEBIAN_SNAPSHOT"]);
});

test("parseDeterminism refuses an absent section, a bad epoch or snapshot id and an unexplained acceptance", () => {
  const base = digestsJson();
  const { determinism, ...without } = base;
  assert.ok(determinism);
  assert.throws(() => parseDeterminism(JSON.stringify(without)), /determinism must be an object/);
  for (const epoch of [0, -1, 1.5, "1797638400"]) {
    assert.throws(
      () => parseDeterminism(JSON.stringify({ ...base, determinism: { sourceDateEpoch: epoch, debianSnapshot: SNAPSHOT, acceptedUnpinned: [] } })),
      /sourceDateEpoch/,
    );
  }
  for (const snapshot of [undefined, "", "20261216", "2026-12-16T00:00:00Z", 20261216]) {
    assert.throws(
      () => parseDeterminism(JSON.stringify({ ...base, determinism: { sourceDateEpoch: EPOCH, debianSnapshot: snapshot, acceptedUnpinned: [] } })),
      /debianSnapshot/,
    );
  }
  assert.throws(
    () =>
      parseDeterminism(
        JSON.stringify({ ...base, determinism: { sourceDateEpoch: EPOCH, debianSnapshot: SNAPSHOT, acceptedUnpinned: [{ input: "x", reason: " " }] } }),
      ),
    /reason/,
  );
  assert.throws(
    () =>
      parseDeterminism(
        JSON.stringify({
          ...base,
          determinism: {
            sourceDateEpoch: EPOCH,
            debianSnapshot: SNAPSHOT,
            acceptedUnpinned: [
              { input: "x", reason: "a" },
              { input: "x", reason: "b" },
            ],
          },
        }),
      ),
    /twice/,
  );
});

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

function fakeIo(files, written = []) {
  return {
    written,
    io: {
      readFile: (path) => (Object.hasOwn(files, path) ? Buffer.from(files[path]) : null),
      writeFile: (path, text) => {
        written.push({ path, text });
      },
    },
  };
}

/** @param {{ digests?: any, docker?: string }} [fixture] */
function harness({ digests = digestsJson(), docker = dockerfile() } = {}) {
  return fakeIo({
    "/d/expected.json": JSON.stringify(digests),
    "/d/Dockerfile": docker,
    [join("/ctx", "package.json")]: "{}",
    [join("/ctx", "sandbox/run-code")]: "#!/bin/sh\n",
  });
}

const PATHS = ["--expected", "/d/expected.json", "--dockerfile", "/d/Dockerfile", "--context", "/ctx"];

test("--check exits 0 and names the manifest digest prefix only", (context) => {
  const output = capture(context);
  const { io } = harness();
  assert.equal(main(["--check", ...PATHS], io), 0);
  assert.equal(output.out.length, 1);
  assert.match(output.out[0], /^check:image-determinism: ok \(manifest sha256:[0-9a-f]{12}\)$/);
  assert.deepEqual(output.err, []);
});

test("--out writes the manifest as canonical, key-sorted JSON that carries its own digest", (context) => {
  const output = capture(context);
  const { io, written } = harness();
  assert.equal(main(["--out", "/o/manifest.json", "--builder-version", "5.4.2", ...PATHS], io), 0);
  assert.equal(written.length, 1);
  assert.equal(written[0].path, "/o/manifest.json");
  const manifest = JSON.parse(written[0].text);
  assert.equal(manifest.tools.builderVersion, "5.4.2");
  assert.equal(manifestDigestOf(manifest), manifest.manifestDigest);
  assert.deepEqual(Object.keys(manifest), [...Object.keys(manifest)].sort());
  assert.match(output.out[0], /determinism-manifest: wrote \/o\/manifest\.json/);
});

test("a finding exits 1, is named on stderr and emits no manifest", (context) => {
  const output = capture(context);
  const { io, written } = harness({ docker: dockerfile({ apt: "curl=1.0 jq" }) });
  assert.equal(main(["--out", "/o/manifest.json", ...PATHS], io), 1);
  assert.deepEqual(written, []);
  assert.deepEqual(output.err, [
    "determinism-manifest: unpinned: apt-package:builder/jq (installed without an =version pin)",
  ]);
  assert.deepEqual(output.out, []);
});

test("bad arguments, a missing file and a malformed digests file exit 2", (context) => {
  const output = capture(context);
  const { io } = harness();
  assert.equal(main(["--bogus"], io), 2);
  assert.equal(main(["--check", "--out", "x", ...PATHS], io), 2);
  assert.equal(main(["--check", "--expected", "/d/absent.json", "--dockerfile", "/d/Dockerfile"], io), 2);
  const { determinism, ...without } = digestsJson();
  assert.ok(determinism);
  assert.equal(main(["--check", ...PATHS], harness({ digests: without }).io), 2);
  assert.equal(output.err.length, 4);
  assert.throws(() => parseArgs(["--context"]), /--context needs a value/);
});

test("the committed Dockerfile and digests file pass the determinism check", (context) => {
  const output = capture(context);
  assert.equal(main(["--check"]), 0, output.err.join("\n"));
});
