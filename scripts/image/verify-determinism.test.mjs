import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, compareInspects, compareManifests, diffPaths, formatFinding, main } from "./verify-determinism.mjs";
import { analyse } from "./determinism-manifest.mjs";
import { parseDeterminism } from "./build-plan.mjs";
import { parseExpected } from "../check/verify-image-digests.mjs";

const INTEGRITY = `sha512-${"A".repeat(86)}==`;

function manifest(overrides = {}) {
  const digests = {
    schema: 1,
    openshellRevision: "b".repeat(40),
    cargoLockSha256: "c".repeat(64),
    runtime: { path: "/usr/local/lib/realm/openshell-sandbox", sha256: "d".repeat(64) },
    agentosRunner: { path: "/usr/local/lib/realm/agentos-runner.js", sha256: "e".repeat(64) },
    agentosProbe: { path: "/usr/local/lib/realm/agentos-probe.js", sha256: "f".repeat(64) },
    runCode: { path: "/usr/local/lib/realm/run-code", sha256: "1".repeat(64) },
    determinism: { sourceDateEpoch: 1797638400, debianSnapshot: "20261216T000000Z", acceptedUnpinned: [] },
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
  const text = JSON.stringify(digests);
  return analyse({
    expected: parseExpected(text),
    determinism: parseDeterminism(text),
    dockerfileText: "ARG SOURCE_DATE_EPOCH=1797638400\nARG DEBIAN_SNAPSHOT=20261216T000000Z\nFROM scratch\n",
    readContextFile: () => null,
  }).manifest;
}

const LAYERS = [1, 2, 3].map((n) => `sha256:${String(n).repeat(64)}`);

function inspect(overrides = {}) {
  return {
    Id: "9".repeat(64),
    Created: "2026-12-19T00:00:00Z",
    Architecture: "amd64",
    Os: "linux",
    Config: { Labels: { "io.realm.source-date-epoch": "1797638400" }, Env: ["PATH=/usr/bin"] },
    History: [
      { created_by: "RUN apt-get install curl", created: "2026-12-19T00:00:00Z" },
      { created_by: "LABEL x=y", empty_layer: true },
      { created_by: "COPY sandbox/run-code /usr/local/lib/realm/run-code" },
      { created_by: "RUN npm ci" },
    ],
    RootFS: { Type: "layers", Layers: [...LAYERS] },
    ...overrides,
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

function io(files) {
  return {
    readText(path) {
      if (!Object.hasOwn(files, path)) {
        throw new Error("absent");
      }
      return typeof files[path] === "string" ? files[path] : JSON.stringify(files[path]);
    },
  };
}

test("equal manifests are identical", () => {
  assert.deepEqual(compareManifests(manifest(), manifest()), []);
});

test("manifests that differ report the digest and the path of every changed input", () => {
  const changed = manifest({ cargoLockSha256: "9".repeat(64) });
  const findings = compareManifests(manifest(), changed);
  assert.equal(findings[0].kind, "manifest-digest");
  assert.deepEqual(
    findings.slice(1).map((finding) => finding.path),
    ["buildArgs.CARGO_LOCK_SHA256", "inputs.upstream.cargoLockSha256"],
  );
  assert.match(formatFinding(findings[1]), /^buildArgs\.CARGO_LOCK_SHA256 differs \(cccccccccccc vs 999999999999\)$/);
});

test("equal inspects are identical, whether given as an object or a one-element array", () => {
  assert.deepEqual(compareInspects(classify([inspect()]).document, classify(inspect()).document), []);
});

test("a differing layer is named by index and by the build step that made it", () => {
  const second = inspect({ RootFS: { Type: "layers", Layers: [LAYERS[0], LAYERS[1], `sha256:${"7".repeat(64)}`] } });
  const findings = compareInspects(inspect(), second);
  assert.equal(findings.filter((finding) => finding.kind === "layer").length, 1);
  const [layer] = findings;
  assert.equal(layer.kind, "layer");
  assert.equal(layer.index, 2);
  assert.equal(
    formatFinding(layer),
    "layer 2 differs (sha256:333333333333 vs sha256:777777777777) made by: RUN npm ci",
  );
});

test("a layer present on one side only is reported with the count", () => {
  const second = inspect({ RootFS: { Type: "layers", Layers: LAYERS.slice(0, 2) } });
  const findings = compareInspects(inspect(), second);
  assert.deepEqual(
    findings.map((finding) => finding.kind),
    ["layer-count", "layer"],
  );
  assert.equal(findings[1].index, 2);
  assert.equal(findings[1].second, undefined);
  assert.match(formatFinding(findings[1]), /^layer 2 differs \(sha256:333333333333 vs absent\)/);
});

test("image configuration differences are named by field even when the layers match", () => {
  const second = inspect({
    Created: "2026-12-20T10:00:00Z",
    Config: { Labels: { "io.realm.source-date-epoch": "1" }, Env: ["PATH=/usr/bin"] },
  });
  assert.deepEqual(
    compareInspects(inspect(), second).map((finding) => finding.path),
    ["Created", "Config.Labels.io.realm.source-date-epoch"],
  );
});

test("an image id that differs with every visible field equal is still reported", () => {
  const findings = compareInspects(inspect(), inspect({ Id: "8".repeat(64) }));
  assert.deepEqual(
    findings.map((finding) => finding.kind),
    ["image-id"],
  );
  assert.deepEqual(compareInspects(inspect(), inspect({ Id: `sha256:${"9".repeat(64)}` })), []);
});

test("diffPaths names array indexes and keys present on one side only", () => {
  assert.deepEqual(
    diffPaths({ a: [1, 2], b: 1 }, { a: [1, 3, 4], c: 1 }).map((difference) => difference.path),
    ["a[1]", "a[2]", "b", "c"],
  );
});

test("main exits 0 for identical files and prints one line", (context) => {
  const output = capture(context);
  assert.equal(main(["a.json", "b.json"], io({ "a.json": manifest(), "b.json": manifest() })), 0);
  assert.match(output.out[0], /^verify-determinism: identical manifests \(sha256:[0-9a-f]{12}\)$/);
  assert.equal(main(["a.json", "b.json"], io({ "a.json": [inspect()], "b.json": [inspect()] })), 0);
  assert.equal(output.out[1], "verify-determinism: identical images (3 layers)");
  assert.deepEqual(output.err, []);
});

test("main exits 1 and names the differing layer for unequal inspects", (context) => {
  const output = capture(context);
  const second = inspect({ RootFS: { Type: "layers", Layers: [LAYERS[0], `sha256:${"6".repeat(64)}`, LAYERS[2]] } });
  assert.equal(main(["a.json", "b.json"], io({ "a.json": [inspect()], "b.json": [second] })), 1);
  assert.deepEqual(output.err, [
    "verify-determinism: layer 1 differs (sha256:222222222222 vs sha256:666666666666) made by: COPY sandbox/run-code /usr/local/lib/realm/run-code",
  ]);
  assert.deepEqual(output.out, []);
});

test("main exits 1 for manifests that differ, naming the changed field", (context) => {
  const output = capture(context);
  const changed = manifest({ openshellRevision: "a".repeat(40) });
  assert.equal(main(["a.json", "b.json"], io({ "a.json": manifest(), "b.json": changed })), 1);
  assert.ok(output.err.some((line) => line.includes("inputs.upstream.openshellRevision differs")));
});

test("main exits 2 for bad arguments, unreadable or invalid files, mixed kinds and a tampered manifest", (context) => {
  const output = capture(context);
  assert.equal(main(["only-one.json"], io({})), 2);
  assert.equal(main(["--flag", "b.json"], io({})), 2);
  assert.equal(main(["a.json", "absent.json"], io({ "a.json": manifest() })), 2);
  assert.equal(main(["a.json", "b.json"], io({ "a.json": "{not json", "b.json": manifest() })), 2);
  assert.equal(main(["a.json", "b.json"], io({ "a.json": { hello: 1 }, "b.json": manifest() })), 2);
  assert.equal(main(["a.json", "b.json"], io({ "a.json": manifest(), "b.json": [inspect()] })), 2);
  const tampered = { ...manifest(), buildArgs: { SOURCE_DATE_EPOCH: "1" } };
  assert.equal(main(["a.json", "b.json"], io({ "a.json": tampered, "b.json": manifest() })), 2);
  assert.match(output.err.at(-1), /manifest's digest does not match its content/);
  assert.equal(output.err.length, 7);
});
