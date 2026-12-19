// Compares two builds of the sandbox image and reports what differs, offline.
//
//   node scripts/image/verify-determinism.mjs <first.json> <second.json>
//
// Each file is either a determinism manifest (determinism-manifest.mjs) or the JSON of
// `podman image inspect <image>`; both files must be the same kind.
//
//   manifests  The manifest digests are compared; when they differ every changed field is
//              named by its path, so the input that changed is visible.
//   inspects   The layer digests (RootFS.Layers) are compared one by one and each differing
//              layer is named by its index (with the build step that made it when the image
//              kept its history); the image configuration (labels, environment, created
//              time, history) is compared field by field.
//
// Equal manifests prove only that two builds were given the same inputs. Equal layer
// digests prove the builds produced the same bytes. See docs/integration/toolchains.md,
// Deterministic builds, for the commands and what each result does and does not prove.
//
// Exit 0: identical. Exit 1: they differ. Exit 2: bad arguments, an unreadable file, a file
// that is neither kind, two files of different kinds, or a manifest whose digest does not
// match its content. Output names layers, paths and the first 12 characters of digests.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { MANIFEST_KIND, manifestDigestOf } from "./determinism-manifest.mjs";

const PREFIX_LENGTH = 12;
const VALUE_LIMIT = 60;
const STEP_LIMIT = 80;
const HEX_DIGEST = /^(?:sha256:)?[0-9a-f]{64}$/;

class InputError extends Error {}

