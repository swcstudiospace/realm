import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExports } from "../../src/daemon/dataplane-export.js";
import { bindRoot } from "../../src/fs/root.js";
import { createLogger } from "../../src/observe/logger.js";
import { fakeDataplane } from "../support/fake-dataplane.js";

const states: Record<string, string> = { claim: "scanning", flag: "flagged", release: "released" };

void test("only the scanned bytes are delivered, and a secret is held back until an operator releases it", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-export-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, "clean.txt"), "hello");
  writeFileSync(join(root, "key.txt"), `AKIA${"A".repeat(16)}`);
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: String(input["path"]), state: "quarantined", data: input }),
    act: (record, action) => ({ ...record, state: states[action] ?? record.state }),
  });
  const exports = createExports({ stateDir: join(root, "state"), client: fake.client, logger: createLogger({ sink: { write: () => true }, level: "error", now: () => new Date() }) });
  const request = { sessionId: "s1", boundRoot: bindRoot(root), credentialAllow: [] };

  const clean = await exports.export({ ...request, path: "clean.txt", destination: join(root, "out", "clean.txt") });
  assert.equal(clean.delivered, true);
  assert.equal(readFileSync(join(root, "out", "clean.txt"), "utf8"), "hello");

  const destination = join(root, "out", "key.txt");
  const held = await exports.export({ ...request, path: "key.txt", destination });
  assert.equal(held.state, "flagged");
  assert.equal(existsSync(destination), false);

  writeFileSync(join(root, "key.txt"), "changed after the scan");
  const record = fake.records.get("key.txt");
  assert.ok(record);
  fake.records.set("key.txt", { ...record, state: "released" });
  await exports.tick();
  assert.equal(readFileSync(destination, "utf8"), `AKIA${"A".repeat(16)}`);
});

void test("Given a release is retried, When the destination already has the digest, Then no second copy is made.", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-export-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, "clean.txt"), "hello");
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: String(input["path"]), state: "quarantined", data: input }),
    act: (record, action) => ({ ...record, state: states[action] ?? record.state }),
  });
  const exports = createExports({ stateDir: join(root, "state"), client: fake.client, logger: createLogger({ sink: { write: () => true }, level: "error", now: () => new Date() }) });
  const request = { sessionId: "s1", boundRoot: bindRoot(root), credentialAllow: [], path: "clean.txt", destination: join(root, "out", "clean.txt") };

  await exports.export(request);
  const first = statSync(request.destination).ino;
  const again = await exports.export(request);
  assert.equal(again.delivered, true);
  assert.equal(statSync(request.destination).ino, first);
  assert.deepEqual(readdirSync(join(root, "out")), ["clean.txt"]);
});
