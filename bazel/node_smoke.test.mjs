// Bazel smoke test: the hermetic Node.js toolchain starts and satisfies the
// package.json engines floor (>=22.13.0).
import assert from "node:assert/strict";
import { test } from "node:test";

test("node version satisfies the engines floor", () => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  assert.ok(
    major > 22 || (major === 22 && minor >= 13),
    `node ${process.versions.node} is below the >=22.13.0 engines floor`,
  );
});
