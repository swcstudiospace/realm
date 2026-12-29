// The compensator registry of the external effect journal (CF-REALM-09). A compensator undoes one kind of effect outside
// the workspace. It is registered in process, or installed by the operator as an executable at
// <state>/compensators/<name>, which the daemon runs on the host with the effect's idempotency token: a second run with
// the same token must not undo twice.

import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";

export interface CompensationRequest {
  readonly sessionId: string;
  readonly callSeq: number;
  readonly effect: string;
  // The same for every attempt at this effect.
  readonly token: string;
}

export type Compensator = (request: CompensationRequest) => Promise<void>;

export interface CompensatorRegistry {
  register(name: string, compensator: Compensator): void;
  // The compensator of a name, or undefined when none is registered or installed.
  find(name: string): Compensator | undefined;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_TIMEOUT_MS = 120_000;

// A regular file owned by the daemon's user that nobody else can write and the owner can execute.
function installed(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0 && (stat.mode & 0o100) !== 0;
  } catch {
    return false;
  }
}

function executable(path: string): Compensator {
  return (request) =>
    new Promise<void>((resolve, reject) => {
      execFile(
        path,
        [],
        {
          timeout: RUN_TIMEOUT_MS,
          env: {
            PATH: "/usr/bin:/bin",
            REALM_EFFECT_TOKEN: request.token,
            REALM_EFFECT: request.effect,
            REALM_SESSION_ID: request.sessionId,
            REALM_CALL_SEQ: String(request.callSeq),
          },
        },
        (error) => {
          if (error === null) {
            resolve();
          } else {
            reject(new Error(error.killed === true ? "the compensator timed out" : `the compensator exited with ${String(error.code)}`));
          }
        },
      );
    });
}

export function createCompensatorRegistry(stateDir: string): CompensatorRegistry {
  const registered = new Map<string, Compensator>();
  return {
    register(name, compensator) {
      registered.set(name, compensator);
    },
    find(name) {
      const inProcess = registered.get(name);
      if (inProcess !== undefined) {
        return inProcess;
      }
      const path = join(stateDir, "compensators", name);
      return NAME.test(name) && installed(path) ? executable(path) : undefined;
    },
  };
}
