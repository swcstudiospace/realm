// A file-token capability's token file must lie outside every workspace root (Realm 20, E9): a file under a root is readable by
// the agent through the workspace mount. The policy loader refuses it at load, on canonical paths.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { loadPolicyFile } from "../../src/core/policy.js";

function policyWith(dir: string, root: string, tokenFile: string): string {
  const path = join(dir, "policy", "policy.json");
  writeFileSync(
    path,
    JSON.stringify({
      workspaceRoots: [root],
      brokers: [{ id: "npm", kind: "file-token", tokenFile, hosts: ["registry.npmjs.org"], paths: ["/"] }],
    }),
  );
  return path;
}

function refusal(path: string): string | undefined {
  try {
    loadPolicyFile(path);
  } catch (error: unknown) {
    return error instanceof RealmError ? error.code : "not a RealmError";
  }
  return undefined;
}

void test("a token file inside a workspace root, named directly, through a symbolic link, or not yet created, is refused POLICY_DENIED at load", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-token-location-")));
  try {
    const root = join(dir, "ws");
    mkdirSync(root);
    mkdirSync(join(dir, "policy"));
    mkdirSync(join(dir, "host"));
    writeFileSync(join(root, "npm-token"), "secret\n", { mode: 0o600 });
    symlinkSync(root, join(dir, "host", "alias"));
    assert.equal(refusal(policyWith(dir, root, join(root, "npm-token"))), "POLICY_DENIED", "named directly");
    assert.equal(refusal(policyWith(dir, root, join(root, "later", "npm-token"))), "POLICY_DENIED", "not created yet");
    assert.equal(refusal(policyWith(dir, root, join(dir, "host", "alias", "npm-token"))), "POLICY_DENIED", "through a symbolic link into the root");
    assert.equal(refusal(policyWith(dir, join(dir, "host", "alias"), join(root, "npm-token"))), "POLICY_DENIED", "root spelled through a link");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a token file outside every workspace root loads, whether or not it exists yet, and a sibling directory with the root's name as a prefix is outside", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-token-location-")));
  try {
    const root = join(dir, "ws");
    mkdirSync(root);
    mkdirSync(join(dir, "policy"));
    mkdirSync(join(dir, "ws-tokens"));
    assert.equal(refusal(policyWith(dir, root, join(dir, "ws-tokens", "npm-token"))), undefined, "sibling with a shared name prefix");
    assert.equal(refusal(policyWith(dir, root, join(dir, "absent-dir", "npm-token"))), undefined, "absent location");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
