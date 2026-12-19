// The persisted egress phase (Realm 20, E10, FF-C-1 and FF-C-2): a switch is written before it takes effect and read back when
// the session's contracts are rebuilt (a daemon restart, an adoption, a down and up), and the record says which phase the running
// sandbox was rendered from.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { ResolvedConfinement } from "../../src/contract/validate.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";
import { egressPhaseStore } from "../../src/runtime/egress-phase-store.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };
const SESSION = "sess-egress";

const RESOLVED: ResolvedConfinement = {
  initial: "fetch",
  phases: [
    { id: "fetch", justification: "sources", egress: [GITHUB] },
    { id: "install", justification: "deps", egress: [NPM] },
  ],
  edges: [{ from: "fetch", to: "install" }],
};

function stateDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-egress-phase-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function build(dir: string, audit: (input: AuditEntryInput) => void = (): void => undefined): PhaseEgressContracts {
  return new PhaseEgressContracts({ sessionId: SESSION, resolved: RESOLVED, audit, store: egressPhaseStore(dir, SESSION) });
}

function isRealmError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("FF-C-2: a switch survives rebuilding the contracts, so a restart does not return to the initial phase", (t) => {
  const dir = stateDir(t);
  const first = build(dir);
  assert.equal(first.switchTo("install").switched, true);
  const rebuilt = build(dir);
  assert.equal(rebuilt.current().phase, "install");
  assert.deepEqual(rebuilt.current().rules, [NPM]);
  assert.throws(() => {
    rebuilt.decide("github.com", 443);
  }, isRealmError("EGRESS_DENIED"));
  assert.equal(build(stateDir(t)).current().phase, "fetch", "a session with no record starts in the initial phase");
});

void test("FF-C-1: the record names the phase the sandbox was rendered from, and a switch leaves it unapplied until the next create", (t) => {
  const dir = stateDir(t);
  const contracts = build(dir);
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: null, appliedToSandbox: false });
  assert.deepEqual(contracts.renderForSandbox(), [GITHUB]);
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: true });
  contracts.switchTo("install");
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: false });
  // A restart (adoption of the same sandbox) keeps both facts.
  const adopted = build(dir);
  assert.equal(adopted.current().phase, "install");
  assert.deepEqual(adopted.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: false });
  assert.deepEqual(adopted.renderForSandbox(), [NPM]);
  assert.deepEqual(build(dir).sandboxState(), { sandboxPhase: "install", appliedToSandbox: true });
});

void test("FF-C-2: a switch whose record cannot be written leaves the previous phase in force and ends the audit pair with the failure", (t) => {
  const dir = stateDir(t);
  const audits: AuditEntryInput[] = [];
  const contracts = new PhaseEgressContracts({
    sessionId: SESSION,
    resolved: RESOLVED,
    audit: (input) => {
      audits.push(input);
    },
    store: {
      read: () => undefined,
      write: () => {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      },
    },
  });
  assert.throws(() => contracts.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(contracts.current().phase, "fetch");
  assert.deepEqual(audits.map((entry) => [entry.tool, entry.outcome]), [
    ["egress.phase.begin", "ok"],
    ["egress.phase.end", "AUDIT_WRITE_FAILED"],
  ]);
  assert.equal(existsSync(join(dir, "egress-phase", `${SESSION}.json`)), false);
});

void test("FF-C-2: a record that is corrupt, for another session, or names an unknown phase is refused, never read as the initial phase", (t) => {
  const dir = stateDir(t);
  const file = join(dir, "egress-phase", `${SESSION}.json`);
  mkdirSync(join(dir, "egress-phase"), { recursive: true });
  const body = (phase: string, sessionId = SESSION): string =>
    JSON.stringify({ version: 1, sessionId, phase, sandboxPhase: null });
  for (const text of ["{", "[]", body("nowhere"), body("install", "sess-other"), JSON.stringify({ version: 1, sessionId: SESSION, phase: "install" })]) {
    writeFileSync(file, text);
    assert.throws(() => build(dir), isRealmError("SCHEMA_INVALID"), text);
  }
  writeFileSync(file, body("install"));
  assert.equal(build(dir).current().phase, "install");
});
