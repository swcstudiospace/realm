// The daemon's drain of the anchor queues with no live session (anchor-drain.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointLedger } from "../../src/audit/checkpoint-chain.js";
import { startAnchorDrain } from "../../src/daemon/anchor-drain.js";
import { nullLogger } from "../../src/observe/logger.js";
import { pollUntil } from "../support/timing.js";

void test("a queue with nothing due is left alone and is published once its retry is due", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-drain-"));
  let nowMs = Date.parse("2026-10-21T09:30:00.000Z");
  const clock = (): Date => new Date(nowMs);
  new CheckpointLedger({ stateDir, sessionId: "sess-gone", now: clock }).enqueueAnchorDigest({
    kind: "metrics",
    digestSha256: "a".repeat(64),
    pseudonym: "0".repeat(16),
  });
  let publishes = 0;
  const stop = startAnchorDrain({
    stateDir,
    publisher: () => {
      publishes += 1;
      return publishes === 1 ? Promise.reject(new Error("unreachable")) : Promise.resolve({ signature: "sig" });
    },
    clock,
    isLive: () => false,
    logger: nullLogger,
    intervalMs: 1,
  });
  // The drain's timer is unref'd, so the test holds the loop open itself.
  const keepAlive = setInterval(() => undefined, 1_000);
  t.after(() => {
    stop();
    clearInterval(keepAlive);
    rmSync(stateDir, { recursive: true, force: true });
  });
  await pollUntil(() => publishes === 1, "the first publish");
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(publishes, 1, "the job is not retried before it is due");
  nowMs += 60_000;
  await pollUntil(() => publishes === 2, "the retry once due");
});
