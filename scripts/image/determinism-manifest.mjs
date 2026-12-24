// The determinism manifest of the sandbox image: a canonical JSON record of every input of
// the build (Dockerfile, base images, build-context files, pinned artifacts and toolchains,
// apt pins, build arguments, normalisation flags, builder version) and one digest over it.
// Two builds that start from equal manifests were told the same thing; a changed input
// changes the manifest digest.
//
//   node scripts/image/determinism-manifest.mjs [--check] [--out <file>]
//        [--builder-version <text>] [--dockerfile <file>] [--expected <file>] [--context <dir>]
//
// It is hermetic: it reads the Dockerfile, sandbox/expected-digests.json and the files the
// Dockerfile COPYs from the build context, and runs no builder. It also audits the inputs.
// Every input that is not pinned is a named finding and fails the run, unless the digests
// file lists it under determinism.acceptedUnpinned with a reason; an acceptance that no
// longer matches an unpinned input is a finding too, so the list cannot go stale.
//
// Without --check the manifest is printed (or written to --out) when there are no findings.
// Exit 0: no findings. Exit 1: findings (named on stderr, no manifest emitted). Exit 2: bad
// arguments or an unreadable or malformed input. Output names inputs and the first 12
// characters of digests, never file contents.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseExpected } from "../check/verify-image-digests.mjs";
import {
  DOCKERFILE,
  MINIMUM_PODMAN_MAJOR,
  buildArgPairs,
  normalisationFlags,
  parseDeterminism,
} from "./build-plan.mjs";
import { parseDockerfile } from "./dockerfile-inputs.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_EXPECTED = join(ROOT, "sandbox", "expected-digests.json");
const PREFIX_LENGTH = 12;

export const MANIFEST_KIND = "realm-sandbox-image-determinism-manifest";

// A copy of value with every object's keys in code-unit order. An undefined, a function or a
// non-finite number is refused: it has no canonical JSON form, and a manifest that silently
// dropped it would hide an input.
export function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("cannot canonicalise a non-finite number");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  throw new TypeError(`cannot canonicalise a ${typeof value}`);
}

// The compact canonical JSON text: equal values give equal text whatever their key order.
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

// "sha256:<hex>" over the canonical JSON of value.
export function digestOf(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The manifest digest of a manifest object: its digest field is not part of what it covers.
export function manifestDigestOf(manifest) {
  const body = { ...manifest };
  delete body.manifestDigest;
  return digestOf(body);
}

export function formatFinding(finding) {
  return `${finding.kind}: ${finding.input}${finding.detail === undefined ? "" : ` (${finding.detail})`}`;
}

function isInsideContext(path) {
  return !isAbsolute(path) && !path.split("/").includes("..");
}

// Audits and records the inputs. readContextFile(relativePath) returns the file's bytes or
// null when it is absent. Returns the manifest (with its digest) and the findings; a caller
// must not publish a manifest that has findings.
export function analyse({ expected, determinism, dockerfileText, readContextFile, builderVersion = null }) {
  const parsed = parseDockerfile(dockerfileText);
  const raised = [];
  const findings = [];

  const baseImages = {};
  const reportedBases = new Set();
  for (const stage of parsed.stages) {
    if (stage.kind !== "image") {
      continue;
    }
    baseImages[stage.stage] = stage.resolved;
    const input = `base-image:${stage.ref}`;
    if (!stage.pinned && !reportedBases.has(input)) {
      reportedBases.add(input);
      raised.push({ input, detail: `stage ${stage.stage} resolves to ${stage.resolved}, not an @sha256 digest` });
    }
  }

  const aptPackages = {};
  for (const entry of parsed.apt) {
    const key = `${entry.stage}/${entry.name}`;
    aptPackages[key] = entry.version;
    if (entry.version === null) {
      raised.push({ input: `apt-package:${key}`, detail: "installed without an =version pin" });
    }
  }
  // Every RUN that refreshes the apt lists is checked on its own: a RUN that does not point apt at a snapshot.debian.org archive
  // reads the live archive, so one snapshot RUN elsewhere in the Dockerfile does not cover it.
  for (const update of parsed.aptUpdates) {
    if (!update.snapshot) {
      raised.push({
        input: `apt-update:${update.stage}#${update.run}`,
        detail: `apt-get update #${update.run} of stage ${update.stage} has no snapshot.debian.org apt source in its own RUN: its packages and their dependencies resolve from the live archive`,
      });
    }
  }

  const corepack = {};
  for (const entry of parsed.corepack) {
    corepack[entry.name] = entry.spec;
    if (!entry.hashed) {
      raised.push({ input: `corepack-package:${entry.name}`, detail: `${entry.spec} has no +sha512 hash` });
    }
  }
  for (const url of parsed.remoteAdds) {
    raised.push({ input: `remote-add:${url}`, detail: "a remote ADD is not content-addressed" });
  }

  const declaredEpoch = parsed.args.SOURCE_DATE_EPOCH;
  if (declaredEpoch !== String(determinism.sourceDateEpoch)) {
    findings.push({
      kind: "source-date-epoch",
      input: "SOURCE_DATE_EPOCH",
      detail:
        declaredEpoch === undefined
          ? "the Dockerfile declares no SOURCE_DATE_EPOCH argument"
          : `Dockerfile default ${declaredEpoch}, digests file ${determinism.sourceDateEpoch}`,
    });
  }

  const declaredSnapshot = parsed.args.DEBIAN_SNAPSHOT;
  if (declaredSnapshot !== determinism.debianSnapshot) {
    findings.push({
      kind: "debian-snapshot",
      input: "DEBIAN_SNAPSHOT",
      detail:
        declaredSnapshot === undefined
          ? "the Dockerfile declares no DEBIAN_SNAPSHOT argument"
          : `Dockerfile default ${declaredSnapshot}, digests file ${determinism.debianSnapshot}`,
    });
  }

  const contextFiles = {};
  for (const path of parsed.contextFiles) {
    if (!isInsideContext(path)) {
      findings.push({ kind: "missing-input", input: `context-file:${path}`, detail: "outside the build context" });
      continue;
    }
    const bytes = readContextFile(path);
    if (bytes === null) {
      findings.push({ kind: "missing-input", input: `context-file:${path}`, detail: "not found in the build context" });
    } else {
      contextFiles[path] = sha256Hex(bytes);
    }
  }

  const accepted = new Set(determinism.acceptedUnpinned.map((entry) => entry.input));
  const raisedNames = new Set(raised.map((entry) => entry.input));
  for (const entry of raised) {
    if (!accepted.has(entry.input)) {
      findings.push({ kind: "unpinned", input: entry.input, detail: entry.detail });
    }
  }
  for (const input of accepted) {
    if (!raisedNames.has(input)) {
      findings.push({
        kind: "stale-acceptance",
        input,
        detail: "listed in determinism.acceptedUnpinned but no input of that name is unpinned",
      });
    }
  }

  const body = {
    schema: 1,
    kind: MANIFEST_KIND,
    inputs: {
      dockerfile: { path: DOCKERFILE, sha256: sha256Hex(dockerfileText) },
      baseImages,
      contextFiles,
      upstream: { openshellRevision: expected.openshellRevision, cargoLockSha256: expected.cargoLockSha256 },
      artifacts: {
        runtime: expected.runtime,
        agentosRunner: expected.agentosRunner,
        agentosProbe: expected.agentosProbe,
        runCode: expected.runCode,
      },
      toolchains: expected.toolchains,
      aptPackages,
      corepack,
    },
    buildArgs: Object.fromEntries(buildArgPairs(expected, determinism)),
    normalisation: {
      sourceDateEpoch: determinism.sourceDateEpoch,
      builderFlags: normalisationFlags(determinism.sourceDateEpoch),
    },
    tools: { builder: "podman", builderVersion, minimumBuilderMajor: MINIMUM_PODMAN_MAJOR },
    acceptedUnpinned: determinism.acceptedUnpinned,
  };
  const manifest = canonicalize({ ...body, manifestDigest: digestOf(body) });
  return { manifest, findings };
}

export function parseArgs(argv) {
  const options = {
    check: false,
    out: null,
    builderVersion: null,
    dockerfile: join(ROOT, DOCKERFILE),
    expected: DEFAULT_EXPECTED,
    context: ROOT,
  };
  const fields = {
    "--out": "out",
    "--builder-version": "builderVersion",
    "--dockerfile": "dockerfile",
    "--expected": "expected",
    "--context": "context",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--check") {
      options.check = true;
      continue;
    }
    if (!Object.hasOwn(fields, flag)) {
      throw new Error(`unknown argument ${flag}`);
    }
    index += 1;
    const value = argv[index];
    if (value === undefined || value.length === 0) {
      throw new Error(`${flag} needs a value`);
    }
    options[fields[flag]] = value;
  }
  if (options.check && options.out !== null) {
    throw new Error("--check and --out cannot be combined");
  }
  return options;
}

