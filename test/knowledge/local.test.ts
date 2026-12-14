import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import {
  listSkills,
  readLesson,
  readSkill,
  resolveSkillDirs,
  searchKb,
  searchLessons,
} from "../../src/knowledge/local.js";

// Phase 96 (V15-KNOW): the host-local knowledge reader. Every case runs over a real
// temporary tree: pinned reads, the caps, absent directories as empty results, and
// name/symlink refusals with their catalogue codes.

function makeBase(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-knowledge-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function writeSkill(dir: string, name: string, body: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), body);
}

function throwsCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof RealmError && error.code === code;
}

void test("V15-KNOW: resolveSkillDirs keeps absolute REALM_SKILL_DIRS entries and drops the rest", () => {
  assert.deepEqual(resolveSkillDirs({ REALM_SKILL_DIRS: "/a/skills:relative:/b/skills:" }), [
    "/a/skills",
    "/b/skills",
  ]);
});

void test("V15-KNOW: resolveSkillDirs defaults to the Omp and agents roots under HOME", () => {
  assert.deepEqual(resolveSkillDirs({ HOME: "/home/op" }), [
    "/home/op/.omp/agent/skills",
    "/home/op/.omp/agent/managed-skills",
    "/home/op/.agents/skills",
  ]);
  assert.deepEqual(resolveSkillDirs({}), []);
  assert.deepEqual(resolveSkillDirs({ REALM_SKILL_DIRS: "relative/only", HOME: "also-relative" }), []);
});

void test("V15-KNOW: listSkills reports directory and flat skills with frontmatter descriptions", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  writeSkill(dir, "alpha", "---\nname: alpha\ndescription: >\n  Does alpha\n  things well\n---\nbody\n");
  writeFileSync(join(dir, "beta.md"), "---\ndescription: Beta helper\n---\nbody\n");
  mkdirSync(join(dir, "not-a-skill"), { recursive: true });
  writeFileSync(join(dir, "notes.txt"), "not markdown");
  assert.deepEqual(listSkills([dir]), {
    skills: [
      { name: "alpha", description: "Does alpha things well" },
      { name: "beta", description: "Beta helper" },
    ],
  });
});

void test("V15-KNOW: listSkills filters by query over name and description, case-insensitively", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  writeSkill(dir, "alpha", "---\ndescription: Deploys widgets\n---\n");
  writeSkill(dir, "beta", "---\ndescription: Reviews code\n---\n");
  assert.deepEqual(listSkills([dir], "WIDGET").skills.map((skill) => skill.name), ["alpha"]);
  assert.deepEqual(listSkills([dir], "beta").skills.map((skill) => skill.name), ["beta"]);
  assert.deepEqual(listSkills([dir], "absent-needle"), { skills: [] });
});

void test("V15-KNOW: the first skill directory wins a duplicate name, and an absent directory is empty", (t) => {
  const base = makeBase(t);
  const first = join(base, "first");
  const second = join(base, "second");
  writeSkill(first, "alpha", "---\ndescription: First alpha\n---\n");
  writeSkill(second, "alpha", "---\ndescription: Second alpha\n---\n");
  assert.deepEqual(listSkills([join(base, "absent"), first, second]), {
    skills: [{ name: "alpha", description: "First alpha" }],
  });
  assert.deepEqual(listSkills([join(base, "absent")]), { skills: [] });
  assert.deepEqual(listSkills([]), { skills: [] });
});

void test("V15-KNOW: listSkills caps at 50 entries", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < 55; index += 1) {
    writeFileSync(join(dir, `skill-${String(index).padStart(2, "0")}.md`), "body\n");
  }
  const list = listSkills([dir]);
  assert.equal(list.skills.length, 50);
  assert.equal(list.skills[0]?.name, "skill-00");
  assert.equal(list.skills[49]?.name, "skill-49");
});

void test("V15-KNOW: listSkills and searchLessons skip dot files that named reads would refuse", (t) => {
  const base = makeBase(t);
  const skillsDir = join(base, "skills");
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(join(skillsDir, ".hidden.md"), "---\ndescription: hidden\n---\nbody\n");
  writeFileSync(join(skillsDir, "visible.md"), "---\ndescription: visible\n---\nbody\n");
  assert.deepEqual(listSkills([skillsDir]).skills.map((skill) => skill.name), ["visible"]);
  const lessons = join(base, "lessons");
  mkdirSync(lessons, { recursive: true });
  writeFileSync(join(lessons, ".hidden.md"), "needle hidden");
  writeFileSync(join(lessons, "open.md"), "needle open");
  assert.deepEqual(searchLessons(lessons, "needle").hits.map((hit) => hit.name), ["open"]);
});

void test("V15-KNOW: readSkill reads SKILL.md, then the flat file, and reports absence", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  writeSkill(dir, "alpha", "alpha body");
  writeFileSync(join(dir, "beta.md"), "beta body");
  assert.deepEqual(readSkill([dir], "alpha"), {
    status: "found",
    name: "alpha",
    content: "alpha body",
    bytes: 10,
    truncated: false,
  });
  const beta = readSkill([dir], "beta");
  assert.equal(beta.status, "found");
  assert.deepEqual(readSkill([dir], "gamma"), { status: "absent", name: "gamma" });
  assert.deepEqual(readSkill([join(base, "absent")], "alpha"), { status: "absent", name: "alpha" });
});

void test("V15-KNOW: a named read caps at 64 KiB and reports truncation", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  writeSkill(dir, "big", "x".repeat(70 * 1024));
  const read = readSkill([dir], "big");
  assert.equal(read.status, "found");
  assert.equal(read.bytes, 64 * 1024);
  assert.equal(read.content.length, 64 * 1024);
  assert.equal(read.truncated, true);
});

