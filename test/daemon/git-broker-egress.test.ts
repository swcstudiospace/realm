// The git credential broker under a confinement phase (Realm 20, E10): a request for a host the current phase's
// egress contract does not name is refused with EGRESS_DENIED after the admission line, and no credential is resolved.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { GitCredentialsPolicy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { createGitBroker } from "../../src/daemon/git-broker.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";

const POLICY: GitCredentialsPolicy = {
  enabled: true,
  source: "git-helper",
  hosts: ["github.com", "gitlab.com"],
  repos: ["acme/widgets"],
  ttlSeconds: 120,
};

void test("E10: the broker refuses a host outside the phase's egress contract, and admits it again in a phase that names it", async () => {
  const audits: AuditEntryInput[] = [];
  const resolved: string[] = [];
  const egress = new PhaseEgressContracts({
    sessionId: "sess-broker",
    resolved: {
      initial: "fetch",
      phases: [
        { id: "fetch", justification: "sources", egress: [{ host: "github.com", port: 443 }] },
        { id: "mirror", justification: "mirror", egress: [{ host: "gitlab.com", port: 443 }] },
      ],
      edges: [{ from: "fetch", to: "mirror" }],
    },
    audit: () => undefined,
  });
  const broker = createGitBroker({
    sessionId: "sess-broker",
    stateDir: "/state",
    policy: POLICY,
    readState: () => "active",
    resolve: (host) => {
      resolved.push(host);
      return Promise.resolve({ username: "x-access-token", password: "token" });
    },
    nowMs: () => 1_800_000_000_000,
    admitEgress: (host, port) => {
      egress.decide(host, port);
    },
    audit: (_dir, input) => {
      audits.push(input);
    },
  });
  await broker.request({ host: "github.com", path: "/acme/widgets.git" });
  await assert.rejects(
    broker.request({ host: "gitlab.com", path: "/acme/widgets.git" }),
    (error: unknown) => error instanceof RealmError && error.code === "EGRESS_DENIED",
  );
  assert.deepEqual(resolved, ["github.com"], "no credential is resolved for a host outside the contract");
  assert.deepEqual(
    audits.map((entry) => [entry.path, entry.phase, entry.outcome]),
    [
      ["github.com/acme/widgets", "admission", "ok"],
      ["github.com/acme/widgets", "result", "ok"],
      ["gitlab.com/acme/widgets", "admission", "ok"],
      ["gitlab.com/acme/widgets", "result", "EGRESS_DENIED"],
    ],
  );
  egress.switchTo("mirror");
  await broker.request({ host: "gitlab.com", path: "/acme/widgets.git" });
  await assert.rejects(
    broker.request({ host: "github.com", path: "/acme/widgets.git" }),
    (error: unknown) => error instanceof RealmError && error.code === "EGRESS_DENIED",
  );
  assert.deepEqual(resolved, ["github.com", "gitlab.com"]);
});
