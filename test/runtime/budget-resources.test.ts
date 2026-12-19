import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetsPolicy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { attachRuntimeEvidence } from "../../src/runtime/create-evidence.js";
import { containerResourcesOf } from "../../src/runtime/budget-resources.js";
import { SECCOMP_PROFILE_FILE_NAME } from "../../src/runtime/driver/seccomp-profile.js";
import {
  encodeResources,
  HARDENING_PROFILE,
  profileResources,
  RESOURCES_LABEL_KEY,
  resourcesWithinProfile,
  RUNTIME_ARGV,
  RUNTIME_BINARY,
  scratchVolumeNameOf,
  tmpfsOptionsOf,
  verifyInspect,
  type ContainerResources,
  type HardeningBinding,
} from "../../src/runtime/hardening.js";
import { LibpodClient, validateContainerSpec, type ContainerSpec } from "../../src/runtime/libpod-client.js";
import { LIBPOD_API_VERSION_HEADER, matchLibpodRoute, PING_PATH, type LibpodRouteName } from "../../src/runtime/libpod-routes.js";
import { CONFORMING_PROC_STATUS, RUNTIME_OCI_CONFIG_TEXT } from "./hardening-fixtures.js";
import { OCI_CONFIG_PATH, ociReaderOf, STATIC_DIR } from "./seccomp-fixtures.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function budgetsOf(fields: Omit<BudgetsPolicy, "softRatio">): BudgetsPolicy {
  return { softRatio: 0.8, ...fields };
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected a throw");
}

// ---- containerResourcesOf ------------------------------------------------------------------------------------------

void test("no budgets, or budgets with none of cpu, memoryMb and pids, ask for no container resources", () => {
  assert.equal(containerResourcesOf(undefined), undefined);
  assert.equal(containerResourcesOf(budgetsOf({})), undefined);
  assert.equal(containerResourcesOf(budgetsOf({ diskMb: 100, execWallMs: 5000, writeBytesPerMin: 2048 })), undefined);
});

void test("a cpu budget tightens cpu only: memory and pids stay at the profile's values", () => {
  assert.deepEqual(containerResourcesOf(budgetsOf({ cpu: 1 })), {
    nanoCpus: 1_000_000_000,
    memoryBytes: HARDENING_PROFILE.memoryBytes,
    pidsLimit: HARDENING_PROFILE.pidsLimit,
  });
});

void test("memory and pids budgets tighten those two and leave cpu at the profile's value", () => {
  assert.deepEqual(containerResourcesOf(budgetsOf({ memoryMb: 512, pids: 128 })), {
    nanoCpus: HARDENING_PROFILE.nanoCpus,
    memoryBytes: 512 * 1048576,
    pidsLimit: 128,
  });
});

void test("all three budgets are converted to cores in nanoCpus, MiB in bytes and a pid count", () => {
  assert.deepEqual(containerResourcesOf(budgetsOf({ cpu: 1, memoryMb: 128, pids: 32 })), {
    nanoCpus: 1_000_000_000,
    memoryBytes: 128 * MIB,
    pidsLimit: 32,
  });
});

void test("budgets at the profile's ceiling are accepted", () => {
  assert.deepEqual(containerResourcesOf(budgetsOf({ cpu: 2, memoryMb: 1024, pids: 512 })), profileResources());
});

void test("a budget above the profile is refused with SCHEMA_INVALID", () => {
  for (const budgets of [budgetsOf({ cpu: 3 }), budgetsOf({ memoryMb: 2048 }), budgetsOf({ pids: 1024 })]) {
    const error = caught(() => containerResourcesOf(budgets));
    assert.ok(error instanceof RealmError, JSON.stringify(budgets));
    assert.equal(error.code, "SCHEMA_INVALID");
  }
});

// ---- resourcesWithinProfile and encodeResources --------------------------------------------------------------------

void test("resourcesWithinProfile accepts positive integers at or under the profile and nothing else", () => {
  const profile = profileResources();
  assert.equal(resourcesWithinProfile(profile), true);
  assert.equal(resourcesWithinProfile({ nanoCpus: 1, memoryBytes: 1, pidsLimit: 1 }), true);
  assert.equal(resourcesWithinProfile({ ...profile, pidsLimit: profile.pidsLimit + 1 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, memoryBytes: profile.memoryBytes + 1 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, nanoCpus: profile.nanoCpus + 1 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, pidsLimit: 0 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, memoryBytes: -1 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, nanoCpus: 1.5 }), false);
  assert.equal(resourcesWithinProfile({ ...profile, pidsLimit: Number.NaN }), false);
});

