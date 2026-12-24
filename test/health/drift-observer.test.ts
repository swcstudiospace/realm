import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDriftObserver, loadToolchainBaseline, pinnedImageDigest } from "../../src/health/drift-observer.js";
import type { LibpodInspect } from "../../src/runtime/libpod-client.js";
import { IMAGE_DIGEST, SESSION, TOOLCHAINS_LABEL } from "../support/health-fixtures.js";

type DriftObserverDeps = Parameters<typeof createDriftObserver>[0];

const IMAGE = `registry.example.com/realm/workload@${IMAGE_DIGEST}`;
const CONTAINER = "c0ffee";
const TOOLCHAINS_LABEL_KEY = "io.realm.toolchains";

// A libpod double with every method of the container client, recording each call. The observer may use only the two that read.
function recordingLibpod(inspect: LibpodInspect | null, rootless = true): { readonly libpod: DriftObserverDeps["libpod"]; readonly calls: string[] } {
  const calls: string[] = [];
  const everything = {
    info: () => {
      calls.push("info");
      return Promise.resolve({ rootless, version: "5.7.1" });
    },
    inspectContainer: (id: string) => {
      calls.push(`inspectContainer:${id}`);
      return Promise.resolve(inspect);
    },
    listContainersByLabel: () => {
      calls.push("listContainersByLabel");
      return Promise.resolve([]);
    },
    stopContainer: () => {
      calls.push("stopContainer");
      return Promise.resolve();
    },
    removeContainer: () => {
      calls.push("removeContainer");
      return Promise.resolve();
    },
  };
  return { libpod: everything, calls };
}

function deps(libpod: DriftObserverDeps["libpod"], overrides: Partial<DriftObserverDeps> = {}): DriftObserverDeps {
  return {
    libpod,
    containerIdOf: () => CONTAINER,
    image: IMAGE,
    secretRoot: "/var/lib/realm/secrets",
    sandboxStateRoot: "/var/lib/realm/sandboxes",
    readOciConfig: () => "",
    readProcStatus: () => "",
    ...overrides,
  };
}

const TARGET = { sessionId: SESSION, workspaceRoot: "/srv/work" };

function inspectWith(extra: Record<string, unknown> = {}): LibpodInspect {
  return {
    Id: CONTAINER,
    ImageDigest: IMAGE_DIGEST,
    Config: { Labels: { [TOOLCHAINS_LABEL_KEY]: TOOLCHAINS_LABEL } },
    HostConfig: { Privileged: false },
    ...extra,
  };
}

void test("the observer reads the image digest, the toolchains label and the verifier's failures, and only reads", async () => {
  const { libpod, calls } = recordingLibpod(inspectWith());
  const observed = await createDriftObserver(deps(libpod)).observe(TARGET);
  assert.equal(observed.imageDigest, IMAGE_DIGEST);
  assert.equal(observed.toolchainsLabel, TOOLCHAINS_LABEL);
  // A minimal inspect carries none of the evidence the verifier needs, so it names failures; the point here is that it is the verifier's list.
  assert.ok(observed.hardeningFailures !== undefined && observed.hardeningFailures.length > 0);
  assert.ok(!observed.hardeningFailures.includes("privileged"), "Privileged false conforms");
  assert.ok(!observed.hardeningFailures.includes("rootless"), "the engine reports rootless");
  assert.ok(!observed.hardeningFailures.includes("image-digest"), "the pinned digest matches the container's");
  assert.deepEqual(calls, ["info", `inspectContainer:${CONTAINER}`], "no call that changes a container is made");
});

void test("a privileged container and a rootful engine are named by the existing hardening verifier", async () => {
  const privileged = recordingLibpod(inspectWith({ HostConfig: { Privileged: true } }), false);
  const observed = await createDriftObserver(deps(privileged.libpod)).observe(TARGET);
  assert.ok(observed.hardeningFailures?.includes("privileged"));
  assert.ok(observed.hardeningFailures?.includes("rootless"));
  const optedIn = recordingLibpod(inspectWith(), false);
  const accepted = await createDriftObserver(deps(optedIn.libpod, { allowRootfulPodman: true })).observe(TARGET);
  assert.ok(!accepted.hardeningFailures?.includes("rootless"), "the explicit operator opt-in is honoured as the adoption verdict honours it");
});

