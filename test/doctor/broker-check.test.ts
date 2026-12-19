// The broker half of the dev-tools doctor item (Realm 20, E9): the brokered capabilities of the registry (policy keys
// gitCredentials and brokers) are reported as a sentence of the detail, and the item warns, never fails, when an enabled
// broker cannot work as configured. No new check id: dev-tools stays last.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrokerCapabilityPolicy, EgressRule } from "../../src/contract/validate.js";
import type { CheckResult } from "../../src/doctor/checks.js";
import { devToolsCheck, type DevToolsProbe } from "../../src/doctor/dev-tools-check.js";

const EGRESS: readonly EgressRule[] = [
  { host: "registry.npmjs.org", port: 443 },
  { host: "github.com", port: 443 },
];
const TOKEN_FILE = "/host/tokens/npm-registry";
const NPM: BrokerCapabilityPolicy = { id: "npm", kind: "file-token", tokenFile: TOKEN_FILE, hosts: ["registry.npmjs.org"], paths: ["/@acme/"] };
const GIT = { enabled: true, source: "git-helper", hosts: ["github.com"], repos: ["acme/widgets"], ttlSeconds: 300 } as const;

type DevToolsReading = ReturnType<DevToolsProbe>;

function check(reading: Omit<Extract<DevToolsReading, { present: true }>, "present" | "egressAllow"> & { readonly egressAllow?: readonly EgressRule[] }): CheckResult {
  return devToolsCheck({ probe: () => ({ present: true, egressAllow: EGRESS, ...reading }) });
}

void test("with no enabled gitCredentials and no brokers entry the broker is reported off, and the item passes", () => {
  const result = check({});
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /credential broker is off/);
  assert.match(check({ gitCredentials: { ...GIT, enabled: false } }).detail, /credential broker is off/);
});

void test("declared capabilities are counted, with their sources, and name no host, path or token file", () => {
  const result = check({ gitCredentials: GIT, brokers: [NPM], unusableTokenFiles: 0 });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /on for 2 capability\(ies\) \(sources file-token, git-helper\) across 2 host\(s\)/);
  assert.equal(result.detail.includes(TOKEN_FILE), false);
  assert.equal(result.detail.includes("@acme"), false);
  assert.equal(result.detail.includes("acme/widgets"), false);
});

void test("a capability with an empty hosts or paths list warns that the broker allows no request for it", () => {
  for (const brokers of [[{ ...NPM, hosts: [] }], [{ ...NPM, paths: [] }]]) {
    const result = check({ brokers });
    assert.equal(result.status, "warn");
    assert.match(result.detail, /1 brokered capability\(ies\) have an empty hosts or paths list/);
    assert.match(result.fix ?? "", /heal never edits the policy file/);
  }
});

void test("a brokered host that egressAllow does not cover at port 443 warns, counting the hosts without naming them", () => {
  const result = check({ brokers: [{ ...NPM, hosts: ["registry.npmjs.org", "packages.example.test"] }], egressAllow: EGRESS });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /allows 1 host\(s\) that egressAllow does not cover at port 443/);
  assert.equal(result.detail.includes("packages.example.test"), false);
  assert.match(result.fix ?? "", /egressAllow/);
});

void test("a registry the compile refuses warns that it is invalid and points at the policy file", () => {
  const result = check({ brokers: [NPM, NPM] });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /brokered capabilities .* are invalid/);
  assert.match(result.fix ?? "", /heal never edits the policy file/);
});

// ---- The default probe over a real policy file and real token files ----------------------------------------------------------

function directory(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-broker-doctor-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function policyWith(dir: string, tokenFile: string): string {
  const path = join(dir, "policy.json");
  writeFileSync(path, JSON.stringify({ egressAllow: EGRESS, brokers: [{ ...NPM, tokenFile }] }));
  return path;
}

void test("the default probe counts a token file the broker would refuse, without reading it, and passes for a usable one", (t) => {
  const dir = directory(t);
  const good = join(dir, "good");
  writeFileSync(good, "npm_secret\n");
  chmodSync(good, 0o600);
  assert.equal(devToolsCheck({ policyPath: policyWith(dir, good) }).status, "pass");

  const open = join(dir, "open");
  writeFileSync(open, "npm_secret\n");
  chmodSync(open, 0o644);
  const link = join(dir, "link");
  symlinkSync(good, link);
  for (const tokenFile of [open, link, join(dir, "absent")]) {
    const result = devToolsCheck({ policyPath: policyWith(dir, tokenFile) });
    assert.equal(result.status, "warn", tokenFile);
    assert.match(result.detail, /1 file-token capability\(ies\) name a token file the broker would refuse/);
    assert.equal(result.detail.includes(tokenFile), false);
    assert.equal(result.detail.includes("npm_secret"), false);
    assert.match(result.fix ?? "", /mode 0600 or 0400/);
  }
});
