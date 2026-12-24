// realm checkpoint restore --phase (FF-S-2): the argument shape and the lineage lookup that turns a boundary key into the
// checkpoint a restore names. The restore itself is the library's, covered by the checkpoint suites.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRewindArgs, rewindCheckpointId } from "../../src/cli/checkpoint-rewind.js";
import { RealmError } from "../../src/core/errors.js";
import { LineageStore } from "../../src/session/lineage.js";

const SESSION = "p0123456789ab";

void test("restore --phase: the accepted shapes, in any flag order", () => {
  assert.deepEqual(parseRewindArgs(["restore", "--workspace", "/work/app", "--phase", "plan"]), {
    workspace: "/work/app",
    phase: "plan",
  });
  assert.deepEqual(
    parseRewindArgs(["restore", "--iteration", "2", "--phase", "plan", "--label", "end", "--workspace", "/work/app"]),
    { workspace: "/work/app", phase: "plan", label: "end", iteration: "2" },
  );
});

void test("restore --phase: every other shape is not a rewind", () => {
  const bad: string[][] = [
    ["restore", "--workspace", "/work/app", "--id", "c1"],
    ["restore", "--workspace", "/work/app", "--phase", "plan", "--id", "c1"],
    ["restore", "--workspace", "relative", "--phase", "plan"],
    ["restore", "--workspace", "/work/app", "--phase", "has space"],
    ["restore", "--workspace", "/work/app", "--phase", "plan", "--label", "a/b"],
    ["restore", "--workspace", "/work/app", "--phase", "plan", "--iteration", "../x"],
    ["restore", "--workspace", "/work/app", "--phase", "plan", "--phase", "again"],
    ["restore", "--phase", "plan"],
    ["restore", "--workspace", "/work/app", "--phase"],
    ["create", "--workspace", "/work/app", "--phase", "plan"],
  ];
  for (const words of bad) {
    assert.equal(parseRewindArgs(words), undefined, words.join(" "));
  }
});

function stateOf(t: TestContext): string {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "realm-rewind-")));
  t.after(() => {
    rmSync(state, { recursive: true, force: true });
  });
  return state;
}

void test("restore --phase: the key resolves to the latest boundary of that phase, label and iteration", (t) => {
  const state = stateOf(t);
  const store = new LineageStore(state, SESSION);
  const digest = "a".repeat(64);
  store.add({ kind: "boundary", checkpointId: "bnd-one", contentDigest: digest, phase: "build" });
  store.add({ kind: "boundary", checkpointId: "bnd-two", contentDigest: digest, phase: "build", iteration: "2" });
  store.add({ kind: "boundary", checkpointId: "bnd-three", contentDigest: digest, phase: "build", label: "end" });
  store.add({ kind: "create", checkpointId: "plain", contentDigest: digest });

  assert.equal(rewindCheckpointId(state, SESSION, { workspace: "/w", phase: "build" }), "bnd-one");
  assert.equal(rewindCheckpointId(state, SESSION, { workspace: "/w", phase: "build", iteration: "2" }), "bnd-two");
  assert.equal(rewindCheckpointId(state, SESSION, { workspace: "/w", phase: "build", label: "end" }), "bnd-three");
  // A key with no boundary, and a checkpoint that is not a boundary, are refused.
  for (const args of [
    { workspace: "/w", phase: "deploy" },
    { workspace: "/w", phase: "build", iteration: "3" },
    { workspace: "/w", phase: "plain" },
  ]) {
    assert.throws(
      () => rewindCheckpointId(state, SESSION, args),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  }
});