// The default effects. readFile returns null for an absent file and throws for any other
// failure.
export const DEFAULT_IO = {
  readFile(path) {
    try {
      return readFileSync(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  },
  writeFile(path, text) {
    writeFileSync(path, text);
  },
};

function prefixOf(digest) {
  return digest.slice(0, "sha256:".length + PREFIX_LENGTH);
}

export function main(argv, io = DEFAULT_IO) {
  const label = argv.includes("--check") ? "check:image-determinism" : "determinism-manifest";
  let options;
  let expected;
  let determinism;
  let dockerfileText;
  try {
    options = parseArgs(argv);
    const digestsBytes = io.readFile(options.expected);
    const dockerfileBytes = io.readFile(options.dockerfile);
    if (digestsBytes === null || dockerfileBytes === null) {
      throw new Error(digestsBytes === null ? "digests file not found" : "Dockerfile not found");
    }
    const digestsText = digestsBytes.toString("utf8");
    expected = parseExpected(digestsText);
    determinism = parseDeterminism(digestsText);
    dockerfileText = dockerfileBytes.toString("utf8");
  } catch (error) {
    console.error(`${label}: ${error instanceof Error ? error.message : "invalid input"}`);
    return 2;
  }
  let result;
  try {
    result = analyse({
      expected,
      determinism,
      dockerfileText,
      readContextFile: (path) => io.readFile(join(options.context, path)),
      builderVersion: options.builderVersion,
    });
  } catch {
    console.error(`${label}: could not read the build inputs`);
    return 2;
  }
  if (result.findings.length > 0) {
    for (const finding of result.findings) {
      console.error(`${label}: ${formatFinding(finding)}`);
    }
    return 1;
  }
  const digest = prefixOf(result.manifest.manifestDigest);
  if (options.check) {
    console.log(`${label}: ok (manifest ${digest})`);
    return 0;
  }
  const text = `${JSON.stringify(result.manifest, null, 2)}\n`;
  if (options.out === null) {
    process.stdout.write(text);
    return 0;
  }
  try {
    io.writeFile(options.out, text);
  } catch {
    console.error(`${label}: could not write ${options.out}`);
    return 2;
  }
  console.log(`${label}: wrote ${options.out} (manifest ${digest})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
