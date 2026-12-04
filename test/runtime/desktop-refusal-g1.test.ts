// Phase 70 G1: refusal wiring for the desktop proof image (NON-ADMISSION,
// ADR-0019). The sandbox create path, the session verifyInspect hardening
// check, and `realm doctor` each refuse a desktop image/tag/digest with a
// catalogue code (REALM_NOT_ACTIVE, or OPENSHELL_START_FAILED via
// HardeningRefusal for verifyInspect), naming a live caller of the pure fns
// in src/runtime/desktop-attach.ts. No fallback to the runtime image, no
// admit-on-unknown, no warn-and-continue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { DESKTOP_PROOF_IMAGE, refuseAttach } from "../../src/runtime/desktop-attach.js";
import {
  isDesktopImageRef as isCreateDesktopImage,
  planCreate,
} from "../../src/runtime/driver/compute-driver-create.js";
import { ComputeDriver } from "../../src/runtime/driver/compute-driver.js";
import { refusalScope } from "../../src/runtime/driver/refusal.js";
import {
  isDesktopImageRef as isHardeningDesktopImage,
  verifyInspect,
  HARDENING_PROFILE,
  RUNTIME_ARGV,
  RUNTIME_BINARY,
  scratchVolumeNameOf,
  tmpfsOptionsOf,
  type HardeningBinding,
} from "../../src/runtime/hardening.js";
import { attachRuntimeEvidence } from "../../src/runtime/create-evidence.js";
import { runChecks, isDesktopImageRef as isDoctorDesktopImage } from "../../src/doctor/checks.js";
import type { RuntimeConfig } from "../../src/runtime/config.js";
import {
  FakeLibpod,
  FakeLifecycle,
  FakeRuntime,
  driverConfig,
  validSandbox,
  writeSandboxWorkspaceEntry,
} from "./driver/fakes.js";
import { CONFORMING_PROC_STATUS, RUNTIME_OCI_CONFIG_TEXT } from "./hardening-fixtures.js";
import { OCI_CONFIG_PATH, ociReaderOf, STATIC_DIR } from "./seccomp-fixtures.js";

const DESKTOP_DIGEST = `localhost/realm-desktop-proof@sha256:${"b".repeat(64)}`;
const DESKTOP_MIRROR_TAG = "registry.invalid/mirror/realm-desktop:phase70";
const RUNTIME_DIGEST = `registry.invalid/realm/sandbox@sha256:${"a".repeat(64)}`;

function realmActive(error: unknown): boolean {
  return error instanceof RealmError && error.code === "REALM_NOT_ACTIVE";
}

// The pure refusal the wiring names: REALM_NOT_ACTIVE, retryable.
void test("G1: refuseAttach carries the catalogue code the wiring reuses", () => {
  const refused = refuseAttach("g1-proof");
  assert.equal(refused.code, "REALM_NOT_ACTIVE");
  assert.equal(refused.retryable, true);
});

// Every refusal site recognises the proof image, tag, digest-pinned, and
// mirror variants, and admits the runtime image.
void test("G1: every site names the same desktop image/tag/digest set", () => {
  for (const isDesktop of [isCreateDesktopImage, isHardeningDesktopImage, isDoctorDesktopImage]) {
    assert.equal(isDesktop(DESKTOP_PROOF_IMAGE), true);
    assert.equal(isDesktop(DESKTOP_DIGEST), true);
    assert.equal(isDesktop(DESKTOP_MIRROR_TAG), true);
    assert.equal(isDesktop(RUNTIME_DIGEST), false);
    assert.equal(isDesktop(undefined), false);
    assert.equal(isDesktop(null), false);
    assert.equal(isDesktop(42), false);
  }
});

function desktopSandbox(name: string, image: string) {
  const base = validSandbox();
  return validSandbox({ name, spec: { ...base.spec, template: { ...base.spec?.template, image } } });
}

