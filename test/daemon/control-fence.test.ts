// The fence and the capability gate on the mutating control methods that are not tool frames (FF-L-4, FF-C-3): a phase switch, a
// boundary snapshot and a clean room are admitted only under the lease holder's fencing token, a presented capability token must
// verify, and every admitted call leaves one audit line that names the verified principal. The lease service and the gate are
// scripted; the real fence decision is covered by lease-service.test.ts and the real gate by the capability tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { requiredCapability } from "../../src/capability/admit.js";
import type { CapabilityGate, CapabilityVerdict } from "../../src/capability/gate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import { createControlAdmission, type ControlAdmissionDeps } from "../../src/daemon/control-fence.js";
import type { FenceGuardInput } from "../../src/daemon/lease-service.js";
import type { AuditEntryInput } from "../../src/audit/log.js";

const SESSION = "p0123456789ab";

interface Rig {
  readonly deps: ControlAdmissionDeps;
  readonly guarded: FenceGuardInput[];
  readonly checked: { readonly tool: unknown; readonly token: unknown; readonly sessionId: string }[];
  readonly lines: AuditEntryInput[];
}

function rig(options: { readonly refuse?: ErrorCode; readonly verdict?: CapabilityVerdict | "absent"; readonly auditFails?: boolean } = {}): Rig {
  const guarded: FenceGuardInput[] = [];
  const checked: Rig["checked"][number][] = [];
  const lines: AuditEntryInput[] = [];
  const gate: Pick<CapabilityGate, "check"> = {
    check: (input) => {
      checked.push(input);
      return options.verdict === undefined || options.verdict === "absent" ? { ok: true, principal: { host: "omp", kid: "k1abc" } } : options.verdict;
    },
  };
  const deps: ControlAdmissionDeps = {
    stateDir: "/unused",
    leases: {
      guard: (input) => {
        guarded.push(input);
        if (options.refuse !== undefined) {
          throw makeRealmError(options.refuse);
        }
        return undefined;
      },
    },
    gate: options.verdict === "absent" ? undefined : gate,
    audit: (_dir, entry) => {
      if (options.auditFails === true) {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      lines.push(entry);
    },
  };
  return { deps, guarded, checked, lines };
}

function codeOf(work: () => unknown): ErrorCode | undefined {
  try {
    work();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a typed catalogue error");
    return error.code;
  }
  return undefined;
}

void test("FF-C-3: reading the egress phase is not a mutation: no fence, no gate, no audit line", () => {
  const r = rig();
  createControlAdmission(r.deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {} } });
  assert.equal(r.guarded.length, 0);
  assert.equal(r.checked.length, 0);
  assert.equal(r.lines.length, 0);
});

void test("FF-C-3: a phase switch is fenced as a destructive call, carries the presented fence, and leaves one control audit line", () => {
  const r = rig();
  createControlAdmission(r.deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {}, phase: "build", fence: 7 } });
  assert.equal(r.guarded.length, 1);
  assert.equal(r.guarded[0]?.sessionId, SESSION);
  assert.equal(r.guarded[0].fence, 7);
  assert.equal(requiredCapability(r.guarded[0].tool), "fs.destructive");
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0]?.tool, "control.egress-phase");
  assert.equal(r.lines[0].outcome, "ok");
  assert.equal(r.lines[0].host, undefined, "no token, no verified principal");
});

void test("FF-L-4: snapshot-boundary and verify-clean stand for the capabilities they use at the fence", () => {
  const r = rig();
  const admission = createControlAdmission(r.deps);
  admission.admit({ method: "snapshot-boundary", sessionId: SESSION, params: { phase: "p" } });
  admission.admit({ method: "verify-clean", sessionId: SESSION, params: { source: {}, argv: ["x"], fence: 2 } });
  assert.deepEqual(r.guarded.map((input) => requiredCapability(input.tool)), ["fs.destructive", "exec.argv"]);
  assert.deepEqual(r.guarded.map((input) => input.fence), [undefined, 2], "an absent fence is presented as absent, never invented");
  assert.deepEqual(r.lines.map((line) => line.tool), ["control.snapshot-boundary", "control.verify-clean"]);
});

void test("FF-L-4: a fence refusal stops the call before it is audited as admitted", () => {
  for (const code of ["LEASE_HELD", "LEASE_STALE_TOKEN", "SESSION_FENCED", "LEASE_STORE_FAILED"] as const) {
    const r = rig({ refuse: code });
    assert.equal(codeOf(() => { createControlAdmission(r.deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {}, phase: "build" } }); }), code);
    assert.equal(r.lines.length, 0, code);
  }
});

