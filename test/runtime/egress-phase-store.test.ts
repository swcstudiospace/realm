// The persisted egress phase (Realm 20, E10, FF-C-1 and FF-C-2): a switch is written before it takes effect and read back when
// the session's contracts are rebuilt (a daemon restart, an adoption, a down and up), and the record says which phase the running
// sandbox was rendered from.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit, type AuditEntryInput } from "../../src/audit/log.js";
import type { ResolvedConfinement } from "../../src/contract/validate.js";
import { canonicalDigest } from "../../src/core/canonical-json.js";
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

// The production wiring: the switch's audit lines go to the session's real chain under the state directory.
function build(dir: string, audit: (input: AuditEntryInput) => void = (input): void => {
    appendAudit(dir, input);
  }): PhaseEgressContracts {
  return new PhaseEgressContracts({ sessionId: SESSION, resolved: RESOLVED, audit, store: egressPhaseStore(dir, SESSION, "fetch") });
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
      restore: () => undefined,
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

const FILE = (dir: string): string => join(dir, "egress-phase", `${SESSION}.json`);

void test("FF-C-2: a record that is corrupt, for another session, or names an unknown phase is refused, never read as the initial phase", (t) => {
  const dir = stateDir(t);
  const switched = build(dir);
  switched.switchTo("install");
  const good = JSON.parse(readFileSync(FILE(dir), "utf8")) as Record<string, unknown>;
  for (const text of [
    "{",
    "[]",
    JSON.stringify({ ...good, phase: "nowhere" }),
    JSON.stringify({ ...good, sessionId: "sess-other" }),
    JSON.stringify({ version: 2, sessionId: SESSION, phase: "install" }),
    JSON.stringify({ ...good, version: 1 }),
  ]) {
    writeFileSync(FILE(dir), text);
    assert.throws(() => build(dir), isRealmError("SCHEMA_INVALID"), text);
  }
  writeFileSync(FILE(dir), JSON.stringify(good));
  assert.equal(build(dir).current().phase, "install");
});

void test("FF-C-2: the persisted phase is hash-chained with the switch audit: a hand-written record or an unanchored switch is refused", (t) => {
  const dir = stateDir(t);
  const audits: AuditEntryInput[] = [];
  const contracts = build(dir, (input) => {
    audits.push(input);
    appendAudit(dir, input);
  });
  contracts.switchTo("install");
  const record = JSON.parse(readFileSync(FILE(dir), "utf8")) as { digest: string; prev: string; seq: number };
  assert.equal(record.seq, 1);
  const end = audits.find((entry) => entry.tool === "egress.phase.end");
  assert.equal(end?.sha256, record.digest, "the switch's result line carries the record's digest");

  // A valid record of a session whose audit chain holds no switch line at all is refused (seq above zero needs its anchor).
  const other = stateDir(t);
  mkdirSync(join(other, "egress-phase"), { recursive: true });
  writeFileSync(FILE(other), readFileSync(FILE(dir), "utf8"));
  assert.throws(() => build(other), isRealmError("SCHEMA_INVALID"));

  // A body written by hand with a correctly recomputed digest the audit chain never saw is refused too.
  const digest = canonicalDigest("realm.egress.phase.v2", { sessionId: SESSION, phase: "install", seq: 2, prev: record.digest });
  writeFileSync(FILE(dir), JSON.stringify({ version: 2, sessionId: SESSION, phase: "install", sandboxPhase: null, seq: 2, prev: record.digest, digest }));
  assert.throws(() => build(dir), isRealmError("SCHEMA_INVALID"));
});

void test("FF-C-2: a record at seq zero must name the initial phase, and rendering a sandbox does not start a new link", (t) => {
  const dir = stateDir(t);
  const contracts = build(dir);
  contracts.renderForSandbox();
  const first = JSON.parse(readFileSync(FILE(dir), "utf8")) as { seq: number; phase: string; digest: string };
  assert.equal(first.seq, 0);
  assert.equal(build(dir).current().phase, "fetch");
  contracts.switchTo("install");
  contracts.renderForSandbox();
  const after = JSON.parse(readFileSync(FILE(dir), "utf8")) as { seq: number; phase: string; prev: string; digest: string };
  assert.equal(after.seq, 1);
  assert.equal(after.prev, first.digest, "the link names the link before it");
  assert.equal(build(dir).current().phase, "install");
  writeFileSync(FILE(dir), readFileSync(FILE(dir), "utf8").replace(/"seq":1/, '"seq":0'));
  assert.throws(() => build(dir), isRealmError("SCHEMA_INVALID"), "a digest that does not match its members is refused");
});

void test("FF-C-2: a switch whose end line cannot be written restores the previous record", (t) => {
  const dir = stateDir(t);
  const contracts = build(dir);
  contracts.renderForSandbox();
  const before = readFileSync(FILE(dir), "utf8");
  const failing = new PhaseEgressContracts({
    sessionId: SESSION,
    resolved: RESOLVED,
    audit: (input) => {
      if (input.tool === "egress.phase.end") {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
    },
    store: egressPhaseStore(dir, SESSION, "fetch"),
  });
  assert.throws(() => failing.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(failing.current().phase, "fetch");
  assert.equal(readFileSync(FILE(dir), "utf8"), before);
  assert.equal(build(dir).current().phase, "fetch");
});
