import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import type { TokenCapability } from "../../src/capability/token.js";
import { SchemaInvalidError, type CapabilityAttachAuth, type CapabilityTokenFormat, type CapabilityTokenMode, type BrokerCapabilityPolicy, type ExecParams, type Policy, type PolicyMode } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { checkExecPolicy, decideMutation, loadPolicyFile } from "../../src/core/policy.js";
import { STATES } from "../../src/core/states.js";
import type { HostId } from "../../src/host/types.js";
import { errnoOf } from "../../src/fs/canonicalize.js";
import { bindWorkspaceUnderPolicy } from "../../src/fs/root.js";
import { assertProperty } from "../support/property.js";

// QR-07 (D-1307): properties of the policy loader and the mutation and exec decisions. Every
// default, enum and bound is read from src/core/policy.schema.json, so a schema change (the
// default mode flips in Phase 15) moves these properties with it.
interface SchemaProperty {
  readonly default?: unknown;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  // Nested object schemas (capabilityTokens and its profiles).
  readonly properties?: Readonly<Record<string, SchemaProperty>>;
  readonly propertyNames?: { readonly enum?: readonly string[] };
  readonly additionalProperties?: { readonly items?: { readonly enum?: readonly string[] } };
}
interface PolicySchema {
  readonly properties: Readonly<Record<string, SchemaProperty>>;
  readonly $defs: { readonly egressRule: { readonly properties: Readonly<Record<string, SchemaProperty>> } };
}

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const schema = JSON.parse(readFileSync(join(PACKAGE_ROOT, "src", "core", "policy.schema.json"), "utf8")) as PolicySchema;
const POLICY_KEYS = [
  "mode",
  "workspaceRoots",
  "credentialAllow",
  "egressAllow",
  "shellEnabled",
  "allowUnrestrictedUnixSockets",
  "sessionRefresh",
  "startupBudgetMs",
  "toolQueueMs",
  "capabilityTokens",
  "gitCredentials",
  "brokers",
  "budgets",
  "confinement",
  "leases",
  "health",
  "warmPool",
  "breakGlass",
  "directoryGrantCeiling",
  "crews",
  "isolation",
  "threads",
  "runtime",
] as const satisfies readonly (keyof Policy)[];
const MODES = schema.properties["mode"]?.enum as readonly PolicyMode[];
const REFRESH_MODES = schema.properties["sessionRefresh"]?.enum as readonly ("off" | "on")[];
const PORT = schema.$defs.egressRule.properties["port"] ?? {};
// A property's default as the loader fills it: an object schema with properties fills each member's own default.
function defaultOf(property: SchemaProperty): unknown {
  if (property.properties === undefined) {
    return property.default;
  }
  // A member with no default of its own (leases.maxLifeMs: absent means the contract default) is absent, not undefined.
  return Object.fromEntries(
    Object.entries(property.properties)
      .map(([key, member]) => [key, defaultOf(member)] as const)
      .filter(([, value]) => value !== undefined),
  );
}
// A top-level key with no default of its own (brokers: absent means none declared; budgets: absent means no budgets) is
// absent from a loaded policy that does not name it, not undefined and not filled from its members' defaults.
const DEFAULTS = Object.fromEntries(
  Object.entries(schema.properties)
    .filter(([, property]) => property.default !== undefined)
    .map(([key, property]) => [key, defaultOf(property)]),
);
const BUDGET_SCHEMA = schema.properties["budgets"]?.properties ?? {};
const budgetDimensionArb = (name: string): fc.Arbitrary<number> =>
  fc.integer({ min: BUDGET_SCHEMA[name]?.minimum ?? 1, max: BUDGET_SCHEMA[name]?.maximum ?? MAX_BUDGET });
