// The HashiCorp suite doctor item (Phase 125, FAB-20): Nomad, Consul and Vault reachability and
// token validity. Every test injects a fake probe, so no socket opens and no service is required.
// The item fails closed: only three ok readings pass, and the detail and fix never carry a token,
// an address or a probe error message.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hashicorpSuiteCheck,
  type HashicorpSuiteProbe,
  type HashicorpSuiteReading,
  type HashicorpSuiteStatus,
} from "../../src/doctor/hashicorp-suite-check.js";
import { LOOPBACK_CERT_PEM, LOOPBACK_KEY_PEM } from "../gateway/loopback-tls.js";

const OK: HashicorpSuiteStatus = { nomad: "ok", consul: "ok", vault: "ok" };

function probeOf(status: HashicorpSuiteStatus): HashicorpSuiteProbe {
  return () => Promise.resolve(status);
}

function statusWith(service: keyof HashicorpSuiteStatus, reading: HashicorpSuiteReading): HashicorpSuiteStatus {
  if (service === "nomad") {
    return { ...OK, nomad: reading };
  }
  if (service === "consul") {
    return { ...OK, consul: reading };
  }
  return { ...OK, vault: reading };
}

void test("hashicorp-suite: all three services reachable with valid tokens is a pass with no fix", async () => {
  const result = await hashicorpSuiteCheck({ probe: probeOf(OK) });
  assert.equal(result.id, "hashicorp-suite");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /Nomad, Consul and Vault/);
  assert.match(result.detail, /reachable/);
  assert.match(result.detail, /tokens verify/);
});

const UNREACHABLE_CASES: readonly [keyof HashicorpSuiteStatus, string][] = [
  ["nomad", "Nomad is unreachable"],
  ["consul", "Consul is unreachable"],
  ["vault", "Vault is unreachable"],
];

for (const [service, phrase] of UNREACHABLE_CASES) {
  void test(`hashicorp-suite: an unreachable ${service} fails closed with a fix`, async () => {
    const result = await hashicorpSuiteCheck({ probe: probeOf(statusWith(service, "unreachable")) });
    assert.equal(result.id, "hashicorp-suite");
    assert.equal(result.status, "fail");
    assert.ok(result.fix !== null);
    assert.match(result.detail, new RegExp(phrase));
    assert.doesNotMatch(result.detail, /failed: .*;/, "only the affected service is named");
  });
}

const TOKEN_CASES: readonly [keyof HashicorpSuiteStatus, string][] = [
  ["nomad", "Nomad token did not verify"],
  ["consul", "Consul token did not verify"],
  ["vault", "Vault token did not verify"],
];

for (const [service, phrase] of TOKEN_CASES) {
  void test(`hashicorp-suite: an invalid ${service} token fails closed with a fix`, async () => {
    const result = await hashicorpSuiteCheck({ probe: probeOf(statusWith(service, "token-invalid")) });
    assert.equal(result.status, "fail");
    assert.ok(result.fix !== null);
    assert.match(result.detail, new RegExp(phrase));
  });
}

void test("hashicorp-suite: every failing service is named once, in Nomad, Consul, Vault order", async () => {
  const result = await hashicorpSuiteCheck({
    probe: probeOf({ nomad: "unreachable", consul: "token-invalid", vault: "unhealthy" }),
  });
  assert.equal(result.status, "fail");
  assert.equal(
    result.detail,
    "HashiCorp suite health failed: Nomad is unreachable; Consul token did not verify; Vault answered unhealthy",
  );
});

void test("hashicorp-suite: a probe that rejects or returns no usable reading fails closed and keeps its error text out", async () => {
  const secret = "hvs.do-not-print-6b2e";
  const rejecting: HashicorpSuiteProbe = () => Promise.reject(new Error(`connection refused with token ${secret}`));
  const rejected = await hashicorpSuiteCheck({ probe: rejecting });
  assert.equal(rejected.status, "fail");
  assert.ok(rejected.fix !== null);
  assert.match(rejected.detail, /fail closed/);
  assert.doesNotMatch(`${rejected.detail} ${rejected.fix}`, new RegExp(secret));

  const malformed: HashicorpSuiteProbe = () => Promise.resolve({ nomad: "ok" } as unknown as HashicorpSuiteStatus);
  const malformedResult = await hashicorpSuiteCheck({ probe: malformed });
  assert.equal(malformedResult.status, "fail");
  assert.ok(malformedResult.fix !== null);
  assert.match(malformedResult.detail, /fail closed/);
});

