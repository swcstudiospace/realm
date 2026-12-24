// Serialises the operations that act on one sandbox container. The gateway deletes a sandbox and answers at once, while the
// driver's delete is still stopping the host supervisor (up to its grace period); a create for the same name, which the gateway
// admits as soon as its own record is gone, then runs beside that delete, and the delete's final steps remove the container, the
// state and secret directories and the scratch volume of the name, which by then belong to the new sandbox. Each operation on a
// name therefore starts only after every earlier one on that name has settled, in arrival order. Different names never wait.

import { withTimeout } from "../../core/timeout.js";

// The operations queued per container name. Each entry is the settlement of the newest queued operation, which never rejects, so a
// failed operation does not fail the one behind it.
export class SandboxSerial {
  private readonly tails = new Map<string, Promise<void>>();

  // Runs operation once the operations queued before it for key have settled. The wait is bounded by waitMs, because the earlier
  // operations are themselves bounded: when it passes, the operation does not run and the call rejects with LOCK_CONFLICT
  // (retryable), and the operations queued after it still wait for the ones queued before it. An operation's own rejection is
  // returned to its caller only.
  run<T>(key: string, waitMs: number, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = withTimeout(previous, waitMs, "LOCK_CONFLICT").then(operation);
    const tail = Promise.all([previous, result.then(settled, settled)]).then(settled);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    });
    return result;
  }
}

function settled(): void {
  return undefined;
}