void test("V15-KNOW: a name with a separator or an escape is SCHEMA_INVALID before any path is built", (t) => {
  const base = makeBase(t);
  for (const name of ["../secret", "a/b", "a\\b", ".hidden", "..", ""]) {
    assert.throws(() => readSkill([base], name), throwsCode("SCHEMA_INVALID"), name);
    assert.throws(() => readLesson(base, name), throwsCode("SCHEMA_INVALID"), name);
  }
});

void test("V15-KNOW: a symlinked SKILL.md refuses the named read with PATH_ESCAPE", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  const outside = join(base, "outside.md");
  writeFileSync(outside, "outside body");
  mkdirSync(join(dir, "alpha"), { recursive: true });
  symlinkSync(outside, join(dir, "alpha", "SKILL.md"));
  assert.throws(() => readSkill([dir], "alpha"), throwsCode("PATH_ESCAPE"));
  // A scan skips the unpinnable entry instead of refusing.
  assert.deepEqual(listSkills([dir]), { skills: [] });
});

void test("V15-KNOW: lessons search returns capped excerpts and the name lessons_read takes", (t) => {
  const base = makeBase(t);
  const lessons = join(base, "lessons");
  mkdirSync(lessons, { recursive: true });
  const filler = "word ".repeat(80);
  writeFileSync(join(lessons, "locking.md"), `${filler}the lock race fix ${filler}`);
  writeFileSync(join(lessons, "other.md"), "nothing relevant");
  writeFileSync(join(lessons, "skip.txt"), "lock race in a text file");
  const result = searchLessons(lessons, "LOCK RACE");
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.name, "locking");
  assert.ok(result.hits[0].excerpt.length <= 200);
  assert.match(result.hits[0].excerpt, /lock race fix/);
  const read = readLesson(lessons, "locking");
  assert.equal(read.status, "found");
  assert.equal(readLesson(lessons, "locking.md").status, "found");
  assert.deepEqual(readLesson(lessons, "absent"), { status: "absent", name: "absent" });
});

void test("V15-KNOW: lessons search caps at 20 hits and an absent directory is empty", (t) => {
  const base = makeBase(t);
  const lessons = join(base, "lessons");
  mkdirSync(lessons, { recursive: true });
  for (let index = 0; index < 25; index += 1) {
    writeFileSync(join(lessons, `lesson-${String(index).padStart(2, "0")}.md`), "needle here");
  }
  assert.equal(searchLessons(lessons, "needle").hits.length, 20);
  assert.deepEqual(searchLessons(join(base, "absent"), "needle"), { hits: [] });
  assert.throws(() => searchLessons(lessons, ""), throwsCode("SCHEMA_INVALID"));
});

void test("V15-KNOW: kb_search finds nested workspace markdown by relative path and nothing else", (t) => {
  const base = makeBase(t);
  const ws = join(base, "ws");
  mkdirSync(join(ws, "docs", "deep"), { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(ws, ".hidden"), { recursive: true });
  writeFileSync(join(ws, "docs", "deep", "guide.md"), "the needle guide");
  writeFileSync(join(ws, "README.md"), "no match here");
  writeFileSync(join(ws, "code.ts"), "needle in code");
  writeFileSync(join(ws, ".git", "needle.md"), "needle in git internals");
  writeFileSync(join(ws, "node_modules", "pkg", "needle.md"), "needle in deps");
  writeFileSync(join(ws, ".hidden", "needle.md"), "needle in a dot directory");
  symlinkSync(join(ws, "docs", "deep", "guide.md"), join(ws, "linked.md"));
  const result = searchKb(ws, "NEEDLE");
  assert.deepEqual(result.hits.map((hit) => hit.name), ["docs/deep/guide.md"]);
  assert.match(result.hits[0]?.excerpt ?? "", /needle guide/);
});

void test("V15-KNOW: kb_search over an absent workspace root is an empty result", (t) => {
  const base = makeBase(t);
  assert.deepEqual(searchKb(join(base, "absent"), "needle"), { hits: [] });
  assert.throws(() => searchKb(base, ""), throwsCode("SCHEMA_INVALID"));
});

void test("V15-KNOW: kb_search does not descend a symlinked directory", (t) => {
  const base = makeBase(t);
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  mkdirSync(join(outside, "deep"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(outside, "deep", "secret.md"), "needle secret");
  writeFileSync(join(ws, "real.md"), "needle real");
  symlinkSync(outside, join(ws, "link"));
  const result = searchKb(ws, "needle");
  assert.deepEqual(result.hits.map((hit) => hit.name), ["real.md"]);
});

void test("V15-KNOW: a symlinked skill directory is skipped by listSkills and refused by readSkill", (t) => {
  const base = makeBase(t);
  const dir = join(base, "skills");
  const outsideRoot = join(base, "outside-root");
  writeSkill(outsideRoot, "alpha", "outside body");
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(outsideRoot, "alpha"), join(dir, "alpha"));
  assert.deepEqual(listSkills([dir]), { skills: [] });
  assert.throws(() => readSkill([dir], "alpha"), throwsCode("PATH_ESCAPE"));
});

void test("V15-KNOW: lessons search skips a symlinked lesson file", (t) => {
  const base = makeBase(t);
  const lessons = join(base, "lessons");
  const outside = join(base, "outside.md");
  writeFileSync(outside, "needle secret");
  mkdirSync(lessons, { recursive: true });
  symlinkSync(outside, join(lessons, "linked.md"));
  writeFileSync(join(lessons, "real.md"), "needle real");
  const result = searchLessons(lessons, "needle");
  assert.deepEqual(result.hits.map((hit) => hit.name), ["real"]);
});