void test("encodeResources writes cpu, memory and pids, colon separated", () => {
  assert.equal(encodeResources({ nanoCpus: 1_000_000_000, memoryBytes: 512 * MIB, pidsLimit: 128 }), "1000000000:536870912:128");
});

// ---- the hardening verifier ----------------------------------------------------------------------------------------

const SESSION = "sess-1";
const WORKSPACE = "/realm/workspace";
const STATE = "/realm/state";
const CHANNEL = "/realm/channel";
const DIGEST = `sha256:${"a".repeat(64)}`;
const BINDING: HardeningBinding = {
  image: `registry.example.com/realm/session@${DIGEST}`,
  rootless: true,
  workspaceRoot: WORKSPACE,
  stateDir: STATE,
  channelDir: CHANNEL,
  sessionId: SESSION,
};

function bind(source: string, destination: string, rw: boolean): Record<string, unknown> {
  return { Type: "bind", Source: source, Destination: destination, RW: rw };
}

function scratchMount(): Record<string, unknown> {
  const name = scratchVolumeNameOf(SESSION);
  return {
    Type: "volume",
    Name: name,
    Source: `/var/lib/containers/storage/volumes/${name}/_data`,
    Destination: HARDENING_PROFILE.scratchDestination,
    RW: true,
    Options: ["rw", "noexec", "nosuid", "nodev"],
  };
}

// A libpod inspect that conforms to every property, with the host evidence attached (a fresh object per call).
function conforming(): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    ImageDigest: DIGEST,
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
        [...HARDENING_PROFILE.tmpfs, HARDENING_PROFILE.supervisorCaDestination].map((destination): [string, string] => [
          destination,
          tmpfsOptionsOf(destination).join(","),
        ]),
      ),
      PidsLimit: HARDENING_PROFILE.pidsLimit,
      Memory: HARDENING_PROFILE.memoryBytes,
      MemorySwap: HARDENING_PROFILE.memoryBytes,
      NanoCpus: HARDENING_PROFILE.nanoCpus,
      NetworkMode: "none",
      Devices: [],
      PidMode: "private",
      IpcMode: "shareable",
      UTSMode: "private",
      CgroupMode: "private",
      UsernsMode: "keep-id:uid=1001,gid=1001",
    },
    Mounts: [
      bind(WORKSPACE, "/workspace", true),
      bind(STATE, "/realm-state", false),
      bind(CHANNEL, HARDENING_PROFILE.channelDestination, true),
      scratchMount(),
    ],
  };
  return { ...attachRuntimeEvidence(raw, ociReaderOf(RUNTIME_OCI_CONFIG_TEXT), () => CONFORMING_PROC_STATUS) };
}

interface Limits {
  readonly pids: number;
  readonly memory: number;
  readonly swap: number;
  readonly nanoCpus: number;
}

// A conforming inspect whose limits are `limits` and whose Config.Labels carry `label` (no label when it is undefined).
function inspectWith(label: string | undefined, limits: Partial<Limits> = {}): Record<string, unknown> {
  const inspect = conforming();
  const host = inspect["HostConfig"] as Record<string, unknown>;
  if (limits.pids !== undefined) {
    host["PidsLimit"] = limits.pids;
  }
  if (limits.memory !== undefined) {
    host["Memory"] = limits.memory;
  }
  if (limits.swap !== undefined) {
    host["MemorySwap"] = limits.swap;
  }
  if (limits.nanoCpus !== undefined) {
    host["NanoCpus"] = limits.nanoCpus;
  }
  if (label !== undefined) {
    const config = inspect["Config"] as Record<string, unknown>;
    config["Labels"] = { [RESOURCES_LABEL_KEY]: label };
  }
  return inspect;
}

const TIGHT: ContainerResources = { nanoCpus: 1_000_000_000, memoryBytes: 512 * MIB, pidsLimit: 128 };
const TIGHT_LIMITS: Limits = { pids: 128, memory: 512 * MIB, swap: 512 * MIB, nanoCpus: 1_000_000_000 };

