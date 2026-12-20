// The capability gate holds a call to the capabilities of the session's confinement phase in force (Realm 20, FF-C-5): the token
// still has to carry the capability, and the phase must list it too. The phase is read on every check, so a switch applies to the
// next call.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityGate, type CapabilityGate } from "../../src/capability/gate.js";
import { validate } from "../../src/contract/validate.js";
import { createLogger } from "../../src/observe/logger.js";

const SESSION = "p0123456789ab";

function rig(t: TestContext, phaseTools: (sessionId: string) => readonly string[] | undefined): { readonly gate: CapabilityGate; readonly token: string } {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-gate-phase-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const parsed = validate("policy", { workspaceRoots: ["/tmp"], capabilityTokens: { mode: "enforce" } });
  assert.ok(parsed.ok);
  const gate = createCapabilityGate({
    stateDir,
    policy: parsed.value,
    now: () => 1_700_000_000_000,
    logger: createLogger({ sink: { write: () => true }, level: "debug", now: () => new Date() }),
    appendAudit: () => undefined,
    phaseTools,
  });
  assert.ok(gate !== undefined);
  const attached = gate.attach({ sessionId: SESSION, host: "cursor" });
  assert.ok("token" in attached);
  return { gate, token: attached.token };
}

void test("FF-C-5: a call whose capability the phase does not list is refused, and one it lists is admitted", (t) => {
  const phase: { tools: readonly string[] | undefined } = { tools: ["daemon.attach", "fs.read"] };
  const { gate, token } = rig(t, (sessionId) => (sessionId === SESSION ? phase.tools : undefined));
  assert.equal(gate.check({ tool: { read: { path: "a" } }, token, sessionId: SESSION }).ok, true);
  assert.equal(gate.check({ tool: { write: { path: "a", content: "x" } }, token, sessionId: SESSION }).ok, false, "fs.write is not in the phase");
  assert.equal(gate.check({ tool: { exec: { argv: ["true"] } }, token, sessionId: SESSION }).ok, false, "exec.argv is not in the phase");
  assert.equal(gate.check({ tool: { status: {} }, token, sessionId: SESSION }).ok, true, "status needs no capability");
  // The phase is read on every check: a switch to a phase that lists fs.write applies to the next call.
  phase.tools = ["daemon.attach", "fs.read", "fs.write"];
  assert.equal(gate.check({ tool: { write: { path: "a", content: "x" } }, token, sessionId: SESSION }).ok, true);
});

void test("FF-C-5: a session whose phase scopes no tools is held to the token alone", (t) => {
  const { gate, token } = rig(t, () => undefined);
  assert.equal(gate.check({ tool: { write: { path: "a", content: "x" } }, token, sessionId: SESSION }).ok, true);
});
