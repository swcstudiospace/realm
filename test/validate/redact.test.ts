// U5: redactForLog names only host, kid, session id, tool name and refusal
// class on a refused-request descriptor, and never a token, key or payload
// value — shaped like a known credential or an arbitrary string alike.

import assert from "node:assert/strict";
import { test } from "node:test";
import { redactForLog } from "../../src/validate/redact.js";

void test("U5: allowed values appear and token, key and payload values do not", () => {
  const line = redactForLog({
    host: "host-a",
    kid: "kid-1",
    sessionId: "sess-1",
    tool: "exec",
    refusalClass: "bad-mac",
    token: "rcap1.abcdefghijklmnop.macpart",
    key: "plain-key-material-value",
    payload: "plain-payload-value",
    keyMaterial: "plain-material-value",
    secret: "plain-secret-value",
  });
  for (const allowed of ["host-a", "kid-1", "sess-1", "exec", "bad-mac"]) {
    assert.ok(line.includes(allowed), `expected ${allowed} in: ${line}`);
  }
  for (const forbidden of [
    "rcap1.abcdefghijklmnop.macpart",
    "plain-key-material-value",
    "plain-payload-value",
    "plain-material-value",
    "plain-secret-value",
  ]) {
    assert.ok(!line.includes(forbidden), `expected no ${forbidden} in: ${line}`);
  }
});

void test("U5: nested principal and request fields are found, nested secrets are not", () => {
  const line = redactForLog({
    principal: { host: "host-b", kid: "kid-2" },
    request: {
      sid: "sess-2",
      tool: { exec: { argv: ["plain-payload-value"] } },
      token: "Bearer plain-token-value",
      payload: { note: "plain-payload-value" },
    },
    refusal: "unknown-kid",
    key: "plain-key-material-value",
  });
  for (const allowed of ["host-b", "kid-2", "sess-2", "exec", "unknown-kid"]) {
    assert.ok(line.includes(allowed), `expected ${allowed} in: ${line}`);
  }
  for (const forbidden of ["plain-token-value", "plain-payload-value", "plain-key-material-value"]) {
    assert.ok(!line.includes(forbidden), `expected no ${forbidden} in: ${line}`);
  }
});

void test("U5: credential shapes embedded in an allowed field are redacted by delegation", () => {
  const line = redactForLog({
    host: "rcap1.abcdefghijklmnop.macpart",
    kid: "kid-3",
    sessionId: "sess-3",
    tool: "read",
    refusalClass: "bad-payload",
    token: "sk-abcdefghijklmnopqrst",
  });
  assert.ok(!line.includes("rcap1.abcdefghijklmnop.macpart"), `expected no token shape in: ${line}`);
  assert.ok(!line.includes("sk-abcdefghijklmnopqrst"), `expected no key shape in: ${line}`);
  assert.ok(line.includes("kid-3"), `expected kid-3 in: ${line}`);
});

void test("U5: a bare string and non-objects name no fields and echo no text", () => {
  for (const input of ["plain-payload-value", null, undefined, 42, true, [], {}]) {
    const line = redactForLog(input);
    assert.ok(!line.includes("plain-payload-value"), `expected no text in: ${line}`);
    assert.ok(line.includes("host=unknown"), `expected unknown host in: ${line}`);
  }
});

void test("U5: a JSON string descriptor is read for its named fields only", () => {
  const line = redactForLog(
    JSON.stringify({
      host: "host-c",
      kid: "kid-4",
      sessionId: "sess-4",
      tool: "status",
      refusalClass: "time-window",
      token: "plain-token-value",
    }),
  );
  for (const allowed of ["host-c", "kid-4", "sess-4", "status", "time-window"]) {
    assert.ok(line.includes(allowed), `expected ${allowed} in: ${line}`);
  }
  assert.ok(!line.includes("plain-token-value"), `expected no token in: ${line}`);
});

void test("U5: hostile input does not throw and is not mutated", () => {
  const descriptor: Record<string, unknown> = {
    host: "host-d",
    kid: "kid-5",
    sessionId: "sess-5",
    tool: "write",
    refusalClass: "wrong-session",
    token: "plain-token-value",
  };
  descriptor["self"] = descriptor;
  const line = redactForLog(descriptor);
  assert.ok(line.includes("host-d"), `expected host-d in: ${line}`);
  assert.ok(!line.includes("plain-token-value"), `expected no token in: ${line}`);
  assert.equal(descriptor["token"], "plain-token-value");
});
