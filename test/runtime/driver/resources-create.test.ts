import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RealmError } from "../../../src/core/errors.js";
import { ComputeDriver, type ComputeDriverConfig, type DriverSandboxMessage } from "../../../src/runtime/driver/compute-driver.js";
import { planCreate, type DriverResourceConfig } from "../../../src/runtime/driver/compute-driver-create.js";
import { DRIVER_ENV, loadDriverProcessConfig } from "../../../src/runtime/driver/main.js";
import { refusalScope } from "../../../src/runtime/driver/refusal.js";
import { HARDENING_PROFILE } from "../../../src/runtime/hardening.js";
import { GATEWAY_ID } from "../isolation/supervisor-token.js";
import {
  driverConfig,
  FakeLibpod,
  FakeLifecycle,
  FakeRuntime,
  GATEWAY_ENDPOINT,
  IMPLEMENTATION_VERSION,
  SANDBOX_IMAGE,
  validSandbox,
  writeSandboxWorkspaceEntry,
} from "./fakes.js";

const GIB = 1024 ** 3;

interface Rig {
  readonly config: ComputeDriverConfig & DriverResourceConfig;
  readonly name: string;
  readonly log: string[];
  readonly plan: (sandbox: DriverSandboxMessage) => ReturnType<typeof planCreate>;
}

// A driver config over fresh temporary roots with the project bound under its registry name, removed when the test ends.
function rig(t: TestContext, pidsLimit?: number): Rig {
  const log: string[] = [];
  const base = driverConfig({
    refusalLog: (line) => {
      log.push(line);
    },
  });
  t.after(() => {
    rmSync(dirname(base.sandboxStateRoot), { recursive: true, force: true });
  });
  const name = writeSandboxWorkspaceEntry(base, join(base.workspaceRoot, "project-a"));
  const config: ComputeDriverConfig & DriverResourceConfig = pidsLimit === undefined ? base : { ...base, pidsLimit };
  return {
    config,
    name,
    log,
    plan: (sandbox) => planCreate(sandbox, config, refusalScope("ValidateSandboxCreate", config.refusalLog)),
  };
}

function withTemplate(sandbox: DriverSandboxMessage, changes: Record<string, unknown>): DriverSandboxMessage {
  return { ...sandbox, spec: { ...sandbox.spec, template: { ...sandbox.spec?.template, ...changes } } };
}

function withResources(sandbox: DriverSandboxMessage, resources: Record<string, string>): DriverSandboxMessage {
  return withTemplate(sandbox, {
    resources: { cpu_request: "", cpu_limit: "2", memory_request: "", memory_limit: "1Gi", ...resources },
  });
}

