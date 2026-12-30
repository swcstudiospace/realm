// A real Node child: SIGUSR1 opens the inspector unless the process refuses it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const MODULE_URL = new URL("../../src/core/inspector-signal.js", import.meta.url).href;

void test("SIGUSR1 does not open the inspector of a process that refuses it", async (t) => {
  const script =
    `import { refuseInspectorSignal } from ${JSON.stringify(MODULE_URL)};` +
    `refuseInspectorSignal(); process.stdin.on("end", () => process.exit(0)).resume();` +
    `process.stdout.write("ready");`;
  const child = spawn(process.execPath, ["--inspect-port=0", "--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = once(child, "exit");
  await once(child.stdout, "data");
  assert.equal(child.kill("SIGUSR1"), true);
  // Node announces an inspector within milliseconds of the signal; nothing signals its absence.
  await delay(500);
  child.stdin.end();
  const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
  assert.deepEqual([code, signal], [0, null], stderr);
  assert.doesNotMatch(stderr, /Debugger listening/);
});
