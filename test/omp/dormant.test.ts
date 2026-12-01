import assert from "node:assert/strict";
import { test } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { proveDormantLoad } from "../../src/omp/dormant.js";
import type { DormantLoadProof } from "../../src/omp/dormant-types.js";

// U3 (SPE-42342): the Omp dormant load path is machine-free by
// construction. These tests are hermetic: the closure under proof is a
// literal copied from the current src/omp/extension.ts import list
// (lines 19-41), never read from the file at test time, so the suite
// stays independent of the file it describes. The shape under test comes
// from src/omp/dormant-types.ts; the attach edge is the extension's own
// daemon attach import, createDaemonAttach from ../host/attach.js.

const EXTENSION_IMPORTS: readonly string[] = [
  "../daemon/launch.js",
  "node:url",
  "../daemon/client.js",
  "../daemon/channel.js",
  "../runtime/host-paths.js",
  "../session/paths.js",
  "../core/errors.js",
  "../core/package-version.js",
  "../host/attach.js",
  "../host/boot.js",
  "../host/boot-observer.js",
  "../host/manifest.js",
  "../observe/ids.js",
  "../observe/logger.js",
  "../observe/log-file.js",
  "./plugin.js",
];

const DORMANT_PROOF: DormantLoadProof = { machineImports: [], machineLatencyMs: 0, attachServed: true };

function isPolicyDeniedNaming(swallowed: unknown, named: string): boolean {
  return (
    swallowed instanceof RealmError &&
    swallowed.code === "POLICY_DENIED" &&
    !swallowed.retryable &&
    swallowed.causeCode === undefined &&
    swallowed.message.includes(named)
  );
}

void test("the current extension import list proves dormant: no machine imports, zero latency, attach served", () => {
  assert.deepEqual(proveDormantLoad(EXTENSION_IMPORTS), DORMANT_PROOF);
});

void test("a provider function returning the same closure proves the same proof", () => {
  assert.deepEqual(proveDormantLoad(() => EXTENSION_IMPORTS), DORMANT_PROOF);
});

void test("canonical src/ closure names (with the attach module in src/ form) prove the same proof", () => {
  const canonical = EXTENSION_IMPORTS.map((entry) =>
    entry === "../host/attach.js" ? "src/host/attach.ts" : entry,
  );
  assert.deepEqual(proveDormantLoad(canonical), DORMANT_PROOF);
});

void test("a synthetic src/machine edge refuses POLICY_DENIED naming the offending import", () => {
  assert.throws(
    () => proveDormantLoad([...EXTENSION_IMPORTS, "src/machine/lifecycle.ts"]),
    (error: unknown) => isPolicyDeniedNaming(error, "src/machine/lifecycle.ts"),
  );
});

void test("a src/autonogrammer edge refuses the same way, case-insensitively", () => {
  assert.throws(
    () => proveDormantLoad([...EXTENSION_IMPORTS, "SRC/Autonogrammer/session.js"]),
    (error: unknown) => isPolicyDeniedNaming(error, "SRC/Autonogrammer/session.js"),
  );
});

void test("a machine edge written as the entry's own relative specifier refuses too", () => {
  assert.throws(
    () => proveDormantLoad([...EXTENSION_IMPORTS, "../machine/lifecycle.js"]),
    (error: unknown) => isPolicyDeniedNaming(error, "../machine/lifecycle.js"),
  );
});

void test("a closure with no attach edge refuses POLICY_DENIED: dormancy needs the real attach path", () => {
  const withoutAttach = EXTENSION_IMPORTS.filter((entry) => entry !== "../host/attach.js");
  assert.throws(
    () => proveDormantLoad(withoutAttach),
    (error: unknown) => isPolicyDeniedNaming(error, "src/host/attach"),
  );
});

void test("an empty closure refuses POLICY_DENIED rather than proving nothing", () => {
  assert.throws(
    () => proveDormantLoad([]),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
  );
});
