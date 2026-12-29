import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createExports } from "../../src/daemon/dataplane-export.js";
import { readStateRecords } from "../../src/daemon/state-records.js";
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

function exporting(t: TestContext, answer: (action: string) => string | undefined = (action) => states[action]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-export-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, "a.txt"), "hello");
  writeFileSync(join(root, "b.txt"), "hello");
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: String(input["path"]), state: "quarantined", data: input }),
    act: (record, action) => {
      const state = answer(action);
      return state === undefined ? undefined : { ...record, state };
    },
  });
  const warnings: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line: string) => {
        warnings.push(line);
        return true;
      },
    },
    level: "warn",
    now: () => new Date(0),
  });
  const quarantine = join(root, "state", "quarantine");
  const exports = createExports({ stateDir: join(root, "state"), client: fake.client, logger });
  const request = { sessionId: "s1", boundRoot: bindRoot(root), credentialAllow: [], path: "a.txt", destination: join(root, "out", "a.txt") };
  const blobs = (): string[] => readdirSync(quarantine).filter((name) => name.endsWith(".blob"));
  return { root, fake, warnings, exports, request, quarantine, blobs };
}

const refusedAs =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("only an ordinary, permitted workspace file may be exported, to a normalized absolute destination", async (t) => {
  const { root, fake, exports, request } = exporting(t);
  writeFileSync(join(root, ".env"), "SECRET=1");
  mkdirSync(join(root, "dir"));
  for (const destination of ["out/a.txt", `${root}/out/../a.txt`, `${root}/out/`]) {
    await assert.rejects(exports.export({ ...request, destination }), refusedAs("SCHEMA_INVALID"), destination);
  }
  await assert.rejects(exports.export({ ...request, path: "absent.txt" }), refusedAs("SCHEMA_INVALID"));
  // Not a regular file: the canonical open refuses it as an escape, like a read does.
  await assert.rejects(exports.export({ ...request, path: "dir" }), refusedAs("PATH_ESCAPE"));
  await assert.rejects(exports.export({ ...request, path: ".env" }), refusedAs("CREDENTIAL_PATH_DENIED"));
  assert.equal(fake.records.size, 0);
});

void test("a delivery never overwrites a different file or follows a symlinked parent", async (t) => {
  const { root, fake, warnings, exports, request } = exporting(t);
  mkdirSync(join(root, "out"));
  writeFileSync(request.destination, "theirs");
  const taken = await exports.export(request);
  assert.equal(taken.delivered, false);
  assert.equal(readFileSync(request.destination, "utf8"), "theirs");

  symlinkSync(join(root, "out"), join(root, "link"));
  const linked = await exports.export({ ...request, path: "b.txt", destination: join(root, "link", "b.txt") });
  assert.equal(linked.delivered, false);
  assert.equal(existsSync(join(root, "out", "b.txt")), false);
  assert.equal(warnings.filter((line) => line.includes("dataplane.artefact_destination_taken")).length, 2);
  assert.equal(fake.emitted.length, 0);

  // Both stay held and go out once the way is clear.
  rmSync(request.destination);
  await exports.tick();
  assert.equal(readFileSync(request.destination, "utf8"), "hello");
});

void test("a delivery makes no directory beyond a symlinked parent", async (t) => {
  const { root, exports, request } = exporting(t);
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, "link"));
  const result = await exports.export({ ...request, destination: join(root, "link", "made", "deeper", "a.txt") });
  assert.equal(result.delivered, false);
  assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
});

void test("a parent swapped for a symlink during a delivery never leads it elsewhere", async (t) => {
  for (const stage of ["checked", "pinned"] as const) {
    const { root, fake, request } = exporting(t);
    const out = join(root, "out");
    mkdirSync(join(root, "elsewhere"));
    const exports = createExports({
      stateDir: join(root, "state"),
      client: fake.client,
      logger: createLogger({ sink: { write: () => true }, level: "error", now: () => new Date(0) }),
      stageHook: (reached) => {
        if (reached === stage) {
          renameSync(out, join(root, "moved"));
          symlinkSync(join(root, "elsewhere"), out);
        }
      },
    });
    const result = await exports.export(request);
    assert.deepEqual(readdirSync(join(root, "elsewhere")), [], stage);
    // Before the pin the swap is refused; after it the delivery stays in the directory that was checked.
    assert.equal(result.delivered, stage === "pinned", stage);
    assert.deepEqual(readdirSync(join(root, "moved")), stage === "pinned" ? ["a.txt"] : [], stage);
  }
});

