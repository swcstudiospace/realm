// The directory-grant service (Realm for AI Surfaces): the owner's add is the only widening
// act, every refusal grants nothing and is an audit pair, a revoke reverts at once, expiry
// is derived from the clock at every use (a late timer and a daemon restart included), and
// a failed audit write stops the change it would have recorded.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { validate, type DirectoryGrant, type DirectoryGrantCeilingPolicy } from "../../src/contract/validate.js";
import { directoryGrantDigest } from "../../src/core/directory-grants.js";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { DirectoryGrants, startDirectoryGrants, type DirectoryGrantsOptions } from "../../src/daemon/directory-grants.js";
import { consumeOwnerProof, DirectoryGrantStore, writeOwnerProof } from "../../src/session/directory-grant-store.js";
import { controlSocketPath, grantsFileOf } from "../../src/session/paths.js";

const SESSION = "p0123456789ab";
const UID = 4242;
const T0 = Date.parse("2026-12-23T10:00:00.000Z");
const CEILING: DirectoryGrantCeilingPolicy = { maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 86_400 };

interface Scheduled {
  readonly callback: () => void;
  readonly atMs: number;
  live: boolean;
}

interface Harness {
  readonly base: string;
  readonly stateDir: string;
  readonly workspace: string;
  readonly other: string;
  readonly third: string;
  readonly audits: AuditEntryInput[];
  readonly warnings: string[];
  readonly store: DirectoryGrantStore;
  readonly service: DirectoryGrants;
  advance(ms: number): void;
  jump(ms: number): void;
  make(overrides?: Partial<DirectoryGrantsOptions>): DirectoryGrants;
}

function harness(t: TestContext, ceiling: DirectoryGrantCeilingPolicy = CEILING): Harness {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-grants-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const workspace = join(base, "ws");
  const other = join(base, "other");
  const third = join(base, "third");
  for (const dir of [stateDir, workspace, other, third]) {
    mkdirSync(dir, { recursive: true });
  }
  const audits: AuditEntryInput[] = [];
  const warnings: string[] = [];
  const timers: Scheduled[] = [];
  const store = new DirectoryGrantStore(stateDir);
  let nowMs = T0;
  let nextId = 0;
  const parts: Omit<Harness, "service"> = {
    base,
    stateDir,
    workspace,
    other,
    third,
    audits,
    warnings,
    store,
    advance(ms) {
      nowMs += ms;
      for (const entry of [...timers].sort((left, right) => left.atMs - right.atMs)) {
        if (entry.live && entry.atMs <= nowMs) {
          entry.live = false;
          entry.callback();
        }
      }
    },
    jump(ms) {
      nowMs += ms;
    },
    make(overrides = {}) {
      return new DirectoryGrants({
        stateDir,
        ceiling,
        protectedPaths: [stateDir, join(base, "policy.json"), controlSocketPath(stateDir)],
        allowUnrestrictedUnixSockets: false,
        uid: UID,
        clock: () => new Date(nowMs),
        audit: (line) => {
          audits.push(line);
        },
        logger: {
          warn: (event) => {
            warnings.push(event);
          },
        },
        store,
        timer: (callback, delayMs) => {
          const entry: Scheduled = { callback, atMs: nowMs + delayMs, live: true };
          timers.push(entry);
          return () => {
            entry.live = false;
          };
        },
        newId: () => {
          nextId += 1;
          // The counter leads, so the ids differ inside the 8 characters a path names a grant by.
          return `dg-${String(nextId).padStart(5, "0")}0000000`;
        },
        correlationId: () => `corr-${String(audits.length)}`,
        ...overrides,
      });
    },
  };
  return { ...parts, service: parts.make() };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
  throw new Error("expected a refusal");
}

function add(h: Harness, path: string, extra: { scope?: string; lifetime?: { kind: "session" } | { kind: "standing" } | { kind: "ttl"; ttlSeconds: number } } = {}): DirectoryGrant {
  return h.service.add(SESSION, h.workspace, { path, reason: "cross-repo work", ...extra });
}

