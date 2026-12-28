import { test } from "node:test";
import assert from "node:assert/strict";
import { createSwarmReceiver, signSwarmCall, swarmReceiverFor } from "../../src/daemon/swarm-receiver.js";

const KEY = "k".repeat(32);

void test("a signature is the swarm's: HMAC over Python's JSON of operation, dispatch, epoch and body", () => {
  // hmac.new(b"k"*32, json.dumps(["bind", "d-1", 2, "box é"]).encode(), sha256).hexdigest()
  assert.equal(signSwarmCall(KEY, "bind", "d-1", 2, "box é"), "85b53c4a92fcccd806c71c8c5a771c9fbc762422a674e5da8f744fed1e10a576");
});

void test("a return signs the body it sends", async () => {
  const calls: [string, Readonly<Record<string, unknown>>][] = [];
  const receiver = createSwarmReceiver("box", KEY, (operation, args) => {
    calls.push([operation, args]);
    return Promise.resolve(null);
  });
  const result = { workspace: "/w", summary: "done", evidence: ["file:a"] };
  await receiver.deliver("d-1", 1, result);
  assert.deepEqual(calls, [
    ["realm.return", { dispatch_id: "d-1", epoch: 1, signature: signSwarmCall(KEY, "return", "d-1", 1, '["/w", "done", ["file:a"]]'), result }],
  ]);
});

void test("no receiver without the opt-in, the swarm checkout and a long enough key", () => {
  const env = { REALM_SUBSTRATE_DATAPLANE: "1", REALM_SWARM_REALM: "box", REALM_SWARM_ROOT: "/srv/swarm", SWARM_REALM_KEY_BOX: KEY };
  assert.notEqual(swarmReceiverFor(env), undefined);
  assert.equal(swarmReceiverFor({ ...env, REALM_SUBSTRATE_DATAPLANE: "0" }), undefined);
  assert.equal(swarmReceiverFor({ ...env, SWARM_REALM_KEY_BOX: "short" }), undefined);
});