void test("a destination that is a directory or a FIFO is left alone without being read", async (t) => {
  const { root, exports, request } = exporting(t);
  mkdirSync(join(root, "out", "a.txt"), { recursive: true });
  assert.equal((await exports.export(request)).delivered, false);
  const fifo = join(root, "out", "fifo");
  execFileSync("mkfifo", [fifo]);
  assert.equal((await exports.export({ ...request, path: "b.txt", destination: fifo })).delivered, false);
});

void test("a held destination through a symlink and .. is never delivered to", async (t) => {
  const { root, fake, exports, request, quarantine } = exporting(t, (action) => (action === "claim" ? "scanning" : undefined));
  await exports.export(request);
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, "link"));
  const heldFile = readdirSync(quarantine).find((name) => name.endsWith(".json"));
  assert.ok(heldFile);
  const held = JSON.parse(readFileSync(join(quarantine, heldFile), "utf8")) as { destination: string };
  // Spelled out: join() would collapse the "..", leaving a plain destination with nothing to refuse.
  held.destination = `${root}/link/../evil/a.txt`;
  writeFileSync(join(quarantine, heldFile), JSON.stringify(held));
  const record = fake.records.get("a.txt");
  assert.ok(record);
  fake.records.set("a.txt", { ...record, state: "released" });
  await exports.tick();
  assert.equal(existsSync(join(root, "evil", "a.txt")), false);
  assert.equal(existsSync(join(root, "evil")), false);
});

void test("a state directory that cannot be listed is damaged, and an absent one is empty", (t) => {
  const { root } = exporting(t);
  const file = join(root, "not-a-directory");
  writeFileSync(file, "");
  let damaged = 0;
  const count = (): void => {
    damaged += 1;
  };
  assert.deepEqual(readStateRecords(join(root, "absent"), () => true, count), []);
  assert.equal(damaged, 0);
  assert.deepEqual(readStateRecords(file, () => true, count), []);
  assert.equal(damaged, 1);
});

void test("an export substrate refuses to record leaves no bytes in quarantine", async (t) => {
  const { fake, exports, request, blobs } = exporting(t);
  fake.client.create = () => Promise.resolve({ ok: false });
  await assert.rejects(exports.export(request), refusedAs("POLICY_DENIED"));
  assert.deepEqual(blobs(), []);
});

void test("a damaged held file is skipped and the other artefacts still go out", async (t) => {
  const { fake, warnings, exports, request, quarantine } = exporting(t, (action) => (action === "claim" ? "scanning" : undefined));
  await exports.export(request);
  writeFileSync(join(quarantine, "0.json"), "{\"key\":");
  const record = fake.records.get("a.txt");
  assert.ok(record);
  fake.records.set("a.txt", { ...record, state: "released" });
  await exports.tick();
  assert.equal(readFileSync(request.destination, "utf8"), "hello");
  assert.ok(warnings.some((line) => line.includes("dataplane.state_record_unreadable")));
});

void test("bytes two artefacts share are kept until the last one is delivered or destroyed", async (t) => {
  const { root, fake, exports, request, blobs } = exporting(t, (action) => (action === "claim" ? "scanning" : undefined));
  // A release the policy refuses keeps the artefact held.
  const first = await exports.export(request);
  assert.equal(first.state, "scanning");
  assert.equal(first.delivered, false);
  await exports.export({ ...request, path: "b.txt", destination: join(root, "out", "b.txt"), retentionSeconds: 60 });
  assert.equal(fake.records.get("b.txt")?.data["retentionSeconds"], 60);
  assert.equal(blobs().length, 1);

  const a = fake.records.get("a.txt");
  const b = fake.records.get("b.txt");
  assert.ok(a);
  assert.ok(b);
  fake.records.set("a.txt", { ...a, state: "destroyed" });
  await exports.tick();
  assert.equal(blobs().length, 1);
  fake.records.set("b.txt", { ...b, state: "destroyed" });
  await exports.tick();
  assert.equal(blobs().length, 0);
  assert.equal(existsSync(join(root, "out")), false);
});

void test("quarantined bytes changed on disk, or a record substrate lost, deliver nothing", async (t) => {
  const { fake, warnings, exports, request, quarantine, blobs } = exporting(t, (action) => (action === "claim" ? "scanning" : undefined));
  await exports.tick();
  await exports.export(request);
  const record = fake.records.get("a.txt");
  assert.ok(record);
  fake.records.delete("a.txt");
  await exports.tick();
  assert.equal(warnings.filter((line) => line.includes("dataplane.artefact_tick_failed")).length, 1);

  fake.records.set("a.txt", { ...record, state: "released" });
  writeFileSync(join(quarantine, blobs()[0] ?? ""), "tampered");
  await exports.tick();
  assert.equal(warnings.filter((line) => line.includes("dataplane.artefact_tick_failed")).length, 2);
  assert.equal(existsSync(request.destination), false);
});