void test("add grants one directory, pinned and canonical, with the audit pair carrying its digest", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  const pinned = bindRoot(h.other);
  assert.equal(record.path, pinned.realPath);
  assert.equal(record.dev, pinned.dev);
  assert.equal(record.ino, pinned.ino);
  assert.equal(record.scope, "read-only", "the default scope is read-only");
  assert.deepEqual(record.lifetime, { kind: "session", expiresAt: T0 + 86_400_000 });
  assert.equal(record.grantorUid, UID);
  assert.equal(record.state, "active");
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), [record]);
  assert.deepEqual(h.store.load(SESSION), [record]);
  assert.deepEqual(
    h.audits.map((line) => [line.tool, line.phase, line.outcome]),
    [
      ["grant-dir.grant.begin", "admission", "ok"],
      ["grant-dir.grant.end", "result", "ok"],
    ],
  );
  const firstLine = h.audits[0];
  assert.ok(firstLine !== undefined);
  assert.equal(firstLine.sha256, directoryGrantDigest(record));
  assert.match(firstLine.path ?? "", new RegExp(`^${record.id} `));
});

void test("add refuses the protected lattice, a duplicate, the ceiling, a standing grant the policy forbids, and a TTL past the cap — and grants nothing", (t) => {
  const h = harness(t);
  // The workspace itself and a path inside it are not refusals (they dedupe at use), so
  // only the protected-lattice cases run here, each named by its assertion.
  assert.equal(codeOf(() => add(h, h.stateDir)), "POLICY_DENIED");
  assert.equal(codeOf(() => add(h, join(h.stateDir, "run"))), "POLICY_DENIED");
  assert.equal(codeOf(() => add(h, h.base)), "POLICY_DENIED");
  assert.deepEqual(h.store.load(SESSION), [], "a refused add writes no record");
  assert.equal(codeOf(() => add(h, h.other, { lifetime: { kind: "standing" } })), "POLICY_DENIED");
  assert.equal(codeOf(() => add(h, h.other, { lifetime: { kind: "ttl", ttlSeconds: 86_401 } })), "POLICY_DENIED");
  assert.deepEqual(h.store.load(SESSION), []);
  add(h, h.other);
  assert.equal(codeOf(() => add(h, h.other)), "POLICY_DENIED", "a duplicate active grant for one directory is refused");
  assert.equal(h.store.load(SESSION).length, 1);
  // Every refusal is an audit pair whose end line carries the refusal code.
  const ends = h.audits.filter((line) => line.phase === "result");
  assert.ok(ends.some((line) => line.tool === "grant-dir.grant.end" && line.outcome === "POLICY_DENIED"));
});

void test("an id whose first 8 characters another grant already has is drawn again", (t) => {
  const h = harness(t);
  const ids = ["dg-aaaaa1111111", "dg-aaaaa2222222", "dg-bbbbb3333333"];
  const service = h.make({ newId: () => ids.shift() ?? "" });
  const first = service.add(SESSION, h.workspace, { path: h.other, reason: "r" });
  const second = service.add(SESSION, h.workspace, { path: h.third, reason: "r" });
  assert.deepEqual([first.id, second.id], ["dg-aaaaa1111111", "dg-bbbbb3333333"]);
});

void test("an injected newId that always collides fails bounded instead of spinning", (t) => {
  const h = harness(t);
  const service = h.make({ newId: () => "dg-aaaaa1111111" });
  service.add(SESSION, h.workspace, { path: h.other, reason: "r" });
  assert.equal(codeOf(() => service.add(SESSION, h.workspace, { path: h.third, reason: "r" })), "INTERNAL_ERROR");
});

void test("the ceiling count refuses the grant past maxGrantsPerSession", (t) => {
  const h = harness(t, { maxGrantsPerSession: 1, standingAllowed: false, maxTtlSeconds: 86_400 });
  add(h, h.other);
  assert.equal(codeOf(() => add(h, h.third)), "POLICY_DENIED");
  assert.equal(h.service.status(SESSION).active, 1);
});