const TOKEN_SCHEMA = schema.properties["capabilityTokens"]?.properties ?? {};
const TOKEN_MODES = TOKEN_SCHEMA["mode"]?.enum as readonly CapabilityTokenMode[];
const TOKEN_FORMATS = TOKEN_SCHEMA["format"]?.enum as readonly CapabilityTokenFormat[];
const TOKEN_AUTHS = TOKEN_SCHEMA["auth"]?.enum as readonly CapabilityAttachAuth[];
const TOKEN_HOSTS = TOKEN_SCHEMA["profiles"]?.propertyNames?.enum as readonly HostId[];
const TOKEN_CAPS = TOKEN_SCHEMA["profiles"]?.additionalProperties?.items?.enum as readonly TokenCapability[];
const MAX_BUDGET = 2 ** 31 - 1;

const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-policy-prop-")));
after(() => {
  rmSync(base, { recursive: true, force: true });
});
// Workspace roots never contain the policy file, which lives in <base>/pol.
const ROOTS = [0, 1, 2, 3].map((index) => join(base, "roots", `r${String(index)}`));
for (const dir of ROOTS) {
  mkdirSync(dir, { recursive: true });
}
mkdirSync(join(base, "pol"));
const POLICY_DIR = join(base, "pol");
// Each policy is written to a fresh path: rewriting one file in place makes this host's filesystem
// flush on close, which costs about 20 ms per input.
let policyCount = 0;
function writePolicy(dir: string, text: string): string {
  policyCount += 1;
  const path = join(dir, `policy-${String(policyCount)}.json`);
  writeFileSync(path, text);
  return path;
}

// Control characters and NUL come from the "binary-ascii" unit; the unit "binary" builds a million-entry table
// on first use, so non-ASCII text comes from a fixed pool instead.
const UNICODE = ["\u00e9", "e\u0301", "\u{1F600}", "\ud800", "\u202e", "\uff0e"];
const textArb = (maxLength: number): fc.Arbitrary<string> =>
  fc.oneof(fc.string({ unit: "binary-ascii", maxLength }), fc.constantFrom(...UNICODE));
