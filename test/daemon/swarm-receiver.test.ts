import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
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

void test("the host receiver runs the swarm's command in its checkout with only PATH and HOME", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-swarm-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  // Stands in for python3: it answers by operation ($3 of `-m swarm.dataplane <operation> --args <json>`).
  writeFileSync(
    join(root, "python3"),
    `#!/bin/sh
case "$3" in
  realm.announce) printf '{"result":{"cwd":"%s","home":"%s","leaked":"%s"}}' "$(pwd)" "$HOME" "$SWARM_REALM_KEY_BOX" ;;
  realm.accept) echo '{}' ;;
  realm.bind) echo 'not json' ;;
  *) echo 'secret reason' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const env = { REALM_SUBSTRATE_DATAPLANE: "1", REALM_SWARM_REALM: "box", REALM_SWARM_ROOT: root, SWARM_REALM_KEY_BOX: KEY, PATH: `${root}:/usr/bin:/bin` };
  const receiver = swarmReceiverFor({ ...env, HOME: "/home/op" });
  assert.ok(receiver);
  assert.deepEqual(await receiver.announce(), { cwd: root, home: "/home/op", leaked: "" });
  assert.equal(await receiver.accept("d", 1), null);
  const unusable = (error: unknown): boolean => error instanceof RealmError && error.code === "REALM_NOT_ACTIVE" && !error.message.includes("secret reason");
  await assert.rejects(receiver.bind("d", 1, "box"), unusable);
  await assert.rejects(receiver.deliver("d", 1, { workspace: "/w", summary: "s", evidence: ["e"] }), unusable);
  assert.notEqual(swarmReceiverFor(env), undefined);
});

void test("no receiver for a relative checkout, a malformed realm name or an unset key", () => {
  const env = { REALM_SUBSTRATE_DATAPLANE: "1", REALM_SWARM_REALM: "box", REALM_SWARM_ROOT: "/srv/swarm", SWARM_REALM_KEY_BOX: KEY };
  assert.equal(swarmReceiverFor({ ...env, REALM_SWARM_ROOT: "swarm" }), undefined);
  assert.equal(swarmReceiverFor({ ...env, REALM_SWARM_REALM: "bo-x" }), undefined);
  assert.equal(swarmReceiverFor({ REALM_SUBSTRATE_DATAPLANE: "1", REALM_SWARM_REALM: "box", REALM_SWARM_ROOT: "/srv/swarm" }), undefined);
  assert.equal(swarmReceiverFor({}), undefined);
});
