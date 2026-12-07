import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { didKeyOf, solanaAddressOf, verifyEd25519Signature } from "../../src/capability/did-key.js";
import {
  createHostIdentityFile,
  defaultHostIdentityPath,
  ephemeralHostIdentity,
  loadHostIdentityFile,
  type HostIdentity,
} from "../../src/capability/host-identity.js";
import { signerFromSeed } from "../../src/capability/token-v2.js";
import { RealmError } from "../../src/core/errors.js";
import type { HostId } from "../../src/host/types.js";

// The host identity key at rest: real files in a temporary directory and an injected seed source, so the key
// a create writes is known to the test and every refusal is reproducible.

const SEED = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1));
const OTHER_SEED = Buffer.from(Array.from({ length: 32 }, (_, index) => 200 - index));

function seedSource(seed: Buffer): (size: number) => Buffer {
  return (size: number): Buffer => Buffer.from(seed.subarray(0, size));
}

function withRoot(run: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-host-identity-")));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function isDenied(error: unknown): boolean {
  return error instanceof RealmError && error.code === "POLICY_DENIED" && !("causeCode" in error);
}

function isSchemaInvalid(error: unknown): boolean {
  return error instanceof RealmError && error.code === "SCHEMA_INVALID" && !("causeCode" in error);
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

// The identity's public face, recomputed from its public key alone.
function assertAgrees(identity: HostIdentity): void {
  assert.equal(identity.address, solanaAddressOf(identity.publicKey));
  assert.equal(identity.did, didKeyOf(identity.publicKey));
  const message = Buffer.from("realm host identity", "utf8");
  assert.equal(verifyEd25519Signature(identity.publicKey, message, identity.sign(message)), true);
}

void test("the default path honours an absolute XDG base, else HOME/.config, per host", () => {
  assert.equal(
    defaultHostIdentityPath({ XDG_CONFIG_HOME: "/cfg", HOME: "/home/u" }, "claude"),
    join("/cfg", "realm", "host-keys", "claude.json"),
  );
  assert.equal(
    defaultHostIdentityPath({ HOME: "/home/u" }, "omp"),
    join("/home/u", ".config", "realm", "host-keys", "omp.json"),
  );
  // A relative XDG value is ignored, as the XDG spec requires.
  assert.equal(
    defaultHostIdentityPath({ XDG_CONFIG_HOME: "relative/cfg", HOME: "/home/u" }, "omp"),
    join("/home/u", ".config", "realm", "host-keys", "omp.json"),
  );
});

void test("the default path refuses an unknown host and a base that never becomes absolute", () => {
  assert.throws(() => defaultHostIdentityPath({ HOME: "/home/u" }, "no-such-host" as HostId), isSchemaInvalid);
  assert.throws(() => defaultHostIdentityPath({ HOME: "/home/u" }, "../escape" as HostId), isSchemaInvalid);
  assert.throws(() => defaultHostIdentityPath({}, "omp"), isSchemaInvalid);
  assert.throws(() => defaultHostIdentityPath({ HOME: "relative/home" }, "omp"), isSchemaInvalid);
  assert.throws(() => defaultHostIdentityPath({ XDG_CONFIG_HOME: "relative/cfg" }, "omp"), isSchemaInvalid);
});

void test("create writes a 0600 Solana keypair below a 0700 leaf and returns its identity", () => {
  withRoot((root) => {
    const path = join(root, "realm", "host-keys", "claude.json");
    const identity = createHostIdentityFile(path, { randomBytes: seedSource(SEED) });

    assertAgrees(identity);
    assert.deepEqual(Buffer.from(identity.publicKey), Buffer.from(signerFromSeed(SEED).publicKey));
    assert.equal(modeOf(join(root, "realm", "host-keys")), 0o700);
    assert.equal(modeOf(path), 0o600);

    const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
    assert.ok(Array.isArray(stored));
    assert.equal(stored.length, 64);
    assert.deepEqual(Buffer.from(stored.slice(0, 32)), SEED);
    assert.deepEqual(Buffer.from(stored.slice(32)), Buffer.from(identity.publicKey));
  });
});

void test("load returns the identity create wrote, and it still signs", () => {
  withRoot((root) => {
    const path = join(root, "host-keys", "cursor.json");
    const created = createHostIdentityFile(path, { randomBytes: seedSource(SEED) });
    const loaded = loadHostIdentityFile(path);
    assert.equal(loaded.address, created.address);
    assert.equal(loaded.did, created.did);
    assert.deepEqual(loaded.publicKey, created.publicKey);
    assertAgrees(loaded);
  });
});

void test("create refuses a pre-existing target and leaves it untouched", () => {
  withRoot((root) => {
    const path = join(root, "host-keys", "claude.json");
    createHostIdentityFile(path, { randomBytes: seedSource(SEED) });
    const before = readFileSync(path);
    assert.throws(() => createHostIdentityFile(path, { randomBytes: seedSource(OTHER_SEED) }), isDenied);
    assert.deepEqual(readFileSync(path), before);
  });
});

void test("create and load refuse a symlink at the target, and load refuses a symlink leaf", () => {
  withRoot((root) => {
    const realDir = join(root, "real");
    mkdirSync(realDir, { mode: 0o700 });
    chmodSync(realDir, 0o700);
    const real = join(realDir, "key.json");
    createHostIdentityFile(real, { randomBytes: seedSource(SEED) });

    const leaf = join(root, "leaf");
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(leaf, 0o700);
    const linked = join(leaf, "claude.json");
    symlinkSync(real, linked);
    assert.throws(() => loadHostIdentityFile(linked), isDenied);
    assert.throws(() => createHostIdentityFile(linked, { randomBytes: seedSource(OTHER_SEED) }), isDenied);

    const linkedLeaf = join(root, "linked-leaf");
    symlinkSync(realDir, linkedLeaf);
    assert.throws(() => loadHostIdentityFile(join(linkedLeaf, "key.json")), isDenied);
  });
});

void test("load refuses a group- or other-readable file and a leaf that is not 0700", () => {
  withRoot((root) => {
    const leaf = join(root, "host-keys");
    const path = join(leaf, "claude.json");
    createHostIdentityFile(path, { randomBytes: seedSource(SEED) });

    chmodSync(path, 0o640);
    assert.throws(() => loadHostIdentityFile(path), isDenied);
    chmodSync(path, 0o604);
    assert.throws(() => loadHostIdentityFile(path), isDenied);
    chmodSync(path, 0o600);
    assertAgrees(loadHostIdentityFile(path));

    chmodSync(leaf, 0o750);
    assert.throws(() => loadHostIdentityFile(path), isDenied);
  });
});

void test("load refuses a public half that is not the seed's public key", () => {
  withRoot((root) => {
    const path = join(root, "host-keys", "claude.json");
    createHostIdentityFile(path, { randomBytes: seedSource(SEED) });
    const stored = JSON.parse(readFileSync(path, "utf8")) as number[];
    const otherPublic = signerFromSeed(OTHER_SEED).publicKey;
    writeFileSync(path, JSON.stringify([...stored.slice(0, 32), ...otherPublic]));
    chmodSync(path, 0o600);
    assert.throws(() => loadHostIdentityFile(path), isDenied);
  });
});

void test("load refuses malformed keypair content and an absent file", () => {
  withRoot((root) => {
    const leaf = join(root, "host-keys");
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(leaf, 0o700);
    const path = join(leaf, "claude.json");
    assert.throws(() => loadHostIdentityFile(path), isDenied);

    for (const content of [
      "not json",
      JSON.stringify({ seed: [...SEED] }),
      JSON.stringify([...SEED]),
      JSON.stringify(Array.from({ length: 65 }, () => 1)),
      JSON.stringify([...Array.from({ length: 63 }, () => 1), 256]),
      JSON.stringify([...Array.from({ length: 63 }, () => 1), "1"]),
      JSON.stringify([...Array.from({ length: 63 }, () => 1), 1.5]),
    ]) {
      writeFileSync(path, content);
      chmodSync(path, 0o600);
      assert.throws(() => loadHostIdentityFile(path), isDenied);
    }
  });
});

void test("relative paths are SCHEMA_INVALID for create and load", () => {
  assert.throws(() => loadHostIdentityFile("host-keys/claude.json"), isSchemaInvalid);
  assert.throws(() => createHostIdentityFile("claude.json", { randomBytes: seedSource(SEED) }), isSchemaInvalid);
});

void test("an ephemeral identity signs, agrees with did-key, and needs no file", () => {
  const identity = ephemeralHostIdentity(seedSource(SEED));
  assertAgrees(identity);
  assert.deepEqual(identity.publicKey, signerFromSeed(SEED).publicKey);
  assert.notEqual(ephemeralHostIdentity(seedSource(OTHER_SEED)).address, identity.address);
  assertAgrees(ephemeralHostIdentity());
});

void test("no seed bytes appear in an identity's inspected or serialized form", () => {
  const identity = ephemeralHostIdentity(seedSource(SEED));
  const seedText = [...SEED].join(",");
  assert.equal(inspect(identity).includes(seedText), false);
  assert.equal(JSON.stringify(identity).includes(seedText), false);
  assert.deepEqual(Object.keys(identity).sort(), ["address", "did", "publicKey", "sign"]);
});