function refusedResources(rigged: Rig, sandbox: DriverSandboxMessage): void {
  const before = rigged.log.length;
  assert.throws(
    () => rigged.plan(sandbox),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.ok(
    rigged.log.slice(before).some((line) => line.includes("check=create.resources")),
    "the refusal is logged as create.resources",
  );
}

// ---- planCreate ----------------------------------------------------------------------------------------------------

void test("a request for 1 core and 512Mi is accepted and the spec carries those resources with the profile's pids", (t) => {
  const { plan, name } = rig(t);
  const planned = plan(withResources(validSandbox({ name }), { cpu_limit: "1", memory_limit: "512Mi" }));
  assert.deepEqual(planned.spec.resources, {
    nanoCpus: 1_000_000_000,
    memoryBytes: 512 * 2 ** 20,
    pidsLimit: HARDENING_PROFILE.pidsLimit,
  });
});

void test("a request and a limit that agree are accepted", (t) => {
  const { plan, name } = rig(t);
  const planned = plan(withResources(validSandbox({ name }), { cpu_request: "1", cpu_limit: "1", memory_request: "512Mi", memory_limit: "512Mi" }));
  assert.deepEqual(planned.spec.resources, { nanoCpus: 1_000_000_000, memoryBytes: 512 * 2 ** 20, pidsLimit: HARDENING_PROFILE.pidsLimit });
});

void test("the driver's pids limit tightens the spec's resources", (t) => {
  const { plan, name } = rig(t, 128);
  assert.deepEqual(plan(validSandbox({ name })).spec.resources, {
    nanoCpus: HARDENING_PROFILE.nanoCpus,
    memoryBytes: HARDENING_PROFILE.memoryBytes,
    pidsLimit: 128,
  });
  const both = plan(withResources(validSandbox({ name }), { cpu_limit: "1", memory_limit: "512Mi" }));
  assert.deepEqual(both.spec.resources, { nanoCpus: 1_000_000_000, memoryBytes: 512 * 2 ** 20, pidsLimit: 128 });
});

void test("a request equal to the profile carries no resources key", (t) => {
  const { plan, name } = rig(t);
  const planned = plan(withResources(validSandbox({ name }), { cpu_limit: "2", memory_limit: "1Gi" }));
  assert.equal(Object.hasOwn(planned.spec, "resources"), false);
  assert.equal(Object.hasOwn(plan(validSandbox({ name })).spec, "resources"), false);
  const atProfilePids = rig(t, HARDENING_PROFILE.pidsLimit);
  assert.equal(Object.hasOwn(atProfilePids.plan(validSandbox({ name: atProfilePids.name })).spec, "resources"), false);
});

void test("a request above the profile, unparseable, zero, fractional below one nanocpu or disagreeing is refused as create.resources", (t) => {
  const rigged = rig(t);
  const { name } = rigged;
  const refusals: readonly Record<string, string>[] = [
    { cpu_limit: "4" },
    { memory_limit: "2Gi" },
    { cpu_limit: "abc" },
    { memory_limit: "abc" },
    { cpu_request: "1", cpu_limit: "2" },
    { memory_request: "512Mi", memory_limit: "1Gi" },
    { cpu_limit: "0" },
    { memory_limit: "0" },
    { cpu_limit: "0.0000000001" },
    { memory_limit: String(2 * GIB) },
  ];
  for (const resources of refusals) {
    refusedResources(rigged, withResources(validSandbox({ name }), resources));
  }
});

void test("a driver pids limit above the profile's, or zero, is refused as create.resources", (t) => {
  for (const pidsLimit of [HARDENING_PROFILE.pidsLimit + 1, 1024, 0]) {
    const rigged = rig(t, pidsLimit);
    refusedResources(rigged, validSandbox({ name: rigged.name }));
  }
});

void test("a create through the driver hands the lifecycle the tightened resources", async (t) => {
  const rigged = rig(t, 64);
  const libpod = new FakeLibpod();
  const lifecycle = new FakeLifecycle(libpod);
  const driver = new ComputeDriver(rigged.config, { lifecycle, libpod, runtime: new FakeRuntime() });
  await driver.createSandbox(withResources(validSandbox({ name: rigged.name }), { cpu_limit: "1", memory_limit: "256Mi" }));
  assert.equal(lifecycle.creates.length, 1);
  assert.deepEqual(lifecycle.creates[0]?.resources, { nanoCpus: 1_000_000_000, memoryBytes: 256 * 2 ** 20, pidsLimit: 64 });
});

// ---- REALM_DRIVER_PIDS_LIMIT ---------------------------------------------------------------------------------------

interface Fixtures {
  readonly dir: string;
  readonly ca: string;
  readonly supervisor: string;
  readonly configHome: string;
}

function fixturesFor(t: TestContext): Fixtures {
  const dir = mkdtempSync(join(tmpdir(), "realm-driver-pids-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const ca = join(dir, "gateway-ca.pem");
  const supervisor = join(dir, "openshell-supervisor");
  writeFileSync(ca, "fixture certificate authority\n");
  writeFileSync(supervisor, "fixture supervisor\n");
  chmodSync(supervisor, 0o755);
  const configHome = join(dir, "xdg");
  mkdirSync(join(configHome, "realm"), { recursive: true });
  writeFileSync(
    join(configHome, "realm", "config.json"),
    JSON.stringify({
      image: SANDBOX_IMAGE,
      stateDir: "/var/lib/realm/daemon-state",
      workspaceRoot: "/var/lib/realm/workspaces",
      secretRoot: "/var/lib/realm/secrets",
      sandboxStateRoot: "/var/lib/realm/state",
    }),
  );
  return { dir, ca, supervisor, configHome };
}

function envFor(fixtures: Fixtures, extra: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> {
  return {
    [DRIVER_ENV.name]: "realm",
    [DRIVER_ENV.socket]: "/run/realm/driver.sock",
    [DRIVER_ENV.image]: SANDBOX_IMAGE,
    [DRIVER_ENV.gatewayId]: GATEWAY_ID,
    [DRIVER_ENV.gatewayCa]: fixtures.ca,
    [DRIVER_ENV.supervisorBinary]: fixtures.supervisor,
    [DRIVER_ENV.gatewayEndpoint]: GATEWAY_ENDPOINT,
    XDG_RUNTIME_DIR: "/run/user/1001",
    XDG_CONFIG_HOME: fixtures.configHome,
    HOME: fixtures.dir,
    ...extra,
  };
}

void test("REALM_DRIVER_PIDS_LIMIT sets the driver's pids limit", (t) => {
  const fixtures = fixturesFor(t);
  const config = loadDriverProcessConfig(envFor(fixtures, { [DRIVER_ENV.pidsLimit]: "128" }), IMPLEMENTATION_VERSION);
  assert.equal(config.driver.pidsLimit, 128);
  const atProfile = loadDriverProcessConfig(envFor(fixtures, { [DRIVER_ENV.pidsLimit]: String(HARDENING_PROFILE.pidsLimit) }), IMPLEMENTATION_VERSION);
  assert.equal(atProfile.driver.pidsLimit, HARDENING_PROFILE.pidsLimit);
});

void test("without REALM_DRIVER_PIDS_LIMIT the driver config has no pidsLimit key", (t) => {
  const config = loadDriverProcessConfig(envFor(fixturesFor(t)), IMPLEMENTATION_VERSION);
  assert.equal(Object.hasOwn(config.driver, "pidsLimit"), false);
});

void test("a REALM_DRIVER_PIDS_LIMIT that is zero, above the profile, not a number or not whole is SCHEMA_INVALID", (t) => {
  const fixtures = fixturesFor(t);
  for (const bad of ["0", String(HARDENING_PROFILE.pidsLimit + 1), "abc", "12.5", "-1", "0128x", ""]) {
    assert.throws(
      () => loadDriverProcessConfig(envFor(fixtures, { [DRIVER_ENV.pidsLimit]: bad }), IMPLEMENTATION_VERSION),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      JSON.stringify(bad),
    );
  }
});