void test("a failed audit begin stops the grant; a failed audit end reverts it", (t) => {
  const h = harness(t);
  const beginFails = h.make({
    audit: () => {
      throw new Error("audit down");
    },
  });
  assert.throws(() => beginFails.add(SESSION, h.workspace, { path: h.other, reason: "r" }));
  assert.deepEqual(h.store.load(SESSION), []);
  let calls = 0;
  const endFails = h.make({
    audit: () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("audit down");
      }
    },
  });
  assert.throws(() => endFails.add(SESSION, h.workspace, { path: h.other, reason: "r" }));
  assert.deepEqual(h.store.load(SESSION), [], "the end-line failure puts the previous list back");
  assert.deepEqual(endFails.activeFor(SESSION, h.workspace), []);
});

void test("revoke ends a grant at once, is an audit pair, and a second revoke refuses", (t) => {
  const h = harness(t);
  const record = add(h, h.other, { scope: "read-write" });
  const revoked = h.service.revoke(SESSION, record.id);
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.revokedByUid, UID);
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), [], "the grant stops applying on the same call");
  assert.equal(codeOf(() => h.service.revoke(SESSION, record.id)), "POLICY_DENIED");
  assert.equal(codeOf(() => h.service.revoke(SESSION, "dg-ffffffffffff")), "SCHEMA_INVALID");
  assert.ok(h.audits.some((line) => line.tool === "grant-dir.revoke.end" && line.outcome === "ok"));
});

void test("expiry is derived from the clock at every use, recorded by the sweep, and survives a restart unresurrected", (t) => {
  const h = harness(t);
  const record = add(h, h.other, { lifetime: { kind: "ttl", ttlSeconds: 60 } });
  assert.equal(h.service.activeFor(SESSION, h.workspace).length, 1);
  h.jump(61_000);
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), [], "a late timer never lets an expired grant apply");
  assert.equal(h.store.load(SESSION)[0]?.state, "active", "the stored record is untouched until the sweep records the expiry");
  h.service.sweep(SESSION);
  assert.equal(h.store.load(SESSION)[0]?.state, "expired");
  assert.ok(h.audits.some((line) => line.tool === "grant-dir.expire.end" && line.outcome === "ok"));
  // A fresh service over the same store (a daemon restart) restores without resurrecting.
  const restarted = h.make();
  restarted.restore();
  assert.deepEqual(restarted.activeFor(SESSION, h.workspace), []);
  assert.equal(record.state, "active", "the record the caller holds is the stored past; status is derived, never stored stale");
});

void test("the expiry timer records the expiry when it fires", (t) => {
  const h = harness(t);
  add(h, h.other, { lifetime: { kind: "ttl", ttlSeconds: 60 } });
  h.advance(61_000);
  assert.equal(h.store.load(SESSION)[0]?.state, "expired");
});

void test("an unreadable store widens nothing and is logged; a mutating call on it fails closed", (t) => {
  const h = harness(t);
  add(h, h.other);
  writeFileSync(grantsFileOf(h.stateDir, SESSION), "not json");
  const fresh = h.make();
  assert.deepEqual(fresh.activeFor(SESSION, h.workspace), []);
  assert.ok(h.warnings.includes("directory-grants.store_unreadable"));
  assert.equal(codeOf(() => fresh.add(SESSION, h.workspace, { path: h.third, reason: "r" })), "SCHEMA_INVALID");
});

void test("a failed undo write is contained and logged, and never masks the audit failure", (t) => {
  const h = harness(t);
  add(h, h.other);
  let calls = 0;
  const service = h.make({
    audit: () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("audit down");
      }
    },
  });
  const originalSave = h.store.save.bind(h.store);
  let saveCalls = 0;
  h.store.save = (sessionId: string, records: readonly DirectoryGrant[]): void => {
    saveCalls += 1;
    if (saveCalls === 2) {
      throw new Error("disk down");
    }
    originalSave(sessionId, records);
  };
  assert.throws(
    () => service.add(SESSION, h.workspace, { path: h.third, reason: "r" }),
    (error: unknown) => error instanceof Error && error.message === "audit down",
  );
  t.after(() => {
    h.store.save = originalSave;
  });
  assert.ok(h.warnings.includes("directory-grants.undo_failed"), "the undo failure is logged");
  assert.deepEqual(
    service.activeFor(SESSION, h.workspace).map((record) => record.path),
    [h.other],
    "the refused grant is not live although disk still holds it",
  );
  const restarted = h.make({ store: new DirectoryGrantStore(h.stateDir) });
  restarted.restore();
  assert.deepEqual(
    restarted.activeFor(SESSION, h.workspace).map((record) => record.path),
    [h.other],
    "a restart does not bring the refused grant back",
  );
});

