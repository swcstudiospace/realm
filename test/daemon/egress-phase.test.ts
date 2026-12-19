// The egress-phase control method (Realm 20, E10): the frame the channel accepts and the handler that reads or switches
// a session's confinement phase through its handle.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseControlSelection } from "../../src/daemon/channel.js";
import { egressStatusFragment, runEgressPhase } from "../../src/daemon/egress-phase.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";
import type { AuditEntryInput } from "../../src/audit/log.js";

const SELECTION = { workspaceRoot: "/srv/project", sessionId: "p0123456789ab" };
const GITHUB = { host: "github.com", port: 443 };
const NPM = { host: "registry.npmjs.org", port: 443 };

function contracts(audits: AuditEntryInput[] = []): PhaseEgressContracts {
  return new PhaseEgressContracts({
    sessionId: SELECTION.sessionId,
    resolved: {
      initial: "fetch",
      phases: [
        { id: "fetch", justification: "sources", egress: [GITHUB] },
        { id: "install", justification: "deps", egress: [NPM] },
      ],
      edges: [{ from: "fetch", to: "install" }],
    },
    audit: (input) => {
      audits.push(input);
    },
  });
}

function refuses(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof Error && "code" in error && error.code === "SCHEMA_INVALID");
}

void test("E10: the egress-phase frame carries the selection and optionally a phase id, and nothing else", () => {
  assert.deepEqual(parseControlSelection("egress-phase", { selection: SELECTION }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("egress-phase", { selection: SELECTION, phase: "install" }), { selection: SELECTION });
  refuses(() => parseControlSelection("egress-phase", { selection: SELECTION, phase: "Install" }));
  refuses(() => parseControlSelection("egress-phase", { selection: SELECTION, phase: 7 }));
  refuses(() => parseControlSelection("egress-phase", { selection: SELECTION, phase: "" }));
  refuses(() => parseControlSelection("egress-phase", { selection: SELECTION, phase: "a".repeat(64) }));
  assert.deepEqual(parseControlSelection("egress-phase", { selection: SELECTION, phase: "install", bindingReceipt: { digest: "x" } }), { selection: SELECTION });
  refuses(() => parseControlSelection("egress-phase", { selection: SELECTION, phase: "install", extra: true }));
  refuses(() => parseControlSelection("egress-phase", { phase: "install" }));
  refuses(() => parseControlSelection("egress-phase", undefined));
});

void test("E10: the handler reads the phase in force, switches along an edge, and refuses a switch the graph does not admit", () => {
  const audits: AuditEntryInput[] = [];
  const handle = { egress: contracts(audits) };
  assert.deepEqual(runEgressPhase(1, handle, { selection: SELECTION }), {
    id: 1,
    result: { phase: "fetch", rules: [GITHUB], next: ["install"], sandboxPhase: null, appliedToSandbox: false },
  });
  assert.deepEqual(runEgressPhase(2, handle, { selection: SELECTION, phase: "install" }), {
    id: 2,
    result: { phase: "install", rules: [NPM], next: [], from: "fetch", switched: true, sandboxPhase: null, appliedToSandbox: false },
  });
  assert.deepEqual(runEgressPhase(3, handle, { selection: SELECTION, phase: "fetch" }), { id: 3, error: { code: "POLICY_DENIED" } });
  assert.deepEqual(runEgressPhase(4, handle, { selection: SELECTION, phase: "nowhere" }), { id: 4, error: { code: "POLICY_DENIED" } });
  assert.equal(handle.egress.current().phase, "install");
  assert.equal(audits.length, 6, "each switch attempt, admitted or refused, is one begin and one end line");
});

void test("E10: a session with no confinement overlay has nothing to read or switch", () => {
  assert.deepEqual(runEgressPhase(1, {}, { selection: SELECTION }), { id: 1, error: { code: "POLICY_DENIED" } });
  assert.deepEqual(runEgressPhase(2, {}, { selection: SELECTION, phase: "install" }), { id: 2, error: { code: "POLICY_DENIED" } });
});

void test("FF-C-1: after a switch the reply says the running sandbox still carries the earlier phase until it is recreated", () => {
  const handle = { egress: contracts() };
  handle.egress.renderForSandbox();
  assert.deepEqual(runEgressPhase(1, handle, { selection: SELECTION }), {
    id: 1,
    result: { phase: "fetch", rules: [GITHUB], next: ["install"], sandboxPhase: "fetch", appliedToSandbox: true },
  });
  assert.deepEqual(runEgressPhase(2, handle, { selection: SELECTION, phase: "install" }), {
    id: 2,
    result: { phase: "install", rules: [NPM], next: [], from: "fetch", switched: true, sandboxPhase: "fetch", appliedToSandbox: false },
  });
  assert.deepEqual(handle.egress.renderForSandbox(), [NPM], "the next create renders the phase in force");
  assert.deepEqual(runEgressPhase(3, handle, { selection: SELECTION }), {
    id: 3,
    result: { phase: "install", rules: [NPM], next: [], sandboxPhase: "install", appliedToSandbox: true },
  });
});

void test("FF-C-2: the status fragment shows the phase in force and what the sandbox applies, and is empty without a confinement overlay", () => {
  assert.deepEqual(egressStatusFragment(undefined), {});
  const egress = contracts();
  assert.deepEqual(egressStatusFragment(egress), { egressPhase: { phase: "fetch", sandboxPhase: null, appliedToSandbox: false } });
  egress.renderForSandbox();
  assert.deepEqual(egressStatusFragment(egress), { egressPhase: { phase: "fetch", sandboxPhase: "fetch", appliedToSandbox: true } });
  egress.switchTo("install");
  assert.deepEqual(egressStatusFragment(egress), { egressPhase: { phase: "install", sandboxPhase: "fetch", appliedToSandbox: false } });
});