// The create path refuses the desktop image with REALM_NOT_ACTIVE on both
// RPCs, before the profile check; a non-desktop mismatch stays SCHEMA_INVALID.
void test("G1: planCreate refuses the desktop image with REALM_NOT_ACTIVE, not the profile code", () => {
  const config = driverConfig();
  for (const rpc of ["ValidateSandboxCreate", "CreateSandbox"] as const) {
    const scope = refusalScope(rpc, () => undefined);
    for (const image of [DESKTOP_PROOF_IMAGE, DESKTOP_DIGEST, DESKTOP_MIRROR_TAG]) {
      assert.throws(() => planCreate(desktopSandbox("realm-session-1", image), config, scope), realmActive);
    }
    assert.throws(
      () => planCreate(desktopSandbox("realm-session-1", "registry.invalid/realm/sandbox:latest"), config, scope),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  }
});

// End to end through the driver: the refusal line names create.image with the
// catalogue code, and nothing is created.
void test("G1: the driver refuses a desktop create with REALM_NOT_ACTIVE and reaches no libpod call", async () => {
  const lines: string[] = [];
  const config = driverConfig({ refusalLog: (line) => lines.push(line) });
  const libpod = new FakeLibpod();
  const lifecycle = new FakeLifecycle(libpod);
  const driver = new ComputeDriver(config, { lifecycle, libpod, runtime: new FakeRuntime() });
  const name = writeSandboxWorkspaceEntry(config, join(config.workspaceRoot, "project-a"));
  const sandbox = desktopSandbox(name, DESKTOP_PROOF_IMAGE);
  assert.throws(() => driver.validateSandboxCreate(sandbox), realmActive);
  await assert.rejects(driver.createSandbox(sandbox), realmActive);
  assert.deepEqual(lines, [
    "realm compute driver refused: rpc=ValidateSandboxCreate check=create.image code=REALM_NOT_ACTIVE",
    "realm compute driver refused: rpc=CreateSandbox check=create.image code=REALM_NOT_ACTIVE",
  ]);
  assert.equal(lifecycle.creates.length, 0);
  assert.deepEqual(existsSync(config.secretRoot) ? readdirSync(config.secretRoot) : [], []);
});

const SESSION = "sess-1";
const BINDING: HardeningBinding = {
  image: RUNTIME_DIGEST,
  rootless: true,
  workspaceRoot: "/realm/workspace",
  stateDir: "/realm/state",
  channelDir: "/realm/channel",
  sessionId: SESSION,
};

function bind(source: string, destination: string, rw: boolean): Record<string, unknown> {
  return { Type: "bind", Source: source, Destination: destination, RW: rw };
}

function rawConforming(binding: HardeningBinding, imageDigest: string): Record<string, unknown> {
  return {
    ImageDigest: imageDigest,
    Path: RUNTIME_BINARY,
    Args: RUNTIME_ARGV.slice(1),
    StaticDir: STATIC_DIR,
    OCIConfigPath: OCI_CONFIG_PATH,
    State: { Pid: 4242 },
    Config: { User: HARDENING_PROFILE.workloadUser },
    HostConfig: {
      Privileged: false,
      CapAdd: [],
      SecurityOpt: ["no-new-privileges"],
      ReadonlyRootfs: true,
      Tmpfs: Object.fromEntries(
        [...HARDENING_PROFILE.tmpfs, HARDENING_PROFILE.supervisorCaDestination].map(
          (destination): [string, string] => [destination, tmpfsOptionsOf(destination).join(",")],
        ),
      ),
      PidsLimit: 512,
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 2_000_000_000,
      NetworkMode: "none",
      Devices: [],
      PidMode: "private",
      IpcMode: "shareable",
      UTSMode: "private",
      CgroupMode: "private",
      UsernsMode: "keep-id:uid=1001,gid=1001",
    },
    Mounts: [
      bind(binding.workspaceRoot, "/workspace", true),
      bind(binding.stateDir, "/realm-state", false),
      bind(binding.channelDir, HARDENING_PROFILE.channelDestination, true),
      {
        Type: "volume",
        Name: scratchVolumeNameOf(binding.sessionId),
        Source: `/var/lib/containers/storage/volumes/${scratchVolumeNameOf(binding.sessionId)}/_data`,
        Destination: HARDENING_PROFILE.scratchDestination,
        RW: true,
        Options: ["rw", "noexec", "nosuid", "nodev"],
      },
    ],
  };
}

function conformingFor(binding: HardeningBinding, imageDigest: string): Record<string, unknown> {
  return {
    ...attachRuntimeEvidence(rawConforming(binding, imageDigest), ociReaderOf(RUNTIME_OCI_CONFIG_TEXT), () => CONFORMING_PROC_STATUS),
  };
}

// verifyInspect refuses the desktop binding image even when the inspect's
// digest matches it: no admit-on-unknown, no fallback to the runtime image.
// The runtime binding still conforms.
void test("G1: verifyInspect fails image-digest for a desktop binding image, even digest-matched", () => {
  const matchedDigest = `sha256:${"b".repeat(64)}`;
  const desktopBinding: HardeningBinding = { ...BINDING, image: DESKTOP_DIGEST };
  const desktopFailed = verifyInspect(desktopBinding, conformingFor(desktopBinding, matchedDigest));
  assert.ok(desktopFailed.includes("image-digest"));
  assert.notDeepEqual(desktopFailed, []);
  const tagBinding: HardeningBinding = { ...BINDING, image: DESKTOP_PROOF_IMAGE };
  assert.ok(verifyInspect(tagBinding, conformingFor(tagBinding, matchedDigest)).includes("image-digest"));
  const runtimeDigest = `sha256:${"a".repeat(64)}`;
  assert.deepEqual(verifyInspect(BINDING, conformingFor(BINDING, runtimeDigest)), []);
});

// Doctor: a configured desktop image fails the desktop item with the
// catalogue code; a non-desktop image passes; no config warns (never passes,
// never admits).
void test("G1: doctor refuses a desktop runtime image and passes the runtime image", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "realm-doctor-g1-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  const stateDir = join(base, "state");
  mkdirSync(workspace);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o700);
  const env = { PATH: base, HOME: "/root" };
  const runCommand = () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  const desktopConfig: RuntimeConfig = { image: DESKTOP_DIGEST, stateDir, workspaceRoot: workspace };
  const refused = await runChecks({ policyPath: join(base, "policy.json"), stateDir, env, runCommand, runtimeConfig: desktopConfig });
  const refusedItem = refused.find((result) => result.id === "desktop");
  assert.ok(refusedItem !== undefined, "doctor must report a desktop item");
  assert.equal(refusedItem.status, "fail");
  assert.ok(refusedItem.detail.includes("REALM_NOT_ACTIVE"), `detail must name the catalogue code: ${refusedItem.detail}`);
  assert.equal(typeof refusedItem.fix, "string");
  const runtimeConfig: RuntimeConfig = { image: RUNTIME_DIGEST, stateDir, workspaceRoot: workspace };
  const passed = await runChecks({ policyPath: join(base, "policy.json"), stateDir, env, runCommand, runtimeConfig });
  assert.equal(passed.find((result) => result.id === "desktop")?.status, "pass");
  const unconfigured = await runChecks({ policyPath: join(base, "policy.json"), stateDir, env, runCommand });
  const unknownItem = unconfigured.find((result) => result.id === "desktop");
  assert.ok(unknownItem !== undefined, "doctor must report a desktop item without config");
  assert.notEqual(unknownItem.status, "pass");
  assert.ok(unknownItem.detail.includes("REALM_NOT_ACTIVE"), `detail must name the catalogue code: ${unknownItem.detail}`);
});

void test("G1: desktop refusal codes are catalogue codes, never raw strings", () => {
  const codes: readonly ErrorCode[] = ["REALM_NOT_ACTIVE", "OPENSHELL_START_FAILED", "SCHEMA_INVALID"];
  assert.ok(codes.includes(refuseAttach("g1-codes").code));
});