// fast-check builds records with a null prototype by default; a loaded policy is a plain object.
const PLAIN = { noNullPrototype: true };
const egressRuleArb = fc.record(
  {
    host: fc.string({ minLength: 1, maxLength: 12 }),
    port: fc.integer({ min: PORT.minimum ?? 1, max: PORT.maximum ?? 65535 }),
  },
  PLAIN,
);
const brokerHostsArb = fc.uniqueArray(fc.constantFrom("registry.example.org", "api.example.com", "github.com"), { maxLength: 3 });
const brokerCommonArb = {
  hosts: brokerHostsArb,
  ttlSeconds: fc.integer({ min: 30, max: 300 }),
  rate: fc.record({ requests: fc.integer({ min: 1, max: 1000 }), windowSeconds: fc.integer({ min: 1, max: 3600 }) }, PLAIN),
};
const brokerCapabilityArb: fc.Arbitrary<BrokerCapabilityPolicy> = fc.oneof(
  fc.record(
    {
      kind: fc.constant("git-credential" as const),
      source: fc.constantFrom("git-helper" as const, "gh" as const),
      paths: fc.uniqueArray(fc.constantFrom("acme/widgets", "acme/gadgets"), { maxLength: 2 }),
      ...brokerCommonArb,
    },
    PLAIN,
  ),
  fc.record(
    {
      kind: fc.constant("file-token" as const),
      tokenFile: fc.constantFrom("/run/secrets/npm-token", "/home/u/.tokens/api"),
      username: fc.constantFrom("token", "ci-bot"),
      paths: fc.uniqueArray(fc.constantFrom("/", "/v1/", "/@acme/pkg"), { maxLength: 3 }),
      ...brokerCommonArb,
    },
    PLAIN,
  ),
).chain((capability) =>
  fc.constantFrom("npm", "api-token", "mirror").map((id): BrokerCapabilityPolicy => ({ id, ...capability })),
);
// Ids are unique within one declaration list, and "git" is reserved for the legacy gitCredentials key.
const brokersArb = fc.uniqueArray(brokerCapabilityArb, { maxLength: 3, selector: (capability) => capability.id });
const policyArb: fc.Arbitrary<Policy> = fc.record(
  {
    mode: fc.constantFrom(...MODES),
    workspaceRoots: fc.array(fc.constantFrom(...ROOTS), { maxLength: 3 }),
    credentialAllow: fc.array(textArb(8), { maxLength: 4 }),
    egressAllow: fc.array(egressRuleArb, { maxLength: 3 }),
    shellEnabled: fc.boolean(),
    allowUnrestrictedUnixSockets: fc.boolean(),
    sessionRefresh: fc.constantFrom(...REFRESH_MODES),
    startupBudgetMs: fc.integer({
      min: schema.properties["startupBudgetMs"]?.minimum ?? 1,
      max: schema.properties["startupBudgetMs"]?.maximum ?? MAX_BUDGET,
    }),
    toolQueueMs: fc.integer({ min: schema.properties["toolQueueMs"]?.minimum ?? 1, max: MAX_BUDGET }),
    capabilityTokens: fc.record(
      {
        mode: fc.constantFrom(...TOKEN_MODES),
        format: fc.constantFrom(...TOKEN_FORMATS),
        auth: fc.constantFrom(...TOKEN_AUTHS),
        ttlSeconds: fc.integer({ min: TOKEN_SCHEMA["ttlSeconds"]?.minimum ?? 60, max: TOKEN_SCHEMA["ttlSeconds"]?.maximum ?? 86400 }),
        profiles: fc.dictionary(fc.constantFrom(...TOKEN_HOSTS), fc.uniqueArray(fc.constantFrom(...TOKEN_CAPS), { maxLength: TOKEN_CAPS.length }), {
          maxKeys: 4,
          noNullPrototype: true,
        }),
      },
      PLAIN,
    ),
    gitCredentials: fc.record(
      {
        enabled: fc.boolean(),
        source: fc.constantFrom("git-helper" as const, "gh" as const),
        hosts: fc.uniqueArray(fc.constantFrom("github.com", "git.example.org"), { maxLength: 2 }),
        repos: fc.uniqueArray(fc.constantFrom("acme/widgets", "acme/gadgets"), { maxLength: 2 }),
        ttlSeconds: fc.integer({ min: 30, max: 300 }),
      },
      PLAIN,
    ),
    brokers: brokersArb,
    budgets: fc.record(
      {
        cpu: budgetDimensionArb("cpu"),
        memoryMb: budgetDimensionArb("memoryMb"),
        pids: budgetDimensionArb("pids"),
        diskMb: budgetDimensionArb("diskMb"),
        execWallMs: budgetDimensionArb("execWallMs"),
        writeBytesPerMin: budgetDimensionArb("writeBytesPerMin"),
        // exclusiveMinimum 0 in the schema, so the smallest generated ratio is above zero.
        softRatio: fc.double({ min: 0.001, max: BUDGET_SCHEMA["softRatio"]?.maximum ?? 1, noNaN: true }),
      },
      { ...PLAIN, requiredKeys: ["softRatio"] },
    ),
    // overlayPath is not generated: a path that names an overlay file makes loadPolicyFile read, verify and merge that
    // file (it fails closed when the file is absent), so the overlay round trip is covered by the confinement tests.
    confinement: fc.constant({}),
    // The loader requires heartbeatMs < ttlMs <= wedgeAfterMs, so the members are built in that order, never independently.
    leases: fc
      .tuple(fc.constantFrom("off" as const, "enforce" as const), fc.integer({ min: 100, max: 999 }), fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 60000 }))
      .map(([mode, heartbeatMs, ttlExtra, wedgeExtra]) => ({ mode, ttlMs: 1000 + ttlExtra, heartbeatMs, wedgeAfterMs: 1000 + ttlExtra + wedgeExtra })),
    health: fc.record(
      {
        windowMs: fc.integer({ min: 60_000, max: 86_400_000 }),
        burnThreshold: fc.constantFrom(1.5, 2, 4.25, 1000),
        targets: fc.record(
          {
            statusP95Ms: fc.integer({ min: 1, max: 60_000 }),
            execSuccessRatio: fc.constantFrom(0, 0.5, 0.99, 1),
            probeSuccessRatio: fc.constantFrom(0, 0.5, 0.99, 1),
            maxRecoveries: fc.integer({ min: 0, max: 1000 }),
            startP95Ms: fc.integer({ min: 1, max: 3_600_000 }),
            maxWedges: fc.integer({ min: 0, max: 1000 }),
            brokerSuccessRatio: fc.constantFrom(0, 0.5, 0.99, 1),
          },
          PLAIN,
        ),
        heal: fc.record(
          {
            enabled: fc.boolean(),
            sustainedEvaluations: fc.integer({ min: 1, max: 1000 }),
            maxAttemptsPerWindow: fc.integer({ min: 1, max: 100 }),
            cooldownMs: fc.integer({ min: 1000, max: 86_400_000 }),
          },
          PLAIN,
        ),
      },
      PLAIN,
    ),
    warmPool: fc.record(
      {
        size: fc.integer({ min: 0, max: 10 }),
        maxAgeMs: fc.integer({ min: 1000, max: 3600000 }),
      },
      PLAIN,
    ),
    breakGlass: fc.record(
      {
        enabled: fc.boolean(),
        maxTtlSeconds: fc.integer({ min: 1, max: 86_400 }),
        ceiling: fc.uniqueArray(fc.constantFrom("registry.npmjs.org:443", "github.com:443", "/srv/shared", "/srv/data"), { maxLength: 3 }),
      },
      PLAIN,
    ),
    directoryGrantCeiling: fc.record(
      {
        maxGrantsPerSession: fc.integer({ min: 1, max: 16 }),
        standingAllowed: fc.boolean(),
        maxTtlSeconds: fc.integer({ min: 1, max: 2_592_000 }),
      },
      PLAIN,
    ),
    crews: fc.record(
      {
        enabled: fc.boolean(),
        maxMembers: fc.integer({ min: 2, max: 10 }),
      },
      PLAIN,
    ),
    isolation: fc.record(
      {
        tier: fc.constantFrom("workspace" as const, "standard" as const),
        standardRoots: fc.array(fc.constantFrom(...ROOTS), { maxLength: 3 }),
      },
      PLAIN,
    ),
    threads: fc.record({ mode: fc.constantFrom("exclusive" as const, "shared" as const) }, PLAIN),
    runtime: fc.record({ backend: fc.constantFrom("podman" as const, "nomad-kata" as const) }, PLAIN),
  },
  PLAIN,
);
// Every key of a policy in a random order, so the order of keys in the file cannot matter.
const keyOrder = fc.shuffledSubarray([...POLICY_KEYS], { minLength: POLICY_KEYS.length });

