// The Realm side of the swarm's foreign dispatch (CF-SWARM-09). Every call to the swarm's command surface
// (`python3 -m swarm.dataplane realm.*`) carries an HMAC-SHA256 under this realm's key over the operation, dispatch,
// epoch and body, byte for byte as the swarm computes it (`realm.sign`). The receiver announces itself while the daemon
// runs, since the swarm offers only to a receiver heard from within 90 s. The key never leaves this module.

import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { isAbsolute } from "node:path";
import { makeRealmError } from "../core/errors.js";
import type { EnvironmentLike } from "../session/paths.js";

export const SWARM_ANNOUNCE_MS = 30_000;
const COMMAND_TIMEOUT_MS = 15_000;
const OUTPUT_MAX_BYTES = 256 * 1024;

export interface SwarmResult {
  readonly workspace: string;
  readonly summary: string;
  readonly evidence: readonly string[];
}

// One operation of the swarm's command surface; resolves with its `result`, rejects when the swarm refused it.
export type SwarmInvoke = (operation: string, args: Readonly<Record<string, unknown>>) => Promise<unknown>;

export interface SwarmReceiver {
  announce(): Promise<unknown>;
  accept(dispatchId: string, epoch: number): Promise<unknown>;
  bind(dispatchId: string, epoch: number, sandboxId: string): Promise<unknown>;
  deliver(dispatchId: string, epoch: number, result: SwarmResult): Promise<unknown>;
}

// Python's json.dumps of a list of strings, numbers and lists: `, ` between items and every non-ASCII code unit escaped.
function pythonJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(pythonJson).join(", ")}]`;
  }
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function signSwarmCall(key: string, operation: string, dispatchId: string, epoch: number, body = ""): string {
  return createHmac("sha256", key).update(pythonJson([operation, dispatchId, epoch, body])).digest("hex");
}

export function createSwarmReceiver(realm: string, key: string, invoke: SwarmInvoke): SwarmReceiver {
  const step = (operation: string, dispatchId: string, epoch: number, body: string, args: Record<string, unknown>): Promise<unknown> =>
    invoke(`realm.${operation}`, { dispatch_id: dispatchId, epoch, signature: signSwarmCall(key, operation, dispatchId, epoch, body), ...args });
  return {
    announce: () => invoke("realm.announce", { realm, signature: signSwarmCall(key, "announce", realm, 0) }),
    accept: (dispatchId, epoch) => step("accept", dispatchId, epoch, "", {}),
    bind: (dispatchId, epoch, sandboxId) => step("bind", dispatchId, epoch, sandboxId, { sandbox_id: sandboxId }),
    deliver: (dispatchId, epoch, result) =>
      step("return", dispatchId, epoch, pythonJson([result.workspace, result.summary, result.evidence]), {
        result: { workspace: result.workspace, summary: result.summary, evidence: result.evidence },
      }),
  };
}

// The receiver of the host's configured realm, or undefined unless REALM_SUBSTRATE_DATAPLANE="1", REALM_SWARM_REALM,
// REALM_SWARM_ROOT (the swarm checkout) and SWARM_REALM_KEY_<REALM> (at least 32 characters) are all set.
export function swarmReceiverFor(env: EnvironmentLike): SwarmReceiver | undefined {
  const realm = env["REALM_SWARM_REALM"]?.trim() ?? "";
  const root = env["REALM_SWARM_ROOT"]?.trim() ?? "";
  if (env["REALM_SUBSTRATE_DATAPLANE"]?.trim() !== "1" || !/^[A-Za-z0-9_]{1,64}$/.test(realm) || !isAbsolute(root)) {
    return undefined;
  }
  const key = env[`SWARM_REALM_KEY_${realm.toUpperCase()}`] ?? "";
  if (key.length < 32) {
    return undefined;
  }
  const childEnv: Record<string, string> = {};
  for (const name of ["PATH", "HOME"]) {
    const value = env[name];
    if (value !== undefined) {
      childEnv[name] = value;
    }
  }
  return createSwarmReceiver(realm, key, (operation, args) =>
    new Promise((resolve, reject) => {
      execFile(
        "python3",
        ["-m", "swarm.dataplane", operation, "--args", JSON.stringify(args)],
        { cwd: root, env: childEnv, timeout: COMMAND_TIMEOUT_MS, maxBuffer: OUTPUT_MAX_BYTES },
        (error, stdout) => {
          // The swarm's own text never reaches an error or a log.
          if (error !== null) {
            reject(makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED"));
            return;
          }
          try {
            resolve((JSON.parse(stdout) as { result?: unknown }).result ?? null);
          } catch {
            reject(makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED"));
          }
        },
      );
    }),
  );
}
