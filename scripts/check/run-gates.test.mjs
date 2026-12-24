import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-gates.mjs";

test("every gate runs after one fails, and any failure fails the run", () => {
  const ran = [];
  const code = main(["a", "b", "c"], (gate) => {
    ran.push(gate);
    // A gate killed by a signal has no exit status and still counts as failed.
    return gate === "a" ? 1 : gate === "b" ? null : 0;
  });
  assert.equal(code, 1);
  assert.deepEqual(ran, ["a", "b", "c"]);
  assert.equal(main(["a"], () => 0), 0);
});