void test("FF-C-3: a presented capability token is verified against the stand-in tool, and its principal reaches the fence and the audit line", () => {
  const r = rig();
  createControlAdmission(r.deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {}, phase: "build", token: "rcap1.abc" } });
  assert.equal(r.checked.length, 1);
  assert.equal(r.checked[0]?.token, "rcap1.abc");
  assert.equal(r.checked[0].sessionId, SESSION);
  assert.equal(requiredCapability(r.checked[0].tool), "fs.destructive", "the token must carry the capability the call needs");
  assert.deepEqual(r.guarded[0]?.principal, { host: "omp", kid: "k1abc" });
  assert.equal(r.lines[0]?.host, "omp");
  assert.equal(r.lines[0].kid, "k1abc");
});

void test("FF-C-3: a token that does not verify is POLICY_DENIED and reaches neither the fence nor the audit chain as admitted", () => {
  const r = rig({ verdict: { ok: false, tool: "rollback" } });
  assert.equal(codeOf(() => { createControlAdmission(r.deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {}, phase: "build", token: "forged" } }); }), "POLICY_DENIED");
  assert.equal(r.guarded.length, 0);
  assert.equal(r.lines.length, 0);
});

void test("FF-C-3: with no capability gate (tokens off) a token member is ignored, as on the tool path", () => {
  const r = rig({ verdict: "absent" });
  createControlAdmission(r.deps).admit({ method: "snapshot-boundary", sessionId: SESSION, params: { phase: "p", token: "anything" } });
  assert.equal(r.checked.length, 0);
  assert.equal(r.guarded.length, 1);
  assert.equal(r.lines[0]?.host, undefined);
});

void test("FF-C-3: an admission line that cannot be written refuses the call", () => {
  const r = rig({ auditFails: true });
  assert.equal(codeOf(() => { createControlAdmission(r.deps).admit({ method: "verify-clean", sessionId: SESSION, params: { source: {}, argv: ["x"] } }); }), "AUDIT_WRITE_FAILED");
});

void test("FF-C-3: when the policy asks for a binding receipt, a phase switch must present one the seam accepts, and its digest reaches the audit line", () => {
  const r = rig();
  const presented: { readonly receipt: unknown; readonly sessionId: string }[] = [];
  const deps: ControlAdmissionDeps = {
    ...r.deps,
    bindingReceipt: (input) => {
      presented.push(input);
      return input.receipt === "good" ? "d".repeat(64) : undefined;
    },
  };
  createControlAdmission(deps).admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {}, phase: "build", bindingReceipt: "good" } });
  assert.deepEqual(presented, [{ receipt: "good", sessionId: SESSION }]);
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0]?.outcome, "ok");
  assert.equal(r.lines[0].sha256, "d".repeat(64));
});

void test("FF-C-3: a switch with no receipt, or a receipt the seam refuses, is POLICY_DENIED and audited as refused, after the fence", () => {
  for (const params of [{ selection: {}, phase: "build" }, { selection: {}, phase: "build", bindingReceipt: "forged" }]) {
    const r = rig();
    const deps: ControlAdmissionDeps = { ...r.deps, bindingReceipt: () => undefined };
    assert.equal(codeOf(() => { createControlAdmission(deps).admit({ method: "egress-phase", sessionId: SESSION, params }); }), "POLICY_DENIED");
    assert.equal(r.guarded.length, 1, "the fence ran first");
    assert.equal(r.lines.length, 1);
    assert.equal(r.lines[0]?.outcome, "POLICY_DENIED");
    assert.equal(r.lines[0].sha256, undefined);
  }
});

void test("FF-C-3: the receipt requirement applies to a switch only: reading the phase and the other control methods are unchanged", () => {
  const r = rig();
  const deps: ControlAdmissionDeps = { ...r.deps, bindingReceipt: () => undefined };
  const admission = createControlAdmission(deps);
  admission.admit({ method: "egress-phase", sessionId: SESSION, params: { selection: {} } });
  admission.admit({ method: "snapshot-boundary", sessionId: SESSION, params: { phase: "p" } });
  assert.deepEqual(r.lines.map((line) => line.tool), ["control.snapshot-boundary"]);
});
