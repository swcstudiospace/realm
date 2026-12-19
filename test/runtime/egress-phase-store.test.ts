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
  const render = contracts.renderForSandbox();
  assert.deepEqual(render.rules, [GITHUB]);
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: null, appliedToSandbox: false }, "a render alone records nothing");
  render.created?.();
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: true });
  contracts.switchTo("install");
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: false });
  // A restart (adoption of the same sandbox) keeps both facts.
  const adopted = build(dir);
  assert.equal(adopted.current().phase, "install");
  assert.deepEqual(adopted.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: false });
  const next = adopted.renderForSandbox();
  assert.deepEqual(next.rules, [NPM]);
  next.created?.();
  assert.deepEqual(build(dir).sandboxState(), { sandboxPhase: "install", appliedToSandbox: true });
});

void test("F-1: a create that fails after the render leaves the record as it was, and a switch during the create is not reported applied", (t) => {
  const dir = stateDir(t);
  const contracts = build(dir);
  contracts.renderForSandbox();
  assert.deepEqual(build(dir).sandboxState(), { sandboxPhase: null, appliedToSandbox: false }, "a failed create records nothing");
  const render = contracts.renderForSandbox();
  contracts.switchTo("install");
  render.created?.();
  assert.deepEqual(contracts.sandboxState(), { sandboxPhase: "fetch", appliedToSandbox: false });
  assert.equal(build(dir).current().phase, "install");
});

void test("F-3: when the audit end and the restore of the record both fail, the phase in force follows the record and the audit failure surfaces", (t) => {
  const dir = stateDir(t);
  const store = egressPhaseStore(dir, SESSION);
  let writes = 0;
  const contracts = new PhaseEgressContracts({
    sessionId: SESSION,
    resolved: RESOLVED,
    audit: (input) => {
      if (input.tool === "egress.phase.end") {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
    },
    store: {
      read: () => store.read(),
      write: (record) => {
        writes += 1;
        if (writes > 1) {
          throw makeRealmError("POLICY_DENIED");
        }
        store.write(record);
      },
    },
  });
  assert.throws(() => contracts.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(build(dir).current().phase, "install");
  assert.equal(contracts.current().phase, "install", "memory agrees with the record a restart would read");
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