function textOf(policy: Policy, keys: readonly (keyof Policy)[]): string {
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, policy[key]])));
}

function loadText(text: string): Policy {
  return loadPolicyFile(writePolicy(POLICY_DIR, text));
}

// The error loadPolicyFile throws for the text, or a failure when it loads.
function loadError(text: string): unknown {
  try {
    loadText(text);
  } catch (error: unknown) {
    return error;
  }
  throw new Error(`policy text loaded: ${text}`);
}

function assertSchemaInvalid(error: unknown): SchemaInvalidError {
  assert.ok(error instanceof SchemaInvalidError, "expected a SchemaInvalidError");
  assert.equal(error.code, "SCHEMA_INVALID");
  return error;
}

function pointerSegment(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

const SECRET = "s3cr3t-";

void test("QR-07: the generator covers exactly the keys of the policy schema", () => {
  assert.deepEqual([...POLICY_KEYS].sort(), Object.keys(schema.properties).sort());
});

void test("QR-07: a generated valid policy round-trips through a file to an equal policy, whatever the key order", async () => {
  await assertProperty(
    fc.property(policyArb, keyOrder, (policy, order) => {
      assert.deepEqual(loadText(textOf(policy, order)), policy);
    }),
  );
});

void test("QR-07: a missing policy file and every omitted key take the default from the schema file", async () => {
  assert.deepEqual(loadPolicyFile(join(base, "pol", "absent.json")), DEFAULTS);
  await assertProperty(
    fc.property(policyArb, fc.subarray([...POLICY_KEYS]), (policy, given) => {
      const expected = { ...DEFAULTS, ...Object.fromEntries(given.map((key) => [key, policy[key]])) };
      assert.deepEqual(loadText(textOf(policy, given)), expected);
    }),
  );
});

void test("QR-07: a policy with an unknown top-level key is rejected, naming the key and never echoing its value", async () => {
  const special = ["__proto__", "constructor", "prototype", "toString", "$schema", "Mode", "mode ", "workspace_roots", "m\u043ede", "\u200bmode"];
  const unknownKey = fc
    .oneof(fc.constantFrom(...special), textArb(8).filter((key) => key !== ""))
    .filter((key) => !Object.hasOwn(schema.properties, key));
  await assertProperty(
    fc.property(policyArb, unknownKey, fc.stringMatching(/^[a-z0-9]{4,10}$/), (policy, key, token) => {
      const entries = [...POLICY_KEYS.map((name) => [name, policy[name]] as const), [key, SECRET + token] as const];
      const error = assertSchemaInvalid(loadError(JSON.stringify(Object.fromEntries(entries))));
      assert.ok(error.detail.includes(`/${pointerSegment(key)}`), "the detail does not name the key");
      assert.ok(!error.message.includes(SECRET + token), "the message echoes the value");
    }),
  );
});

void test("QR-07: an unknown key inside an egressAllow entry is rejected at that entry", async () => {
  const egress = fc.record({ host: fc.string({ minLength: 1, maxLength: 8 }), port: fc.integer({ min: 1, max: 65535 }) });
  const key = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,8}$/).filter((name) => name !== "host" && name !== "port");
  await assertProperty(
    fc.property(policyArb, fc.array(egress, { minLength: 1, maxLength: 3 }), key, fc.nat(), (policy, rules, extra, pick) => {
      const index = pick % rules.length;
      const polluted = rules.map((rule, at) => (at === index ? { ...rule, [extra]: SECRET } : rule));
      const error = assertSchemaInvalid(loadError(JSON.stringify({ ...policy, egressAllow: polluted })));
      assert.ok(error.detail.startsWith(`/egressAllow/${String(index)}/${extra}`), error.detail);
      assert.ok(!error.message.includes(SECRET));
    }),
  );
});