void test("hashicorp-suite: no detail or fix carries an environment token or the probe's secret fields", async () => {
  const env = {
    NOMAD_TOKEN: "s.nomad-secret-9a1f",
    CONSUL_HTTP_TOKEN: "consul-secret-4c2d",
    VAULT_TOKEN: "hvs.vault-secret-7e3b",
  };
  const reading = {
    nomad: "token-invalid",
    consul: "unreachable",
    vault: "unhealthy",
    token: "extra-secret-1f8a",
    body: "response-secret-5b7c",
  } as unknown as HashicorpSuiteStatus;
  const result = await hashicorpSuiteCheck({ env, probe: () => Promise.resolve(reading) });
  assert.equal(result.status, "fail");
  const output = `${result.detail} ${result.fix ?? ""}`;
  for (const secret of [
    env.NOMAD_TOKEN,
    env.CONSUL_HTTP_TOKEN,
    env.VAULT_TOKEN,
    "extra-secret-1f8a",
    "response-secret-5b7c",
    "127.0.0.1",
  ]) {
    assert.ok(!output.includes(secret), `doctor output must not contain ${secret}`);
  }
  assert.match(result.detail, /Nomad token did not verify/);
  assert.match(result.detail, /Consul is unreachable/);
  assert.match(result.detail, /Vault answered unhealthy/);
  assert.ok(!output.includes("/"), "doctor output must not carry a path-like value");
});

void test("hashicorp-suite: HTTPS probe trusts an env CA and presents the Nomad client certificate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-hashicorp-probe-"));
  const caPath = join(dir, "ca.pem");
  const certPath = join(dir, "client.pem");
  const keyPath = join(dir, "client-key.pem");
  writeFileSync(caPath, LOOPBACK_CERT_PEM);
  writeFileSync(certPath, LOOPBACK_CERT_PEM);
  writeFileSync(keyPath, LOOPBACK_KEY_PEM);
  const server = createHttpsServer(
    {
      cert: LOOPBACK_CERT_PEM,
      key: LOOPBACK_KEY_PEM,
      ca: LOOPBACK_CERT_PEM,
      requestCert: true,
      rejectUnauthorized: true,
    },
    (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const url = `https://127.0.0.1:${String(address.port)}`;
    const env = {
      NOMAD_ADDR: url,
      NOMAD_TOKEN: "nomad-token",
      NOMAD_CACERT: caPath,
      NOMAD_CLIENT_CERT: certPath,
      NOMAD_CLIENT_KEY: keyPath,
      CONSUL_HTTP_ADDR: url,
      CONSUL_HTTP_TOKEN: "consul-token",
      CONSUL_CACERT: caPath,
      CONSUL_CLIENT_CERT: certPath,
      CONSUL_CLIENT_KEY: keyPath,
      VAULT_ADDR: url,
      VAULT_TOKEN: "vault-token",
      VAULT_CACERT: caPath,
      VAULT_CLIENT_CERT: certPath,
      VAULT_CLIENT_KEY: keyPath,
    };
    const ok = await hashicorpSuiteCheck({ env, timeoutMs: 2000 });
    assert.equal(ok.status, "pass", ok.detail);
    assert.equal(ok.fix, null);

    const withoutClientCert = { ...env };
    delete (withoutClientCert as Record<string, string | undefined>)["NOMAD_CLIENT_CERT"];
    delete (withoutClientCert as Record<string, string | undefined>)["NOMAD_CLIENT_KEY"];
    const clientFailed = await hashicorpSuiteCheck({ env: withoutClientCert, timeoutMs: 2000 });
    assert.equal(clientFailed.status, "fail");
    assert.match(clientFailed.detail, /Nomad is unreachable/);

    const withoutCa = { ...env };
    delete (withoutCa as Record<string, string | undefined>)["NOMAD_CACERT"];
    delete (withoutCa as Record<string, string | undefined>)["CONSUL_CACERT"];
    delete (withoutCa as Record<string, string | undefined>)["VAULT_CACERT"];
    const caFailed = await hashicorpSuiteCheck({ env: withoutCa, timeoutMs: 2000 });
    assert.equal(caFailed.status, "fail");
    assert.match(caFailed.detail, /Nomad is unreachable/);
    assert.match(caFailed.detail, /Consul is unreachable/);
    assert.match(caFailed.detail, /Vault is unreachable/);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  }
});
