// What the sandbox image build is told, as data: the Dockerfile path, the pinned build
// arguments taken from sandbox/expected-digests.json, and the normalisation flags that make
// the builder's output independent of the build time. build-image.mjs runs this plan and
// determinism-manifest.mjs records it, so the two cannot drift apart.

export const DOCKERFILE = "sandbox/Dockerfile";

// The minimum major version of podman the normalisation flags were chosen for (Podman 5.x
// is the repository's documented prerequisite).
export const MINIMUM_PODMAN_MAJOR = 5;

// A snapshot.debian.org archive id: UTC date and time, as in the archive URLs.
const DEBIAN_SNAPSHOT_ID = /^\d{8}T\d{6}Z$/;

function fail(message) {
  throw new Error(`expected-digests: ${message}`);
}

// Reads the `determinism` object of the digests file: the pinned SOURCE_DATE_EPOCH, the
// Debian snapshot id that every apt-get update reads, and the unpinned inputs the owner has
// accepted, each with a reason. Throws on anything else, so a build never runs with an unset or
// malformed epoch or snapshot id.
export function parseDeterminism(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail("file is not valid JSON");
  }
  const section = typeof data === "object" && data !== null ? data.determinism : undefined;
  if (typeof section !== "object" || section === null || Array.isArray(section)) {
    fail("determinism must be an object with sourceDateEpoch, debianSnapshot and acceptedUnpinned");
  }
  const { sourceDateEpoch, debianSnapshot, acceptedUnpinned } = section;
  if (!Number.isSafeInteger(sourceDateEpoch) || sourceDateEpoch <= 0) {
    fail("determinism.sourceDateEpoch must be a positive integer of epoch seconds");
  }
  if (typeof debianSnapshot !== "string" || !DEBIAN_SNAPSHOT_ID.test(debianSnapshot)) {
    fail("determinism.debianSnapshot must be a snapshot.debian.org timestamp such as 20261216T000000Z");
  }
  if (!Array.isArray(acceptedUnpinned)) {
    fail("determinism.acceptedUnpinned must be an array");
  }
  const seen = new Set();
  const accepted = acceptedUnpinned.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      fail(`determinism.acceptedUnpinned[${index}] must be an object with input and reason`);
    }
    const { input, reason } = entry;
    if (typeof input !== "string" || input.length === 0) {
      fail(`determinism.acceptedUnpinned[${index}].input must be a non-empty string`);
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
      fail(`determinism.acceptedUnpinned[${index}].reason must name why the input is accepted`);
    }
    if (seen.has(input)) {
      fail(`determinism.acceptedUnpinned names ${input} twice`);
    }
    seen.add(input);
    return { input, reason };
  });
  return { sourceDateEpoch, debianSnapshot, acceptedUnpinned: accepted.sort((a, b) => (a.input < b.input ? -1 : 1)) };
}

// The podman build flags that normalise the build. --timestamp sets the created timestamp
// of the image and its history to the pinned epoch; --omit-history drops the per-step
// history (which carries the build commands and times); --identity-label=false drops the
// io.buildah.version label; --no-cache makes every step run, so two builds are compared and
// not one cached build with itself; --format oci fixes the manifest format. Podman 5.4 has
// no --source-date-epoch or --rewrite-timestamp, so file timestamps inside layers are
// whatever --timestamp and the steps leave (docs/integration/toolchains.md, Deterministic builds).
export function normalisationFlags(sourceDateEpoch) {
  return [
    "--format",
    "oci",
    "--no-cache",
    "--omit-history",
    "--identity-label=false",
    "--timestamp",
    String(sourceDateEpoch),
  ];
}

// The pinned build arguments as [name, value] pairs, in the order the build passes them.
export function buildArgPairs(expected, determinism) {
  const { toolchains } = expected;
  return [
    ["RUNTIME_SHA256", expected.runtime.sha256],
    ["CARGO_LOCK_SHA256", expected.cargoLockSha256],
    ["AGENTOS_RUNNER_SHA256", expected.agentosRunner.sha256],
    ["AGENTOS_PROBE_SHA256", expected.agentosProbe.sha256],
    ["OPENSHELL_REVISION", expected.openshellRevision],
    ["RUN_CODE_SHA256", expected.runCode.sha256],
    ["TYPESCRIPT_VERSION", toolchains.typescript.version],
    ["TYPESCRIPT_INTEGRITY", toolchains.typescript.integrity],
    ["PYTHON_VERSION", toolchains.python.version],
    ["RUST_VERSION", toolchains.rust.version],
    ["RUST_SHA256", toolchains.rust.sha256],
    ["ELIXIR_VERSION", toolchains.elixir.version],
    ["PHP_VERSION", toolchains.php.version],
    ["DOTNET_SDK_VERSION", toolchains.csharp.version],
    ["DOTNET_SDK_SHA512", toolchains.csharp.sha512],
    ["BUN_VERSION", toolchains.bun.version],
    ["BUN_INTEGRITY", toolchains.bun.integrity],
    ["SOURCE_DATE_EPOCH", String(determinism.sourceDateEpoch)],
    ["DEBIAN_SNAPSHOT", determinism.debianSnapshot],
  ];
}
