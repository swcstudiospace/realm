// The exclusive lock of a Great-Reset run (Realm 20, E18, FF-S-8). The reset state machine runs in the CLI process, and its
// journal write names the content it replaces, so two runs cannot both advance the journal; but a step's effect (stop, restore,
// start) happens before that guarded write, so a second `reset run` or a `reset rollback` racing a running reset would stop the
// sandbox or overwrite the workspace under it and fail only afterwards. This lock is taken before any step or rollback effect and
// held until the run settles.
//
// The lock is the checkpoint library's owner-proof file lock (src/session/checkpoint-lock.ts) in a directory of its own per
// session: the file names the holder by pid, process start time and boot id, so a holder that is alive or unprovable keeps it
// (the second caller is refused LOCK_CONFLICT at once, it never waits) and only a provably dead holder's lock is taken over.

import { mkdirSync } from "node:fs";
import { makeRealmError } from "../core/errors.js";
import { acquireSessionLock, releaseSessionLock } from "./checkpoint-lock.js";
import { resetLockDirOf } from "./paths.js";

const LOCK_DIR_MODE = 0o700;

// Runs `work` while this process holds the reset lock of the session, and releases it when `work` settles. A reset already in
// progress (another process, or another call in this one) is refused LOCK_CONFLICT before `work` starts. `work`'s outcome is the
// result; a release that fails after a settled run leaves a lock that names this process, which is taken over once the process
// has exited, so it does not turn a settled run into a failure.
export async function withResetLock<T>(stateRoot: string, sessionId: string, work: () => Promise<T>): Promise<T> {
  const dir = resetLockDirOf(stateRoot, sessionId);
  try {
    mkdirSync(dir, { recursive: true, mode: LOCK_DIR_MODE });
  } catch {
    throw makeRealmError("WRITE_NOT_ATOMIC");
  }
  const lockPath = acquireSessionLock(dir);
  let outcome: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
  try {
    outcome = { ok: true, value: await work() };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  }
  releaseSessionLock(lockPath);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}
