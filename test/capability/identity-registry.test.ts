import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { didKeyOf, solanaAddressOf } from "../../src/capability/did-key.js";
import {
  hostIdentityRegistryPathOf,
  pinHostIdentity,
  readHostIdentityRegistry,
  resetHostIdentity,
  type HostIdentityPin,
  type HostIdentityPinRequest,
  type HostIdentityRegistryOptions,
} from "../../src/capability/identity-registry.js";
import { RealmError } from "../../src/core/errors.js";

// The host identity pin registry at rest. Real files in a temporary directory, an injected clock and an
// injected uid; no root needed. The public keys are fixed bytes: only their encodings matter here.

const UID = process.getuid?.() ?? 0;

const KEY_A = Uint8Array.from({ length: 32 }, (_unused, index) => index + 1);
const KEY_B = Uint8Array.from({ length: 32 }, (_unused, index) => 101 + index);

const REQUEST_OMP_A: HostIdentityPinRequest = { host: "omp", address: solanaAddressOf(KEY_A), did: didKeyOf(KEY_A) };
const REQUEST_OMP_B: HostIdentityPinRequest = { host: "omp", address: solanaAddressOf(KEY_B), did: didKeyOf(KEY_B) };
const REQUEST_CLAUDE_B: HostIdentityPinRequest = {
  host: "claude",
  address: solanaAddressOf(KEY_B),
  did: didKeyOf(KEY_B),
};

const PIN_OMP_A: HostIdentityPin = { ...REQUEST_OMP_A, firstSeenAt: 1000 };
const PIN_CLAUDE_B: HostIdentityPin = { ...REQUEST_CLAUDE_B, firstSeenAt: 900 };

function withState(run: (stateDir: string) => void): void {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-identity-registry-")));
  try {
    run(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function clockAt(start: number): { options: HostIdentityRegistryOptions; set: (seconds: number) => void } {
  let now = start;
  return {
    options: { now: () => now },
    set: (seconds) => {
      now = seconds;
    },
  };
}

function isDenied(error: unknown): boolean {
  return error instanceof RealmError && error.code === "POLICY_DENIED" && !("causeCode" in error);
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("the call did not throw");
}

function registryText(pins: readonly HostIdentityPin[]): string {
  return JSON.stringify({ version: 1, pins });
}

// Writes a registry file by hand with the given directory and file modes.
function plant(stateDir: string, content: string, modes: { dir?: number; file?: number } = {}): string {
  const dir = join(stateDir, "capability");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, modes.dir ?? 0o700);
  const file = join(dir, "host-identities.json");
  writeFileSync(file, content);
  chmodSync(file, modes.file ?? 0o600);
  return file;
}

function pinsIn(stateDir: string): HostIdentityPin[] {
  const parsed = JSON.parse(readFileSync(hostIdentityRegistryPathOf(stateDir), "utf8")) as {
    pins: HostIdentityPin[];
  };
  return parsed.pins;
}

void test("an absent directory and an absent file read as absent, and a reset there removes nothing", () => {
  withState((stateDir) => {
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: false });
    assert.equal(resetHostIdentity(stateDir, "omp"), false);
    const dir = join(stateDir, "capability");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: false });
    assert.equal(existsSync(hostIdentityRegistryPathOf(stateDir)), false);
  });
});

void test("the first pin creates a 0700 directory and a 0600 file holding public data only", () => {
  withState((stateDir) => {
    const clock = clockAt(1000);
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clock.options), "pinned");
    assert.equal(statSync(join(stateDir, "capability")).mode & 0o777, 0o700);
    assert.equal(statSync(hostIdentityRegistryPathOf(stateDir)).mode & 0o777, 0o600);
    assert.equal(statSync(hostIdentityRegistryPathOf(stateDir)).uid, UID);
    // The whole file, byte for byte: a host id, two public encodings of one public key, and a timestamp.
    assert.equal(
      readFileSync(hostIdentityRegistryPathOf(stateDir), "utf8"),
      `${JSON.stringify({ version: 1, pins: [PIN_OMP_A] }, null, 2)}\n`,
    );
    assert.deepEqual(readdirSync(join(stateDir, "capability")), ["host-identities.json"], "no temp file is left");
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: true, pins: [PIN_OMP_A] });
  });
});

