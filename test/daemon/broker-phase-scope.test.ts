// The broker under a confinement phase's broker scope (Realm 20, FF-C-5): a capability the phase in force does not list is refused
// POLICY_DENIED after the admission line and before any credential is resolved, and is answered again once a phase lists it.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { compileBrokerRegistry } from "../../src/core/broker-registry.js";
import { RealmError } from "../../src/core/errors.js";
import { createBroker } from "../../src/daemon/broker-core.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";

void test("FF-C-5: the broker resolves a credential only for a capability the phase in force lists", async () => {
  const audits: AuditEntryInput[] = [];
  const resolved: string[] = [];
  const egress = new PhaseEgressContracts({
    sessionId: "sess-broker-scope",
    resolved: {
      initial: "fetch",
      phases: [
        { id: "fetch", justification: "", egress: [], brokers: [] },
        { id: "build", justification: "deps", egress: [{ host: "registry.npmjs.org", port: 443 }], brokers: ["npm"] },
      ],
      edges: [{ from: "fetch", to: "build" }],
    },
    audit: () => undefined,
  });
  const broker = createBroker({
    sessionId: "sess-broker-scope",
    stateDir: "/state",
    capabilities: compileBrokerRegistry({
      brokers: [{ id: "npm", kind: "file-token", tokenFile: "/host/tokens/npm", hosts: ["registry.npmjs.org"], paths: ["/@acme/"] }],
    }),
    readState: () => "active",
    resolve: (capability) => {
      resolved.push(capability.id);
      return Promise.resolve({ username: "token", password: "secret" });
    },
    nowMs: () => 1_800_000_000_000,
    admitEgress: (host, port) => {
      egress.decide(host, port);
    },
    admitCapability: (id) => {
      egress.admitBroker(id);
    },
    audit: (_dir, input) => {
      audits.push(input);
    },
  });
  const request = { capability: "npm", host: "registry.npmjs.org", path: "/@acme/pkg" };
  await assert.rejects(broker.request(request), (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED");
  assert.equal(resolved.length, 0, "no credential is resolved while the phase lists no broker");
  assert.deepEqual(
    audits.map((entry) => [entry.phase, entry.outcome]),
    [
      ["admission", "ok"],
      ["result", "POLICY_DENIED"],
    ],
  );
  egress.switchTo("build");
  await broker.request(request);
  assert.deepEqual(resolved, ["npm"]);
});
