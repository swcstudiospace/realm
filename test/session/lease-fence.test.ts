// The lease fence of the operations the CLI runs itself (FF-S-10): a live lease admits them only under the holder's token.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { LeasePolicy, Policy } from "../../src/contract/validate.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { loadPolicyFile } from "../../src/core/policy.js";
import { LeaseStore } from "../../src/session/lease.js";
import { checkLocalLeaseFence } from "../../src/session/lease-fence.js";

const SESSION = "p0123456789ab";
const LEASES: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };
const NOW = new Date("2026-12-19T10:00:00.000Z");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture() {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-fence-")));
  scratch.push(stateDir);
  const store = new LeaseStore(stateDir, () => NOW);
  const base = loadPolicyFile(join(stateDir, "no-policy.json"));
  const audit: AuditEntryInput[] = [];
  const check = (fence: number | undefined, extra: { readonly policy?: Policy; readonly audit?: (dir: string, entry: AuditEntryInput) => void } = {}): void => {
    checkLocalLeaseFence({
      stateDir,
      sessionId: SESSION,
      fence,
      operation: "checkpoint-restore",
      policyPath: join(stateDir, "no-policy.json"),
      readPolicy: () => extra.policy ?? base,
      store,
      audit:
        extra.audit ??
        ((_dir, entry) => {
          audit.push(entry);
        }),
    });
  };
  return { stateDir, store, base, audit, check };
}

function refusedWith(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

void test("a session that was never leased admits the operation with or without a token", () => {
  const fx = fixture();
  assert.doesNotThrow(() => {
    fx.check(undefined);
  });
  assert.equal(fx.audit.length, 0);
});

void test("a live lease admits the operation only under the holder's current token, and a refusal is audited", () => {
  const fx = fixture();
  const grant = fx.store.acquire(SESSION, "driver-a", LEASES);
  assert.doesNotThrow(() => {
    fx.check(grant.token);
  });
  assert.throws(() => {
    fx.check(undefined);
  }, refusedWith("LEASE_HELD"));
  assert.throws(() => {
    fx.check(grant.token + 1);
  }, refusedWith("LEASE_STALE_TOKEN"));
  assert.deepEqual(
    fx.audit.map((line) => [line.tool, line.outcome, line.path]),
    [
      ["lease.reject", "LEASE_HELD", "tool:checkpoint-restore"],
      ["lease.reject", "LEASE_STALE_TOKEN", "tool:checkpoint-restore"],
    ],
  );
});

void test("a refusal whose audit line cannot be written still refuses, as AUDIT_WRITE_FAILED naming the lease code", () => {
  const fx = fixture();
  fx.store.acquire(SESSION, "driver-a", LEASES);
  assert.throws(
    () => {
      fx.check(undefined, {
        audit: () => {
          throw new Error("disk full");
        },
      });
    },
    (error: unknown) => error instanceof RealmError && error.code === "AUDIT_WRITE_FAILED" && error.causeCode === "LEASE_HELD",
  );
});

void test("with the lease policy off nothing is checked", () => {
  const fx = fixture();
  fx.store.acquire(SESSION, "driver-a", LEASES);
  const off: Policy = { ...fx.base, leases: { ...LEASES, mode: "off" } };
  assert.doesNotThrow(() => {
    fx.check(undefined, { policy: off });
  });
});