void test("QR-07: a value of the wrong type or outside its range is rejected at its key", async () => {
  const notAnInteger = fc.oneof(
    fc.integer({ max: 0 }),
    fc.double({ noInteger: true, noNaN: true, min: 1, max: 1e6 }),
    fc.constantFrom("5", null, true, [], {}),
  );
  const bad: fc.Arbitrary<readonly [keyof Policy, unknown]> = fc.oneof(
    fc.constantFrom("", "Advisory", "fail_closed", "advisory ", 0, true, null, [], {}, ["advisory"]).map((value) => ["mode", value] as const),
    fc.constantFrom("/ws", 0, null, {}, [1], [null], [["/ws"]], [{}]).map((value) => ["workspaceRoots", value] as const),
    fc.constantFrom("x", 0, null, {}, [1], [false], [[]]).map((value) => ["credentialAllow", value] as const),
    fc.constantFrom({}, "h", null, [1], ["h:80"], [{ host: "h" }], [{ port: 80 }], [{ host: "", port: 80 }], [{ host: 1, port: 80 }]).map((value) => ["egressAllow", value] as const),
    fc
      .tuple(
        fc.string({ minLength: 1, maxLength: 6 }),
        fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 65536 }), fc.double({ noInteger: true, noNaN: true, min: 1, max: 65535 }), fc.constantFrom("80", null)),
      )
      .map(([host, port]) => ["egressAllow", [{ host, port }]] as const),
    fc.constantFrom("true", 0, 1, null, [], {}).map((value) => ["shellEnabled", value] as const),
    notAnInteger.map((value) => ["startupBudgetMs", value] as const),
    notAnInteger.map((value) => ["toolQueueMs", value] as const),
    fc
      .constantFrom(
        "on",
        0,
        null,
        true,
        [],
        { mode: "on" },
        { mode: null },
        { ttlSeconds: 59 },
        { ttlSeconds: 86401 },
        { ttlSeconds: 1.5 },
        { ttlSeconds: "3600" },
        { extra: 1 },
        { profiles: [] },
        { profiles: { nobody: [] } },
        { profiles: { cursor: "fs.read" } },
        { profiles: { cursor: ["net.egress"] } },
        { profiles: { cursor: ["fs.read", "fs.read"] } },
      )
      .map((value) => ["capabilityTokens", value] as const),
  );
  await assertProperty(
    fc.property(policyArb, bad, (policy, [key, value]) => {
      const error = assertSchemaInvalid(loadError(JSON.stringify({ ...policy, [key]: value })));
      assert.ok(error.detail.startsWith(`/${key}`), `the detail names ${error.detail}, not ${key}`);
    }),
  );
});

