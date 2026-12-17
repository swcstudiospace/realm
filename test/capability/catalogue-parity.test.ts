import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOL_NAMES } from "../../src/capability/gate.js";
import { STDIO_TOOLS } from "../../src/host/boot-driver.js";

// Catalogue parity (P-SPE-26): the frozen tool schema (src/contract/tools.schema.json, D-13) is the one
// catalogue every hand-mirrored tool-name list must equal. PR #398 added the git tool to the schema, the
// dispatcher and the MCP descriptors but missed two mirrors — the capability gate's TOOL_NAMES and the
// stdio boot driver's STDIO_TOOLS — so every git call was refused POLICY_DENIED pre-dispatcher while the
// suite stayed green. These pins fail on any future drift of either list from the schema, in either
// direction (a missing name or an extra one).

function record(value: unknown, what: string): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value), `${what} is an object`);
  return value as Record<string, unknown>;
}

const schema = record(JSON.parse(readFileSync("src/contract/tools.schema.json", "utf8")), "the frozen schema");
const schemaTools = Object.keys(record(schema["properties"], "the root properties")).sort();

void test("PARITY-01: the capability gate recognises exactly the tools the frozen schema defines", () => {
  assert.deepEqual([...TOOL_NAMES].sort(), schemaTools);
});

void test("PARITY-01: the stdio boot driver passes exactly the tools the frozen schema defines", () => {
  assert.deepEqual([...STDIO_TOOLS].sort(), schemaTools);
});