void test("a container with no resources label conforms at the profile's limits, as before", () => {
  assert.deepEqual(verifyInspect(BINDING, conforming()), []);
});

void test("a container created with the label and the tightened limits conforms", () => {
  assert.deepEqual(verifyInspect(BINDING, inspectWith(encodeResources(TIGHT), TIGHT_LIMITS)), []);
});

void test("a labelled container whose pids limit drifted back to the profile's fails pids-limit alone", () => {
  const drifted = { ...TIGHT_LIMITS, pids: HARDENING_PROFILE.pidsLimit };
  assert.deepEqual(verifyInspect(BINDING, inspectWith(encodeResources(TIGHT), drifted)), ["pids-limit"]);
});

void test("a labelled container whose memory or cpu limit drifted fails that limit", () => {
  const memory = { ...TIGHT_LIMITS, memory: HARDENING_PROFILE.memoryBytes };
  assert.deepEqual(verifyInspect(BINDING, inspectWith(encodeResources(TIGHT), memory)), ["memory-limit"]);
  const cpu = { ...TIGHT_LIMITS, nanoCpus: HARDENING_PROFILE.nanoCpus };
  assert.deepEqual(verifyInspect(BINDING, inspectWith(encodeResources(TIGHT), cpu)), ["cpu-limit"]);
});

void test("memory-swap must equal the label's memory", () => {
  assert.deepEqual(verifyInspect(BINDING, inspectWith(encodeResources(TIGHT), { ...TIGHT_LIMITS, swap: GIB })), ["memory-swap"]);
  // With no label the swap must equal the profile's memory.
  assert.deepEqual(verifyInspect(BINDING, inspectWith(undefined, { swap: 512 * MIB })), ["memory-swap"]);
});

void test("a label that asks for more than the profile fails every limit property, whatever the container carries", () => {
  const label = encodeResources({ nanoCpus: HARDENING_PROFILE.nanoCpus, memoryBytes: HARDENING_PROFILE.memoryBytes, pidsLimit: 1024 });
  const failed = verifyInspect(BINDING, inspectWith(label, { pids: 1024 }));
  for (const property of ["pids-limit", "memory-limit", "cpu-limit", "memory-swap"] as const) {
    assert.ok(failed.includes(property), property);
  }
  const memoryLabel = encodeResources({ nanoCpus: HARDENING_PROFILE.nanoCpus, memoryBytes: 2 * GIB, pidsLimit: 128 });
  const memoryFailed = verifyInspect(BINDING, inspectWith(memoryLabel, { memory: 2 * GIB, swap: 2 * GIB, pids: 128 }));
  for (const property of ["pids-limit", "memory-limit", "cpu-limit"] as const) {
    assert.ok(memoryFailed.includes(property), property);
  }
});

void test("a malformed label fails all three limit properties", () => {
  const malformed = ["abc", "", "1:2", "1:2:3:4", "0:536870912:128", "1000000000:0:128", "1000000000:536870912:0", "-1:2:3", "1e9:536870912:128", "1.5:2:3", " 1:2:3"];
  for (const label of malformed) {
    const failed = verifyInspect(BINDING, inspectWith(label, TIGHT_LIMITS));
    for (const property of ["pids-limit", "memory-limit", "cpu-limit"] as const) {
      assert.ok(failed.includes(property), `${JSON.stringify(label)} ${property}`);
    }
  }
});

void test("a binding ceiling below the label's value fails that limit, and a ceiling at or above it passes", () => {
  const inspect = (): Record<string, unknown> => inspectWith(encodeResources(TIGHT), TIGHT_LIMITS);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: { ...TIGHT, memoryBytes: 256 * MIB } }, inspect()), ["memory-limit"]);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: { ...TIGHT, pidsLimit: 64 } }, inspect()), ["pids-limit"]);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: { ...TIGHT, nanoCpus: 500_000_000 } }, inspect()), ["cpu-limit"]);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: TIGHT }, inspect()), []);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: profileResources() }, inspect()), []);
});

void test("a binding ceiling also holds a container that carries no label to the budgets", () => {
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: { ...profileResources(), pidsLimit: 128 } }, conforming()), ["pids-limit"]);
  assert.deepEqual(verifyInspect({ ...BINDING, resourceCeiling: profileResources() }, conforming()), []);
});

// ---- the libpod create body ----------------------------------------------------------------------------------------