void test("QR-07: a relative workspace root is rejected, naming its index and never echoing the value", async () => {
  const relativeRoot = fc.oneof(
    fc.string({ maxLength: 10 }).filter((value) => !isAbsolute(value)),
    fc.stringMatching(/^[a-z0-9./]{1,8}$/).map((tail) => `${SECRET}${tail}`),
  );
  await assertProperty(
    fc.property(policyArb, relativeRoot, fc.nat(), (policy, bad, pick) => {
      const roots = [...policy.workspaceRoots];
      const index = pick % (roots.length + 1);
      roots.splice(index, 0, bad);
      const error = assertSchemaInvalid(loadError(JSON.stringify({ ...policy, workspaceRoots: roots })));
      assert.ok(error.detail.startsWith(`/workspaceRoots/${String(index)}`), error.detail);
      assert.ok(!error.message.includes(SECRET), "the message echoes the root");
    }),
  );
});

void test("QR-07: any file text loads a policy or fails with a RealmError, never a raw exception", async () => {
  const valid = policyArb.map((policy) => textOf(policy, POLICY_KEYS));
  const text = fc.oneof(
    textArb(40),
    fc.jsonValue().map((value) => JSON.stringify(value)),
    valid.chain((whole) => fc.nat({ max: whole.length }).map((cut) => whole.slice(0, cut))),
  );
  await assertProperty(
    fc.property(text, (content) => {
      try {
        const policy = loadPolicyFile(writePolicy(POLICY_DIR, content));
        assert.ok(MODES.includes(policy.mode));
      } catch (error: unknown) {
        assert.ok(error instanceof RealmError, `a raw ${String(error)} escaped the loader`);
      }
    }),
  );
});