void test("the same identity again is matched and rewrites nothing, keeping the first-seen second", () => {
  withState((stateDir) => {
    const clock = clockAt(1000);
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clock.options), "pinned");
    const file = hostIdentityRegistryPathOf(stateDir);
    const before = readFileSync(file, "utf8");
    const inode = statSync(file).ino;
    clock.set(2000);
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clock.options), "matched");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(statSync(file).ino, inode, "a matched pin never replaces the file");
    assert.deepEqual(pinsIn(stateDir), [PIN_OMP_A]);
  });
});

void test("a different key for a pinned host refuses and leaves the file byte-identical", () => {
  withState((stateDir) => {
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clockAt(1000).options), "pinned");
    const file = hostIdentityRegistryPathOf(stateDir);
    const before = readFileSync(file, "utf8");
    const inode = statSync(file).ino;
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_OMP_B))));
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(statSync(file).ino, inode);
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: true, pins: [PIN_OMP_A] });
  });
});

void test("pins are kept sorted by host in the file, whatever order hosts first appear in", () => {
  withState((stateDir) => {
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clockAt(1000).options), "pinned");
    assert.equal(pinHostIdentity(stateDir, REQUEST_CLAUDE_B, clockAt(900).options), "pinned");
    assert.deepEqual(
      pinsIn(stateDir).map((pin) => pin.host),
      ["claude", "omp"],
    );
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: true, pins: [PIN_CLAUDE_B, PIN_OMP_A] });
  });
});

void test("a reset removes only the named host, and resetting an unpinned host rewrites nothing", () => {
  withState((stateDir) => {
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clockAt(1000).options), "pinned");
    assert.equal(pinHostIdentity(stateDir, REQUEST_CLAUDE_B, clockAt(900).options), "pinned");
    assert.equal(resetHostIdentity(stateDir, "claude"), true);
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: true, pins: [PIN_OMP_A] });
    const file = hostIdentityRegistryPathOf(stateDir);
    const before = readFileSync(file, "utf8");
    const inode = statSync(file).ino;
    assert.equal(resetHostIdentity(stateDir, "codex"), false);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(statSync(file).ino, inode);
    assert.equal(resetHostIdentity(stateDir, "omp"), true);
    assert.deepEqual(readHostIdentityRegistry(stateDir), { present: true, pins: [] });
    // After a reset the host can pin a new key: that is what the reset is for.
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_B, clockAt(3000).options), "pinned");
    assert.deepEqual(pinsIn(stateDir), [{ ...REQUEST_OMP_B, firstSeenAt: 3000 }]);
  });
});

void test("an address and a did that name different keys refuse, and no file is created", () => {
  withState((stateDir) => {
    const mismatched: HostIdentityPinRequest = { host: "omp", address: REQUEST_OMP_A.address, did: REQUEST_OMP_B.did };
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, mismatched))));
    const swapped: HostIdentityPinRequest = { host: "omp", address: REQUEST_OMP_B.address, did: REQUEST_OMP_A.did };
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, swapped))));
    assert.equal(existsSync(hostIdentityRegistryPathOf(stateDir)), false);
    assert.deepEqual(readHostIdentityRegistry(stateDir, { uid: UID }), { present: false });
  });
});

const BAD_REQUESTS: readonly { name: string; request: HostIdentityPinRequest }[] = [
  { name: "an unknown host", request: { ...REQUEST_OMP_A, host: "not-a-host" } as unknown as HostIdentityPinRequest },
  { name: "an address outside base58", request: { ...REQUEST_OMP_A, address: "0OIl+/=" } },
  { name: "an address that is not 32 bytes", request: { ...REQUEST_OMP_A, address: "1111" } },
  { name: "a did that is not a did:key", request: { ...REQUEST_OMP_A, did: "did:web:example" } },
  { name: "a did:key with a truncated key", request: { ...REQUEST_OMP_A, did: REQUEST_OMP_A.did.slice(0, -2) } },
  { name: "an address that is not a string", request: { ...REQUEST_OMP_A, address: 5 } as unknown as HostIdentityPinRequest },
  { name: "a did that is not a string", request: { ...REQUEST_OMP_A, did: null } as unknown as HostIdentityPinRequest },
];

