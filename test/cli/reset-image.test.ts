// The image a recreated sandbox actually runs (FF-S-9): read back from the engine's record of the container, never echoed from
// the configuration.

import { test } from "node:test";
import assert from "node:assert/strict";
import { recreatedImageReference } from "../../src/cli/reset-image.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";

const NAME = "registry.example.com/realm/workload";
const PINNED = `${NAME}@sha256:${"1".repeat(64)}`;

function refusedWith(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

void test("the reference is the configured name at the digest the engine reports, and the container asked for is the session's", async () => {
  const asked: string[] = [];
  const reference = await recreatedImageReference({
    image: PINNED,
    sessionId: "p0123456789ab",
    inspectContainer: (name) => {
      asked.push(name);
      return Promise.resolve({ ImageDigest: `sha256:${"1".repeat(64)}` });
    },
  });
  assert.equal(reference, PINNED);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]?.endsWith("p0123456789ab"));
});

void test("a container created from another image reports a reference that is not the pinned one", async () => {
  const reference = await recreatedImageReference({
    image: PINNED,
    sessionId: "p0123456789ab",
    inspectContainer: () => Promise.resolve({ ImageDigest: `sha256:${"2".repeat(64)}` }),
  });
  assert.notEqual(reference, PINNED);
  assert.equal(reference, `${NAME}@sha256:${"2".repeat(64)}`);
});

void test("an absent container, a missing or malformed digest and an unpinned configured image are refused", async () => {
  const via = (inspect: unknown, image = PINNED): Promise<string> =>
    recreatedImageReference({ image, sessionId: "p0123456789ab", inspectContainer: () => Promise.resolve(inspect) });
  await assert.rejects(via(null), refusedWith("REALM_NOT_ACTIVE"));
  await assert.rejects(via({}), refusedWith("SCHEMA_INVALID"));
  await assert.rejects(via({ ImageDigest: "sha256:short" }), refusedWith("SCHEMA_INVALID"));
  await assert.rejects(via({ ImageDigest: `sha256:${"1".repeat(64)}` }, NAME), refusedWith("SCHEMA_INVALID"));
});