void test("QR-07: a policy file at any depth below one of its own roots fails POLICY_DENIED", async () => {
  const dirs = fc.array(fc.constantFrom("a", "b", "c"), { maxLength: 4 });
  await assertProperty(
    fc.property(fc.constantFrom(...ROOTS), dirs, fc.subarray(ROOTS), (root, nested, others) => {
      const dir = join(root, ...nested);
      mkdirSync(dir, { recursive: true });
      const file = writePolicy(dir, JSON.stringify({ workspaceRoots: [...others, root] }));
      assert.throws(
        () => loadPolicyFile(file),
        (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
      );
    }),
  );
});

void test("QR-07: decideMutation allows an active realm only, or any state under advisory with a warning", async () => {
  await assertProperty(
    fc.property(policyArb, fc.constantFrom(...STATES), (policy, state) => {
      const decision = decideMutation(policy, state);
      assert.deepEqual(decideMutation(policy, state), decision);
      if (state === "active") {
        assert.equal(decision.decision, "allow");
      } else if (policy.mode === "fail-closed") {
        assert.ok(decision.decision === "deny");
        assert.ok(["REALM_UNBOUND", "REALM_STOPPING", "REALM_NOT_ACTIVE"].includes(decision.code));
      } else {
        assert.equal(decision.decision, "allow-with-warning");
      }
    }),
  );
});

void test("QR-07: checkExecPolicy accepts every argv form and refuses the shell form exactly when the shell is disabled", async () => {
  const exec: fc.Arbitrary<ExecParams> = fc.oneof(
    fc.array(fc.string(), { maxLength: 4 }).map((argv) => ({ argv })),
    fc.string().map((script) => ({ shell: true as const, script })),
  );
  await assertProperty(
    fc.property(policyArb, exec, (policy, params) => {
      if ("argv" in params || policy.shellEnabled) {
        assert.doesNotThrow(() => {
          checkExecPolicy(policy, params);
        });
        return;
      }
      assert.throws(
        () => {
          checkExecPolicy(policy, params);
        },
        (error: unknown) => error instanceof RealmError && error.code === "SHELL_NOT_ALLOWED",
      );
    }),
  );
});

// decideMutation takes a policy and a state, never a path; the question "is this path inside a
// configured root" is answered by bindWorkspaceUnderPolicy, which is what binds a requested workspace.
const TREE = join(base, "tree");
for (const dir of ["r1/x/y", "r2", "r1-sibling", "outside"]) {
  mkdirSync(join(TREE, dir), { recursive: true });
}
writeFileSync(join(TREE, "file"), "f");
symlinkSync("../outside", join(TREE, "r1", "escape"));
symlinkSync("../r1/x", join(TREE, "outside", "back"));
const PATHS = [
  "", "r1", "r1/x", "r1/x/y", "r2", "r1-sibling", "outside", "r1/escape", "outside/back", "r1/x/..", "r1/x/../../outside",
  "r1//x/", "missing", "file", "r1/\0", "r1/x/y/..", "r1/escape/..", "outside/back/y",
].map((path) => `${TREE}/${path}`);
const CANDIDATES = [...PATHS, "r1", "", ".", "..", "r1/x"];

// A directory's real path, or the errno that made it unusable. Independent of the code under test.
function directoryOf(path: string): { readonly real: string } | { readonly failed: string } {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? { real } : { failed: "ENOTDIR" };
  } catch (error: unknown) {
    return { failed: errnoOf(error) ?? "UNKNOWN" };
  }
}

void test("QR-07: a requested workspace is bound only when it is inside a configured root, and every root must resolve", async () => {
  await assertProperty(
    fc.property(fc.array(fc.constantFrom(...CANDIDATES), { maxLength: 3 }), fc.constantFrom(...CANDIDATES), (roots, requested) => {
      const resolved = roots.map((root) => (isAbsolute(root) ? directoryOf(root) : { failed: "RELATIVE" }));
      const target = isAbsolute(requested) ? directoryOf(requested) : { failed: "RELATIVE" };
      const realRoots = resolved.flatMap((entry) => ("real" in entry ? [entry.real] : []));
      const expected =
        "real" in target &&
        realRoots.length === roots.length &&
        realRoots.some((root) => target.real === root || target.real.startsWith(`${root}/`))
          ? target.real
          : undefined;
      if (expected !== undefined) {
        assert.equal(bindWorkspaceUnderPolicy(roots, requested).realPath, expected);
        return;
      }
      assert.throws(
        () => bindWorkspaceUnderPolicy(roots, requested),
        (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
      );
    }),
  );
});