void test("a revocation whose write replaces the file and then fails still ends the grant in memory", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  const originalSave = h.store.save.bind(h.store);
  h.store.save = (sessionId: string, records: readonly DirectoryGrant[]): void => {
    originalSave(sessionId, records);
    throw new Error("directory not synced");
  };
  t.after(() => {
    h.store.save = originalSave;
  });
  assert.throws(() => h.service.revoke(SESSION, record.id), (error: unknown) => error instanceof Error && error.message === "directory not synced");
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), []);
});

void test("a revocation whose write fails before the file is replaced leaves the grant live, and a retry ends it", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  const originalSave = h.store.save.bind(h.store);
  h.store.save = (): void => {
    throw new Error("disk full");
  };
  t.after(() => {
    h.store.save = originalSave;
  });
  assert.throws(() => h.service.revoke(SESSION, record.id), (error: unknown) => error instanceof Error && error.message === "disk full");
  assert.deepEqual(
    h.service.activeFor(SESSION, h.workspace).map((entry) => entry.id),
    [record.id],
  );
  h.store.save = originalSave;
  h.service.revoke(SESSION, record.id);
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), []);
});

void test("a TTL above the ceiling is refused with its audit pair", (t) => {
  const h = harness(t);
  assert.equal(codeOf(() => add(h, h.other, { lifetime: { kind: "ttl", ttlSeconds: 86_401 } })), "POLICY_DENIED");
  assert.deepEqual(
    h.audits.map((line) => [line.tool, line.outcome]),
    [
      ["grant-dir.grant.begin", "ok"],
      ["grant-dir.grant.end", "POLICY_DENIED"],
    ],
  );
});

void test("a grant left active on disk by a failed write and a failed undo is shown, so the owner can revoke it", (t) => {
  const h = harness(t);
  const originalSave = h.store.save.bind(h.store);
  let saves = 0;
  h.store.save = (sessionId: string, records: readonly DirectoryGrant[]): void => {
    saves += 1;
    // The expired form is written, the activating write lands and then fails, and the undo write fails.
    if (saves === 2) {
      originalSave(sessionId, records);
      throw new Error("directory not synced");
    }
    if (saves > 2) {
      throw new Error("disk full");
    }
    originalSave(sessionId, records);
  };
  t.after(() => {
    h.store.save = originalSave;
  });
  assert.throws(() => add(h, h.other), (error: unknown) => error instanceof Error && error.message === "directory not synced");
  h.store.save = originalSave;
  assert.deepEqual(
    h.service.list(SESSION).map((record) => [record.path, record.state]),
    [[h.other, "active"]],
  );
});

void test("a grant whose activating write fails is not granted, and a second end line says so", (t) => {
  const h = harness(t);
  const originalSave = h.store.save.bind(h.store);
  let saveCalls = 0;
  h.store.save = (sessionId: string, records: readonly DirectoryGrant[]): void => {
    saveCalls += 1;
    originalSave(sessionId, records);
    if (saveCalls === 2) {
      // The file was replaced, but the directory flush failed.
      throw new RealmError("WRITE_NOT_ATOMIC");
    }
  };
  assert.equal(codeOf(() => add(h, h.other)), "WRITE_NOT_ATOMIC");
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), []);
  assert.deepEqual(h.make({ store: new DirectoryGrantStore(h.stateDir) }).activeFor(SESSION, h.workspace), []);
  assert.deepEqual(
    h.audits.map((line) => line.outcome),
    ["ok", "ok", "WRITE_NOT_ATOMIC"],
  );
});