for (const row of BAD_REQUESTS) {
  void test(`request: ${row.name} refuses with POLICY_DENIED and creates nothing`, () => {
    withState((stateDir) => {
      assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, row.request))));
      assert.equal(existsSync(hostIdentityRegistryPathOf(stateDir)), false);
    });
  });
}

void test("a clock seam that returns a non-integer or negative second refuses and creates nothing", () => {
  withState((stateDir) => {
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_OMP_A, { now: () => 1.5 }))));
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_OMP_A, { now: () => -1 }))));
    assert.equal(existsSync(hostIdentityRegistryPathOf(stateDir)), false);
  });
});

const GUARD_ROWS: readonly { name: string; run: (stateDir: string) => void }[] = [
  { name: "file mode 0644", run: (dir) => plant(dir, registryText([PIN_OMP_A]), { file: 0o644 }) },
  { name: "file mode 0400", run: (dir) => plant(dir, registryText([PIN_OMP_A]), { file: 0o400 }) },
  { name: "file mode 0660", run: (dir) => plant(dir, registryText([PIN_OMP_A]), { file: 0o660 }) },
  { name: "directory mode 0755", run: (dir) => plant(dir, registryText([PIN_OMP_A]), { dir: 0o755 }) },
  { name: "directory mode 0770", run: (dir) => plant(dir, registryText([PIN_OMP_A]), { dir: 0o770 }) },
  {
    name: "a symlink at the file",
    run: (dir) => {
      const target = join(dir, "elsewhere.json");
      writeFileSync(target, registryText([PIN_OMP_A]), { mode: 0o600 });
      mkdirSync(join(dir, "capability"), { mode: 0o700 });
      chmodSync(join(dir, "capability"), 0o700);
      symlinkSync(target, join(dir, "capability", "host-identities.json"));
    },
  },
  {
    name: "a symlink at the directory",
    run: (dir) => {
      const real = join(dir, "real");
      mkdirSync(real, { mode: 0o700 });
      chmodSync(real, 0o700);
      writeFileSync(join(real, "host-identities.json"), registryText([PIN_OMP_A]), { mode: 0o600 });
      symlinkSync(real, join(dir, "capability"));
    },
  },
  {
    name: "a directory where the file belongs",
    run: (dir) => {
      mkdirSync(join(dir, "capability"), { mode: 0o700 });
      chmodSync(join(dir, "capability"), 0o700);
      mkdirSync(join(dir, "capability", "host-identities.json"), { mode: 0o700 });
      chmodSync(join(dir, "capability", "host-identities.json"), 0o700);
    },
  },
  { name: "a file over 64 KiB", run: (dir) => plant(dir, `${registryText([PIN_OMP_A])}${" ".repeat(64 * 1024)}`) },
  { name: "empty file", run: (dir) => plant(dir, "") },
  { name: "malformed JSON", run: (dir) => plant(dir, `{"version":1,"pins":[{"host":"omp"`) },
  { name: "a JSON array", run: (dir) => plant(dir, "[]") },
  { name: "null", run: (dir) => plant(dir, "null") },
  { name: "wrong version", run: (dir) => plant(dir, JSON.stringify({ version: 2, pins: [PIN_OMP_A] })) },
  { name: "version as a string", run: (dir) => plant(dir, JSON.stringify({ version: "1", pins: [PIN_OMP_A] })) },
  { name: "an extra top-level key", run: (dir) => plant(dir, JSON.stringify({ version: 1, pins: [PIN_OMP_A], extra: 1 })) },
  { name: "top-level keys out of order", run: (dir) => plant(dir, `{"pins":[],"version":1}`) },
  { name: "pins not an array", run: (dir) => plant(dir, JSON.stringify({ version: 1, pins: {} })) },
  { name: "a pin that is not an object", run: (dir) => plant(dir, JSON.stringify({ version: 1, pins: ["omp"] })) },
  { name: "an extra pin key", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, note: "x" } as HostIdentityPin])) },
  {
    name: "pin keys out of order",
    run: (dir) =>
      plant(
        dir,
        `{"version":1,"pins":[{"address":"${PIN_OMP_A.address}","host":"omp","did":"${PIN_OMP_A.did}","firstSeenAt":1000}]}`,
      ),
  },
  { name: "an unknown host", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, host: "not-a-host" } as unknown as HostIdentityPin])) },
  { name: "a duplicate host", run: (dir) => plant(dir, registryText([PIN_OMP_A, { ...REQUEST_OMP_B, firstSeenAt: 1001 }])) },
  {
    name: "pins out of host order",
    run: (dir) => plant(dir, registryText([PIN_OMP_A, PIN_CLAUDE_B])),
  },
  {
    name: "an address and a did that name different keys",
    run: (dir) => plant(dir, registryText([{ host: "omp", address: REQUEST_OMP_A.address, did: REQUEST_OMP_B.did, firstSeenAt: 1000 }])),
  },
  { name: "an address outside base58", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, address: "0OIl" }])) },
  { name: "a did that is not a did:key", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, did: "did:web:example" }])) },
  { name: "negative firstSeenAt", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, firstSeenAt: -1 }])) },
  { name: "fractional firstSeenAt", run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, firstSeenAt: 1.5 }])) },
  {
    name: "firstSeenAt as a string",
    run: (dir) => plant(dir, registryText([{ ...PIN_OMP_A, firstSeenAt: "1000" } as unknown as HostIdentityPin])),
  },
];