interface RecordedCreate {
  readonly route: LibpodRouteName | null;
  readonly body: string;
}

// A libpod stand-in that answers the container create route and records every non-ping request.
async function startCreateFake(t: TestContext): Promise<{ readonly socketPath: string; readonly requests: RecordedCreate[] }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-budget-libpod-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "podman.sock");
  const requests: RecordedCreate[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === PING_PATH) {
        res.writeHead(200, { [LIBPOD_API_VERSION_HEADER]: "5.7.1" }).end();
        return;
      }
      const matched = matchLibpodRoute(req.method ?? "", url.pathname);
      requests.push({ route: matched?.name ?? null, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ Id: "0123456789ab" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { socketPath, requests };
}

const BASE_SPEC = {
  sandboxName: "realm-sess-1",
  image: `registry.invalid/realm/sandbox@sha256:${"a".repeat(64)}`,
  workspaceDir: "/realm/workspace",
  stateDir: "/realm/state/realm-sess-1",
  channelDir: "/realm/secrets/realm-sess-1/channel",
} as const;

interface CreateBody {
  readonly labels: Readonly<Record<string, string>>;
  readonly resource_limits: {
    readonly pids: { readonly limit: number };
    readonly memory: { readonly limit: number; readonly swap: number };
    readonly cpu: { readonly quota: number; readonly period: number };
  };
}

async function createBodyFor(t: TestContext, spec: ContainerSpec): Promise<CreateBody> {
  const { socketPath, requests } = await startCreateFake(t);
  const client = new LibpodClient(socketPath, { seccompProfilePath: join(tmpdir(), SECCOMP_PROFILE_FILE_NAME) });
  assert.equal(await client.createContainer(spec), "0123456789ab");
  const create = requests.find((request) => request.route === "createContainer");
  assert.ok(create !== undefined);
  return JSON.parse(create.body) as CreateBody;
}

void test("createContainer sends the tightened pids, memory and cpu quota and records the resources label", async (t) => {
  const body = await createBodyFor(t, { ...BASE_SPEC, resources: TIGHT });
  assert.deepEqual(body.resource_limits, {
    pids: { limit: 128 },
    memory: { limit: 512 * MIB, swap: 512 * MIB },
    cpu: { quota: 100_000, period: 100_000 },
  });
  assert.equal(body.labels[RESOURCES_LABEL_KEY], "1000000000:536870912:128");
});

void test("createContainer with no resources keeps the profile's limits and sends no resources label", async (t) => {
  const body = await createBodyFor(t, BASE_SPEC);
  assert.deepEqual(body.resource_limits, {
    pids: { limit: HARDENING_PROFILE.pidsLimit },
    memory: { limit: HARDENING_PROFILE.memoryBytes, swap: HARDENING_PROFILE.memoryBytes },
    cpu: { quota: 200_000, period: 100_000 },
  });
  assert.equal(Object.hasOwn(body.labels, RESOURCES_LABEL_KEY), false);
});

void test("a spec whose resources exceed the profile is refused with SCHEMA_INVALID before any request", async (t) => {
  const profile = profileResources();
  const excessive: readonly ContainerResources[] = [
    { ...profile, pidsLimit: 1024 },
    { ...profile, memoryBytes: 2 * GIB },
    { ...profile, nanoCpus: 4_000_000_000 },
    { ...profile, pidsLimit: 0 },
    { ...profile, memoryBytes: 1.5 },
  ];
  const { socketPath, requests } = await startCreateFake(t);
  const client = new LibpodClient(socketPath, { seccompProfilePath: join(tmpdir(), SECCOMP_PROFILE_FILE_NAME) });
  for (const resources of excessive) {
    const spec: ContainerSpec = { ...BASE_SPEC, resources };
    const direct = caught(() => {
      validateContainerSpec(spec);
    });
    assert.ok(direct instanceof RealmError, JSON.stringify(resources));
    assert.equal(direct.code, "SCHEMA_INVALID");
    await assert.rejects(client.createContainer(spec), (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
  }
  assert.deepEqual(requests, []);
});

void test("validateContainerSpec accepts resources at the profile and tightened below it", () => {
  validateContainerSpec({ ...BASE_SPEC, resources: profileResources() });
  validateContainerSpec({ ...BASE_SPEC, resources: TIGHT });
});
