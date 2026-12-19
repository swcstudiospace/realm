import { test } from "node:test";
import assert from "node:assert/strict";
import { logicalLines, parseDockerfile, substitute } from "./dockerfile-inputs.mjs";

const DIGEST = "a".repeat(64);

test("logicalLines drops comments and blank lines and joins continuations", () => {
  const text = ["# header", "", "RUN set -eu; \\", "    # a comment inside the continuation", "    echo hi", "USER x"].join("\n");
  assert.deepEqual(logicalLines(text), ["RUN set -eu;      echo hi", "USER x"]);
});

test("substitute resolves braced and bare variables and reports an unresolved one", () => {
  assert.deepEqual(substitute("a/${X}:$Y", { X: "1", Y: "2" }), { value: "a/1:2", unresolved: false });
  assert.deepEqual(substitute("a/${X}", { X: null }), { value: "a/${X}", unresolved: true });
  assert.deepEqual(substitute("a/${MISSING}", {}), { value: "a/${MISSING}", unresolved: true });
});

test("FROM lines resolve ARG defaults, accept stage references and flag an unpinned base", () => {
  const parsed = parseDockerfile(
    [
      `ARG PINNED=docker.io/library/node@sha256:${DIGEST}`,
      "ARG FLOATING=docker.io/library/node:24",
      "ARG NODEFAULT",
      "FROM ${PINNED} AS one",
      "FROM one AS two",
      "FROM ${FLOATING} AS three",
      "FROM ${NODEFAULT} AS four",
      "FROM scratch",
    ].join("\n"),
  );
  assert.deepEqual(
    parsed.stages.map((stage) => [stage.stage, stage.kind, stage.pinned]),
    [
      ["one", "image", true],
      ["two", "stage", true],
      ["three", "image", false],
      ["four", "image", false],
      ["stage-4", "image", true],
    ],
  );
  assert.equal(parsed.stages[0].resolved, `docker.io/library/node@sha256:${DIGEST}`);
});

test("apt installs are read with their version pins and the stage they belong to", () => {
  const parsed = parseDockerfile(
    [
      "FROM scratch AS base",
      "RUN set -eu; \\",
      "    apt-get update; \\",
      "    apt-get install -y --no-install-recommends \\",
      "        curl=7.88.1-10+deb12u15 \\",
      "        jq; \\",
      "    rm -rf /var/lib/apt/lists/*",
    ].join("\n"),
  );
  assert.deepEqual(parsed.apt, [
    { stage: "base", name: "curl", version: "7.88.1-10+deb12u15" },
    { stage: "base", name: "jq", version: null },
  ]);
  assert.equal(parsed.snapshotConfigured, false);
  assert.equal(parseDockerfile("FROM scratch\nRUN echo deb http://snapshot.debian.org/archive").snapshotConfigured, true);
});

test("corepack specs resolve ARG defaults and report whether they carry a hash", () => {
  const parsed = parseDockerfile(
    [
      "ARG PNPM_VERSION=11.8.0",
      "FROM scratch",
      'RUN corepack prepare "pnpm@${PNPM_VERSION}" --activate',
      "RUN corepack prepare yarn@4.0.0+sha512.abcdef --activate",
    ].join("\n"),
  );
  assert.deepEqual(parsed.corepack, [
    { name: "pnpm", spec: "pnpm@11.8.0", hashed: false },
    { name: "yarn", spec: "yarn@4.0.0+sha512.abcdef", hashed: true },
  ]);
});

test("COPY sources from the build context are collected; stage copies and globs are not", () => {
  const parsed = parseDockerfile(
    [
      "FROM scratch AS a",
      "COPY package.json package-lock.json ./",
      "COPY --chown=0:0 --chmod=0555 sandbox/run-code /usr/local/lib/realm/run-code",
      "COPY --from=a /build/x /build/y /dest/",
      "COPY src/*.ts src/",
      "ADD https://example.invalid/archive.tar /opt/",
    ].join("\n"),
  );
  assert.deepEqual(parsed.contextFiles, ["package-lock.json", "package.json", "sandbox/run-code"]);
  assert.deepEqual(parsed.remoteAdds, ["https://example.invalid/archive.tar"]);
});

test("a stage ARG without a default does not hide the global default", () => {
  const parsed = parseDockerfile("ARG SOURCE_DATE_EPOCH=5\nFROM scratch\nARG SOURCE_DATE_EPOCH\n");
  assert.equal(parsed.args.SOURCE_DATE_EPOCH, "5");
});