void test("a revocation whose audit end and undo both fail stays revoked in memory", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  let calls = 0;
  const service = h.make({
    audit: () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("audit down");
      }
    },
  });
  const originalSave = h.store.save.bind(h.store);
  let saveCalls = 0;
  h.store.save = (sessionId: string, records: readonly DirectoryGrant[]): void => {
    saveCalls += 1;
    if (saveCalls === 2) {
      throw new Error("disk down");
    }
    originalSave(sessionId, records);
  };
  assert.throws(() => service.revoke(SESSION, record.id));
  assert.deepEqual(service.activeFor(SESSION, h.workspace), []);
});

void test("a session grant stops applying maxTtlSeconds after the grant, and one stored without an expiry never applies", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  h.jump(86_400_000);
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), []);
  h.store.save(SESSION, [{ ...record, lifetime: { kind: "session" } }]);
  const restarted = h.make();
  assert.deepEqual(restarted.activeFor(SESSION, h.workspace), []);
  assert.equal(restarted.list(SESSION)[0]?.state, "expired");
});

void test("retiring a session's grants ends the session-lifetime ones only, audited", (t) => {
  const h = harness(t);
  add(h, h.other);
  const ttl = add(h, h.third, { lifetime: { kind: "ttl", ttlSeconds: 60 } });
  h.service.retireSessionGrants(SESSION);
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), [ttl]);
  assert.deepEqual(
    h.store.load(SESSION).map((record) => record.state),
    ["expired", "active"],
  );
  assert.ok(h.audits.some((line) => line.tool === "grant-dir.expire.end" && line.outcome === "ok"));
});

void test("a path inside or containing an active grant is refused", (t) => {
  const h = harness(t);
  const inner = join(h.other, "sub");
  mkdirSync(inner);
  const first = add(h, inner);
  assert.equal(codeOf(() => add(h, h.other, { scope: "read-write" })), "POLICY_DENIED");
  h.service.revoke(SESSION, first.id);
  add(h, h.other, { scope: "read-write" });
  assert.equal(codeOf(() => add(h, inner)), "POLICY_DENIED");
});

void test("a stored overlap is narrowed to read-only for the tool router", (t) => {
  const h = harness(t);
  const outer = add(h, h.other, { scope: "read-write" });
  h.store.save(SESSION, [outer, { ...outer, id: "dg-ffffffffffff", path: join(h.other, "sub"), scope: "read-only" }]);
  assert.deepEqual(
    h.make().activeFor(SESSION, h.workspace).map((record) => record.scope),
    ["read-only", "read-only"],
  );
});

void test("a policy that allows unrestricted unix sockets refuses add, keeps list, and takes a revoke only with an owner proof", (t) => {
  const h = harness(t);
  const record = add(h, h.other);
  const policy = validate("policy", { allowUnrestrictedUnixSockets: true });
  assert.ok(policy.ok);
  const service = startDirectoryGrants({
    stateDir: h.stateDir,
    policy: policy.value,
    policyPath: join(h.base, "policy.json"),
    clock: () => new Date(T0),
    logger: { warn: () => undefined },
    env: { HOME: join(h.base, "home") },
  });
  t.after(() => {
    service.dispose();
  });
  assert.equal(codeOf(() => service.add(SESSION, h.workspace, { path: h.third, reason: "r" })), "POLICY_DENIED");
  assert.equal(service.list(SESSION).length, 1);
  assert.equal(codeOf(() => service.revoke(SESSION, record.id)), "POLICY_DENIED");
  assert.equal(service.activeFor(SESSION, h.workspace).length, 1);
  // A revoke with the proof an unconfined CLI writes is taken, once.
  const proof = writeOwnerProof(h.stateDir);
  assert.equal(codeOf(() => service.revoke(SESSION, record.id, "0".repeat(32))), "POLICY_DENIED");
  assert.equal(service.revoke(SESSION, record.id, proof).state, "revoked");
  assert.equal(consumeOwnerProof(h.stateDir, proof), false, "the proof is single use");
  assert.equal(consumeOwnerProof(h.stateDir, "../owner.key"), false);
});