void test("the seccomp properties are part of the hardening reading", async () => {
  const { libpod } = recordingLibpod(inspectWith());
  const observed = await createDriftObserver(deps(libpod)).observe(TARGET);
  assert.ok(observed.hardeningFailures?.includes("seccomp-keyring"), "no seccomp evidence fails closed");
  assert.ok(observed.hardeningFailures?.includes("live-seccomp"));
});

void test("a container the record does not name, or the engine no longer has, observes as gone with no further call", async () => {
  const none = recordingLibpod(inspectWith());
  assert.deepEqual(await createDriftObserver(deps(none.libpod, { containerIdOf: () => undefined })).observe(TARGET), {
    imageDigest: undefined,
    toolchainsLabel: undefined,
    hardeningFailures: undefined,
  });
  assert.deepEqual(none.calls, []);
  const missing = recordingLibpod(null);
  assert.deepEqual(await createDriftObserver(deps(missing.libpod)).observe(TARGET), {
    imageDigest: undefined,
    toolchainsLabel: undefined,
    hardeningFailures: undefined,
  });
  assert.deepEqual(missing.calls, ["info", `inspectContainer:${CONTAINER}`]);
});

void test("a missing label or digest observes as undefined, not as an empty string", async () => {
  const { libpod } = recordingLibpod({ Id: CONTAINER, Config: { Labels: {} }, HostConfig: {} });
  const observed = await createDriftObserver(deps(libpod)).observe(TARGET);
  assert.equal(observed.imageDigest, undefined);
  assert.equal(observed.toolchainsLabel, undefined);
});

void test("relative or absent binding roots refuse before any container is read", async () => {
  const { libpod, calls } = recordingLibpod(inspectWith());
  await assert.rejects(createDriftObserver(deps(libpod, { secretRoot: undefined })).observe(TARGET), { code: "SCHEMA_INVALID" });
  await assert.rejects(createDriftObserver(deps(libpod, { sandboxStateRoot: undefined })).observe(TARGET), { code: "SCHEMA_INVALID" });
  assert.deepEqual(calls, []);
});

void test("a libpod call that never settles is bounded", async () => {
  const hung = {
    info: () => new Promise<never>(() => undefined),
    inspectContainer: () => Promise.resolve(null),
  };
  await assert.rejects(createDriftObserver(deps(hung, { callTimeoutMs: 20 })).observe(TARGET), { code: "PODMAN_MACHINE_DOWN" });
});

void test("pinnedImageDigest takes the digest after the @ and refuses an unpinned reference", () => {
  assert.equal(pinnedImageDigest(IMAGE), IMAGE_DIGEST);
  assert.throws(() => pinnedImageDigest("registry.example.com/realm/workload:latest"), { code: "SCHEMA_INVALID" });
});

void test("the declared toolchain baseline is read from the shipped expected-digests file", () => {
  const toolchains = loadToolchainBaseline();
  assert.ok(Object.keys(toolchains).length >= 6, "the image build declares its toolchains");
  for (const [name, version] of Object.entries(toolchains)) {
    assert.ok(name !== "" && version !== "", name);
  }
});

function baselineFile(dir: string, content: string): string {
  const file = join(dir, "expected.json");
  writeFileSync(file, content);
  return file;
}

void test("a baseline file that is not the declared shape is SCHEMA_INVALID, and one that is gives its versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-drift-observer-"));
  try {
    assert.deepEqual(loadToolchainBaseline(baselineFile(dir, JSON.stringify({ toolchains: { python: { version: "3.11.2", extra: 1 } } }))), { python: "3.11.2" });
    for (const text of [
      "not json",
      "[]",
      "{}",
      JSON.stringify({ toolchains: {} }),
      JSON.stringify({ toolchains: { python: {} } }),
      JSON.stringify({ toolchains: { python: { version: "" } } }),
      JSON.stringify({ toolchains: { python: "3.11.2" } }),
    ]) {
      assert.throws(() => loadToolchainBaseline(baselineFile(dir, text)), { code: "SCHEMA_INVALID" }, text);
    }
    assert.throws(() => loadToolchainBaseline(join(dir, "absent.json")), { code: "SCHEMA_INVALID" }, "an unreadable file is SCHEMA_INVALID, not the file system's own error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