for (const row of GUARD_ROWS) {
  void test(`guard: ${row.name} refuses with POLICY_DENIED on read, pin and reset`, () => {
    withState((stateDir) => {
      row.run(stateDir);
      assert.ok(isDenied(thrown(() => readHostIdentityRegistry(stateDir))), "read");
      assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_CLAUDE_B))), "pin");
      assert.ok(isDenied(thrown(() => resetHostIdentity(stateDir, "omp"))), "reset");
    });
  });
}

void test("guard: a file or directory owned by another user refuses", () => {
  withState((stateDir) => {
    plant(stateDir, registryText([PIN_OMP_A]));
    assert.ok(isDenied(thrown(() => readHostIdentityRegistry(stateDir, { uid: UID + 1 }))));
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_CLAUDE_B, { uid: UID + 1 }))));
    assert.ok(isDenied(thrown(() => resetHostIdentity(stateDir, "omp", { uid: UID + 1 }))));
    assert.equal(readHostIdentityRegistry(stateDir, { uid: UID }).present, true);
  });
});

void test("guard: a state directory entry that is not a directory refuses", () => {
  withState((stateDir) => {
    writeFileSync(join(stateDir, "capability"), "x");
    assert.ok(isDenied(thrown(() => readHostIdentityRegistry(stateDir))));
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_OMP_A))));
  });
});

void test("a refused pin and a refused reset leave the file byte-identical", () => {
  withState((stateDir) => {
    const file = plant(stateDir, registryText([PIN_OMP_A]), { file: 0o644 });
    const before = readFileSync(file, "utf8");
    assert.ok(isDenied(thrown(() => pinHostIdentity(stateDir, REQUEST_CLAUDE_B))));
    assert.ok(isDenied(thrown(() => resetHostIdentity(stateDir, "omp"))));
    assert.equal(readFileSync(file, "utf8"), before);
  });
});

void test("resetting a host id that does not exist refuses", () => {
  withState((stateDir) => {
    assert.equal(pinHostIdentity(stateDir, REQUEST_OMP_A, clockAt(1000).options), "pinned");
    assert.ok(isDenied(thrown(() => resetHostIdentity(stateDir, "not-a-host" as unknown as HostIdentityPin["host"]))));
    assert.deepEqual(pinsIn(stateDir), [PIN_OMP_A]);
  });
});
