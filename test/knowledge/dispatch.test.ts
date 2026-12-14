import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness, refusal, type Harness } from "../support/fake-tools.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";

// Phase 96 (V15-KNOW): the knowledge tools end to end through the shared dispatcher —
// schema validation, the admission/result audit pair, host-local content. The harness
// passes no skillDirs, so the skills tools read no directory; lessons come from the
// harness state directory and kb_search from its real workspace.

function expectDone(outcome: ToolOutcome, tool: string): void {
  assert.equal(outcome.outcome, "done");
  if (outcome.tool !== tool) {
    assert.fail(`expected a done ${tool}`);
  }
}

function seedLessons(h: Harness): void {
  const lessons = join(h.stateDir, "knowledge", "lessons");
  mkdirSync(lessons, { recursive: true });
  writeFileSync(join(lessons, "lock-race.md"), "The lock race fix: hold the mutex across the check.\n");
}

void test("V15-KNOW: kb_search runs end to end over the bound workspace between its audit lines", async (t) => {
  const h = makeHarness(t);
  writeFileSync(join(h.ws, "notes.md"), "remember the needle protocol\n");
  writeFileSync(join(h.ws, "code.ts"), "needle in code is not knowledge\n");
  const outcome = await h.dispatcher.call({ kb_search: { query: "NEEDLE" } });
  expectDone(outcome, "kb_search");
  if (outcome.outcome !== "done" || outcome.tool !== "kb_search") {
    assert.fail("expected a done kb_search");
  }
  assert.deepEqual(outcome.value.hits.map((hit) => hit.name), ["notes.md"]);
  assert.match(outcome.value.hits[0]?.excerpt ?? "", /needle protocol/);
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.auditLines()[0]?.["tool"], "kb_search");
});

void test("V15-KNOW: lessons_search and lessons_read serve the state directory lessons", async (t) => {
  const h = makeHarness(t);
  seedLessons(h);
  const searched = await h.dispatcher.call({ lessons_search: { query: "lock race" } });
  expectDone(searched, "lessons_search");
  if (searched.outcome !== "done" || searched.tool !== "lessons_search") {
    assert.fail("expected a done lessons_search");
  }
  assert.deepEqual(searched.value.hits.map((hit) => hit.name), ["lock-race"]);
  const read = await h.dispatcher.call({ lessons_read: { name: "lock-race" } });
  expectDone(read, "lessons_read");
  if (read.outcome !== "done" || read.tool !== "lessons_read" || read.value.status !== "found") {
    assert.fail("expected a found lessons_read");
  }
  assert.match(read.value.content, /hold the mutex/);
  assert.deepEqual(h.phases(), ["admission", "result", "admission", "result"]);
});

void test("V15-KNOW: with no skill directories configured the skills tools are empty and absent, not errors", async (t) => {
  const h = makeHarness(t);
  const listed = await h.dispatcher.call({ skills_list: {} });
  expectDone(listed, "skills_list");
  if (listed.outcome !== "done" || listed.tool !== "skills_list") {
    assert.fail("expected a done skills_list");
  }
  assert.deepEqual(listed.value, { skills: [] });
  const read = await h.dispatcher.call({ skills_read: { name: "greploop" } });
  expectDone(read, "skills_read");
  if (read.outcome !== "done" || read.tool !== "skills_read") {
    assert.fail("expected a done skills_read");
  }
  assert.deepEqual(read.value, { status: "absent", name: "greploop" });
});

void test("V15-KNOW: a knowledge name with a separator is refused SCHEMA_INVALID at the schema stage", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ skills_read: { name: "../secret" } });
  assert.deepEqual(outcome, refusal(null, "SCHEMA_INVALID", false));
  assert.deepEqual(h.phases(), [], "a schema refusal writes no audit line");
});

void test("V15-KNOW: a knowledge call runs while not active, like status (host-local, read-only)", async (t) => {
  const h = makeHarness(t, { state: "error" });
  seedLessons(h);
  const outcome = await h.dispatcher.call({ lessons_search: { query: "mutex" } });
  expectDone(outcome, "lessons_search");
});

// Muse F-4 disposition (PR 357): kb_search follows the read handler exactly. Both map to the
// fs.read capability (src/capability/admit.ts), both serve the bound workspace host-side, and
// neither is state-gated — while read returns whole files, kb_search returns at most 20
// 200-character markdown excerpts, so it exposes strictly less than the read its profile
// already grants. This pins that parity in a non-active state instead of gating kb_search alone.
void test("V15-KNOW: kb_search mirrors read exactly while not active (no state gate, same workspace)", async (t) => {
  const h = makeHarness(t, { state: "error" });
  writeFileSync(join(h.ws, "notes.md"), "remember the needle protocol\n");
  const read = await h.dispatcher.call({ read: { path: "notes.md", maxBytes: 1024 } });
  expectDone(read, "read");
  const searched = await h.dispatcher.call({ kb_search: { query: "needle" } });
  expectDone(searched, "kb_search");
  if (searched.outcome !== "done" || searched.tool !== "kb_search") {
    assert.fail("expected a done kb_search");
  }
  assert.deepEqual(searched.value.hits.map((hit) => hit.name), ["notes.md"]);
});