// A short form of a leaf value for a report: digests keep a 12-character prefix, other text
// is cut at a fixed length.
function shorten(value) {
  if (typeof value === "string") {
    if (HEX_DIGEST.test(value)) {
      const prefix = value.startsWith("sha256:") ? "sha256:" : "";
      return `${prefix}${value.slice(prefix.length, prefix.length + PREFIX_LENGTH)}`;
    }
    return value.length > VALUE_LIMIT ? `${value.slice(0, VALUE_LIMIT)}...` : value;
  }
  return value === undefined ? "absent" : JSON.stringify(value);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The leaf paths at which two JSON values differ, as { path, first, second }. An object key
// or array index present on one side only is a difference at that path.
export function diffPaths(first, second, path = "") {
  if (isRecord(first) && isRecord(second)) {
    const keys = [...new Set([...Object.keys(first), ...Object.keys(second)])].sort();
    return keys.flatMap((key) => diffPaths(first[key], second[key], path === "" ? key : `${path}.${key}`));
  }
  if (Array.isArray(first) && Array.isArray(second)) {
    const length = Math.max(first.length, second.length);
    return Array.from({ length }, (_, index) => diffPaths(first[index], second[index], `${path}[${index}]`)).flat();
  }
  return JSON.stringify(first) === JSON.stringify(second) ? [] : [{ path, first, second }];
}

function checkManifest(document) {
  if (document.manifestDigest !== manifestDigestOf(document)) {
    throw new InputError("a manifest's digest does not match its content");
  }
  return document;
}

// The kind of a parsed file and its normalised document: a manifest object, or the single
// image object of a podman inspect (an array of one, or the object itself).
export function classify(document) {
  if (isRecord(document) && document.kind === MANIFEST_KIND) {
    return { kind: "manifest", document: checkManifest(document) };
  }
  const image = Array.isArray(document) && document.length === 1 ? document[0] : document;
  if (isRecord(image) && isRecord(image.RootFS) && Array.isArray(image.RootFS.Layers)) {
    if (!image.RootFS.Layers.every((layer) => typeof layer === "string")) {
      throw new InputError("RootFS.Layers must list layer digests");
    }
    return { kind: "inspect", document: image };
  }
  throw new InputError("a file is neither a determinism manifest nor a podman image inspect");
}

export function compareManifests(first, second) {
  if (first.manifestDigest === second.manifestDigest) {
    return [];
  }
  const findings = [{ kind: "manifest-digest", first: first.manifestDigest, second: second.manifestDigest }];
  const body = (manifest) => {
    const copy = { ...manifest };
    delete copy.manifestDigest;
    return copy;
  };
  for (const difference of diffPaths(body(first), body(second))) {
    findings.push({ kind: "manifest-field", ...difference });
  }
  return findings;
}

// The build step that made layer `index`, when the image kept its history: layers are the
// history entries that are not empty, in order.
function stepOf(image, index) {
  if (!Array.isArray(image.History)) {
    return undefined;
  }
  const step = image.History.filter((entry) => isRecord(entry) && entry.empty_layer !== true)[index];
  const text = isRecord(step) ? step.created_by : undefined;
  return typeof text === "string" && text.length > 0 ? text.slice(0, STEP_LIMIT) : undefined;
}

function stripAlgorithm(id) {
  return typeof id === "string" ? id.replace(/^sha256:/, "") : id;
}

export function compareInspects(first, second) {
  const findings = [];
  const firstLayers = first.RootFS.Layers;
  const secondLayers = second.RootFS.Layers;
  if (firstLayers.length !== secondLayers.length) {
    findings.push({ kind: "layer-count", first: firstLayers.length, second: secondLayers.length });
  }
  for (let index = 0; index < Math.max(firstLayers.length, secondLayers.length); index += 1) {
    if (firstLayers[index] !== secondLayers[index]) {
      findings.push({
        kind: "layer",
        index,
        first: firstLayers[index],
        second: secondLayers[index],
        step: stepOf(first, index) ?? stepOf(second, index),
      });
    }
  }
  for (const field of ["Created", "Architecture", "Os", "Config", "History"]) {
    for (const difference of diffPaths(first[field], second[field], field)) {
      findings.push({ kind: "image-field", ...difference });
    }
  }
  if (findings.length === 0 && stripAlgorithm(first.Id) !== stripAlgorithm(second.Id)) {
    findings.push({ kind: "image-id", first: first.Id, second: second.Id });
  }
  return findings;
}

export function formatFinding(finding) {
  switch (finding.kind) {
    case "manifest-digest":
      return `manifest digest differs (${shorten(finding.first)} vs ${shorten(finding.second)})`;
    case "manifest-field":
    case "image-field":
      return `${finding.path} differs (${shorten(finding.first)} vs ${shorten(finding.second)})`;
    case "layer-count":
      return `layer count differs (${finding.first} vs ${finding.second})`;
    case "layer":
      return `layer ${finding.index} differs (${shorten(finding.first)} vs ${shorten(finding.second)})${
        finding.step === undefined ? "" : ` made by: ${finding.step}`
      }`;
    case "image-id":
      return `image id differs (${shorten(finding.first)} vs ${shorten(finding.second)}) with no visible field difference`;
    default:
      return finding.kind;
  }
}

export const DEFAULT_IO = {
  readText(path) {
    return readFileSync(path, "utf8");
  },
};

function load(path, io) {
  let text;
  try {
    text = io.readText(path);
  } catch {
    throw new InputError(`could not read ${path}`);
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new InputError(`${path} is not valid JSON`);
  }
  return classify(document);
}

export function main(argv, io = DEFAULT_IO) {
  if (argv.length !== 2 || argv.some((argument) => argument.startsWith("--"))) {
    console.error("verify-determinism: usage: verify-determinism.mjs <first.json> <second.json>");
    return 2;
  }
  let first;
  let second;
  try {
    first = load(argv[0], io);
    second = load(argv[1], io);
    if (first.kind !== second.kind) {
      throw new InputError(`the files are different kinds (${first.kind} and ${second.kind})`);
    }
  } catch (error) {
    if (error instanceof InputError) {
      console.error(`verify-determinism: ${error.message}`);
      return 2;
    }
    throw error;
  }
  const findings =
    first.kind === "manifest"
      ? compareManifests(first.document, second.document)
      : compareInspects(first.document, second.document);
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`verify-determinism: ${formatFinding(finding)}`);
    }
    return 1;
  }
  console.log(
    first.kind === "manifest"
      ? `verify-determinism: identical manifests (${shorten(first.document.manifestDigest)})`
      : `verify-determinism: identical images (${first.document.RootFS.Layers.length} layers)`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