void test("a TTL longer than one timer can hold is armed in steps and expires only at its instant", (t) => {
  const h = harness(t, { maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 2_592_000 });
  const timers: { readonly callback: () => void; readonly delayMs: number }[] = [];
  const service = h.make({
    timer: (callback, delayMs) => {
      timers.push({ callback, delayMs });
      return () => undefined;
    },
  });
  service.add(SESSION, h.workspace, { path: h.other, reason: "r", lifetime: { kind: "ttl", ttlSeconds: 2_592_000 } });
  const [first] = timers;
  assert.ok(first !== undefined);
  assert.equal(first.delayMs, 2_147_483_647);
  h.jump(first.delayMs);
  first.callback();
  assert.equal(h.store.load(SESSION)[0]?.state, "active");
  const [, second] = timers;
  assert.ok(second !== undefined);
  assert.equal(second.delayMs, 2_592_000_000 - 2_147_483_647);
  h.jump(second.delayMs);
  second.callback();
  assert.equal(h.store.load(SESSION)[0]?.state, "expired");
});

void test("activeFor excludes a stored grant inside the protected lattice, though list still reports it", (t) => {
  const h = harness(t);
  add(h, h.other);
  const filtered = h.make({ protectedPaths: [h.other] });
  assert.deepEqual(filtered.activeFor(SESSION, h.workspace), []);
  assert.equal(filtered.list(SESSION).length, 1);
});

void test("a protected path behind a symlink refuses add and use by its real path, even when the link appears later", (t) => {
  const h = harness(t);
  const inner = join(h.other, "inner");
  mkdirSync(inner);
  const alias = join(h.base, "alias");
  const service = h.make({ protectedPaths: [join(alias, "inner")] });
  const record = service.add(SESSION, h.workspace, { path: inner, reason: "r" });
  assert.deepEqual(service.activeFor(SESSION, h.workspace), [record]);
  symlinkSync(h.other, alias);
  assert.deepEqual(service.activeFor(SESSION, h.workspace), []);
  service.revoke(SESSION, record.id);
  assert.equal(codeOf(() => service.add(SESSION, h.workspace, { path: inner, reason: "r" })), "POLICY_DENIED");
});

void test("list and status report the ceiling and the counts that hold now", (t) => {
  const h = harness(t);
  add(h, h.other);
  const record = add(h, h.third, { lifetime: { kind: "ttl", ttlSeconds: 30 } });
  h.service.revoke(SESSION, record.id);
  const status = h.service.status(SESSION);
  assert.deepEqual(status, { maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 86_400, active: 1, finished: 1 });
  assert.equal(h.service.list(SESSION).length, 2);
});

void test("the tool router gets no grant that lies inside the workspace root or contains it", (t) => {
  const h = harness(t);
  const inside = join(h.workspace, ".git");
  mkdirSync(inside);
  const record = add(h, inside, { scope: "read-write" });
  assert.deepEqual(h.service.activeFor(SESSION, h.workspace), []);
  h.store.save(SESSION, [{ ...record, path: h.base }]);
  assert.deepEqual(h.make().activeFor(SESSION, h.workspace), []);
});

void test("the configured secret and sandbox state roots can be neither granted nor used", (t) => {
  const h = harness(t);
  const policy = validate("policy", {});
  assert.ok(policy.ok);
  const service = startDirectoryGrants({
    stateDir: h.stateDir,
    policy: policy.value,
    policyPath: join(h.base, "policy.json"),
    clock: () => new Date(T0),
    logger: { warn: () => undefined },
    env: { HOME: join(h.base, "home") },
    secretRoot: h.other,
    sandboxStateRoot: h.third,
  });
  t.after(() => {
    service.dispose();
  });
  assert.equal(codeOf(() => service.add(SESSION, h.workspace, { path: h.other, reason: "r" })), "POLICY_DENIED");
  assert.equal(codeOf(() => service.add(SESSION, h.workspace, { path: h.third, reason: "r" })), "POLICY_DENIED");
});

void test("a missing owner key admits nobody", (t) => {
  const h = harness(t);
  assert.equal(h.service.isOwnerKey("0".repeat(64)), false);
  assert.deepEqual(h.warnings, ["directory-grants.owner_key_unreadable"]);
});
