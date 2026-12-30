import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The installed Omp shim (adapters/omp/index.js) when the extension it names cannot be loaded. Omp carries on without an
// extension whose load fails, so the shim itself has to hold the guard. dist/test/omp is three levels below the root.
const SHIM = fileURLToPath(new URL("../../../adapters/omp/index.js", import.meta.url));

interface Verdict {
  readonly block: boolean;
  readonly reason: string;
}

type Shim = (pi: { on(event: string, handler: (...args: never[]) => unknown): void }) => Promise<void>;

async function installedShim(t: TestContext): Promise<Shim> {
  const dir = mkdtempSync(join(tmpdir(), "realm-omp-shim-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const missing = JSON.stringify(pathToFileURL(join(dir, "gone", "extension.js")).href);
  const path = join(dir, "index.mjs");
  writeFileSync(path, readFileSync(SHIM, "utf8").replace("@realm:extension-url@", missing));
  // The module under test is the file written above, so it can only be imported at run time.
  const loaded = (await import(pathToFileURL(path).href)) as { default: Shim };
  return loaded.default;
}

function hostEnv(t: TestContext, values: Readonly<Record<string, string>>): void {
  for (const name of ["REALM_OMP_ENABLED", "REALM_OMP_SANDBOX"]) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = before;
      }
    });
    Reflect.deleteProperty(process.env, name);
  }
  Object.assign(process.env, values);
}

void test("a shim whose extension is missing blocks every tool that could change something, and says why", async (t) => {
  hostEnv(t, {});
  const shim = await installedShim(t);
  const handlers = new Map<string, (...args: never[]) => unknown>();
  await shim({ on: (event, handler) => void handlers.set(event, handler) });
  const guard = handlers.get("tool_call") as unknown as (call: { toolName: unknown }) => Verdict | undefined;

  for (const toolName of ["bash", "write", "edit", "eval", "ast_edit", "task", "mcp__files_write", undefined]) {
    const verdict = guard({ toolName });
    assert.equal(verdict?.block, true, String(toolName));
    assert.match(verdict.reason, /failed to load \(ERR_MODULE_NOT_FOUND\)/);
    assert.match(verdict.reason, /realm doctor/);
  }
  for (const toolName of ["read", "grep", "glob", "yield"]) {
    assert.equal(guard({ toolName }), undefined, toolName);
  }

  const notices: string[] = [];
  const start = handlers.get("session_start") as unknown as (event: unknown, ctx: { ui: { notify(message: string): void } }) => void;
  start({}, { ui: { notify: (message) => notices.push(message) } });
  assert.equal(notices.length, 1);
});

void test("a shim whose plugin or sandbox is switched off by the operator fails the load and blocks nothing", async (t) => {
  for (const values of [{ REALM_OMP_ENABLED: "0" }, { REALM_OMP_SANDBOX: "off" }]) {
    await t.test(JSON.stringify(values), async (inner) => {
      hostEnv(inner, values);
      const shim = await installedShim(inner);
      const events: string[] = [];
      await assert.rejects(shim({ on: (event) => void events.push(event) }), { code: "ERR_MODULE_NOT_FOUND" });
      assert.deepEqual(events, []);
    });
  }
});
