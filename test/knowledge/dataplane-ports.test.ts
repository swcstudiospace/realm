import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateFile } from "../../src/knowledge/dataplane-ports.js";

void test("runtime state survives a restart, and state that cannot be read never starts an unconfined session", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "realm-dataplane-state-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const first = openStateFile(dir, "s1");
  // A copy: the assertion narrows what it is given, and the state is written below.
  assert.deepEqual({ ...first.state }, { applied: null, previous: null, confirmed: true, blockedEpoch: null, grants: [], stopped: [] });
  first.state.blockedEpoch = 3;
  first.save();
  first.state.stopped = ["s1:web"];
  first.save();
  const second = openStateFile(dir, "s1");
  assert.equal(second.state.blockedEpoch, 3);
  assert.deepEqual(second.state.stopped, ["s1:web"]);
  writeFileSync(join(dir, "runtime", "s1.dataplane.json"), "{torn");
  assert.throws(() => openStateFile(dir, "s1"), SyntaxError);
  mkdirSync(join(dir, "runtime", "s2.dataplane.json"));
  assert.throws(() => openStateFile(dir, "s2"), { code: "EISDIR" });
});
