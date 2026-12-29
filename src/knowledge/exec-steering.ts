// Running exec steering (CF-REALM-02). Every exec is registered with substrate and carries a marker variable, so a
// directive on the control socket can freeze, resume or stop exactly its processes inside the sandbox. A directive is
// applied only when its sequence is newer than the last one and substrate accepts it; it is never queued.

import { makeRealmError } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import { EXEC_MARKER, parseStates, signalWorkload, type GroupSignal } from "../runtime/dataplane-scripts.js";
import { recordOf, type StoredRecord } from "./dataplane-client.js";
import type { DataplanePorts } from "./dataplane-ports.js";
import { eachInTurn } from "./each-in-turn.js";

const FEATURE = "CF-REALM-02";
const SIGNAL_TIMEOUT_MS = 10_000;

export type ExecOp = "exec-pause" | "exec-resume" | "exec-stop";

interface Running {
  readonly key: string;
  state: "running" | "pausing" | "paused" | "terminating" | "exited";
  seq: number;
  // What a later round still owes the processes: bring them in step with the record after a failed resume, or finish
  // killing those of an exec that has already returned.
  retry?: "resync" | "kill";
}

export interface ExecView {
  readonly execId: string;
  readonly state: string;
  readonly seq: number;
}

export class ExecSteering {
  readonly #ports: DataplanePorts;
  readonly #execs = new Map<string, Running>();
  #reconciled = false;

  constructor(ports: DataplanePorts) {
    this.#ports = ports;
  }

  list(): ExecView[] {
    return [...this.#execs].map(([execId, exec]) => ({ execId, state: exec.state, seq: exec.seq }));
  }

  // Runs one exec, marked so it can be steered. When substrate cannot register it the command runs unmarked and every
  // directive for it is refused.
  async run<T extends { readonly exitCode: number }>(workload: readonly string[], run: (workload: readonly string[]) => Promise<T>): Promise<T> {
    // `env` would read a command name containing `=` as an assignment, so such a command runs unmarked.
    if (workload[0]?.includes("=") === true) {
      return run(workload);
    }
    const execId = newCorrelationId();
    let key: string;
    try {
      key = recordOf(await this.#ports.client.create(FEATURE, { sessionId: this.#ports.sessionId, execId })).key;
    } catch {
      return run(workload);
    }
    const exec: Running = { key, state: "running", seq: 0 };
    this.#execs.set(execId, exec);
    try {
      const outcome = await run(["/usr/bin/env", `${EXEC_MARKER}=${execId}`, ...workload]);
      await this.#settle(execId, exec, outcome.exitCode);
      return outcome;
    } catch (error: unknown) {
      // The runner deadline passed or the sandbox went away: the command is over either way.
      await this.#settle(execId, exec, 124);
      throw error;
    }
  }

  async directive(op: ExecOp, execId: string, seq: number): Promise<ExecView> {
    const exec = this.#execs.get(execId);
    if (exec === undefined || this.#ports.state() !== "active") {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    if (!Number.isSafeInteger(seq) || seq <= exec.seq || (exec.retry === "kill" && op !== "exec-stop")) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (op === "exec-pause") {
      await this.#pause(execId, exec, seq);
    } else if (op === "exec-resume") {
      await this.#resume(execId, exec, seq);
    } else {
      await this.#stop(execId, exec, seq, "stop directive");
    }
    return { execId, state: exec.state, seq: exec.seq };
  }

  // After a daemon restart: a paused exec is adopted and stays frozen, one that was running is reported lost, and a
  // stop that was under way is finished.
  async reconcile(): Promise<void> {
    if (this.#ports.state() !== "active") {
      return;
    }
    await eachInTurn(
      [...this.#execs].filter(([, exec]) => exec.retry !== undefined),
      ([execId, exec]) => this.#retry(execId, exec),
    );
    if (this.#reconciled) {
      return;
    }
    // Only unfinished records: a workspace keeps every command it ever ran, far more than one reply carries.
    const unfinished: StoredRecord[] = [];
    for (const state of ["running", "pausing", "paused", "terminating"]) {
      unfinished.push(...(await this.#ports.client.list(FEATURE, { state, keyPrefix: `${this.#ports.sessionId}:` })));
    }
    for (const record of unfinished) {
      const execId = record.data["execId"];
      const seq = record.data["directiveSeq"];
      if (typeof execId !== "string" || this.#execs.has(execId) || typeof seq !== "number") {
        continue;
      }
      if (record.state === "running") {
        recordOf(await this.#ports.client.act(FEATURE, record.key, "lost", { why: "the daemon restarted while the command ran" }));
      } else if (record.state === "paused" || record.state === "pausing") {
        const exec: Running = { key: record.key, state: record.state, seq };
        // Adopted before the freeze is retried: a command that will not freeze can still be stopped.
        this.#execs.set(execId, exec);
        if (record.state === "pausing") {
          await this.#freeze(execId, exec);
        }
      } else if (record.state === "terminating") {
        await this.#reap(execId, record.key);
      }
    }
    this.#reconciled = true;
  }

  // The record decides: substrate may have taken a change whose reply was lost.
  async #retry(execId: string, exec: Running): Promise<void> {
    const stored = await this.#ports.client.get(FEATURE, exec.key);
    if (stored === undefined) {
      return;
    }
    if (exec.retry === "resync") {
      // Substrate's record decides: adopt its sequence before acting, so a freeze (or a later
      // stop) is not replayed with a stale local seq substrate has already moved past.
      const storedSeq = stored.data["directiveSeq"];
      if (typeof storedSeq === "number") {
        exec.seq = storedSeq;
      }
      if (stored.state === "paused") {
        await this.#signal(execId, "STOP");
        exec.state = "paused";
      } else if (stored.state === "running") {
        await this.#signal(execId, "CONT");
        exec.state = "running";
      } else if (stored.state === "pausing") {
        exec.state = "pausing";
        await this.#freeze(execId, exec);
      } else if (stored.state === "terminating") {
        exec.state = "terminating";
        exec.retry = "kill";
        await this.#reap(execId, exec.key);
        this.#execs.delete(execId);
        return;
      } else {
        // No state a resync can align to: keep the retry so a later round, not silence, decides.
        return;
      }
      delete exec.retry;
      return;
    }
    // Derive the next seq from substrate's record: the original deadline stop may already
    // have been recorded at exec.seq+1, and replaying that seq is refused as stale.
    const storedSeq = stored.data["directiveSeq"];
    const nextSeq = (typeof storedSeq === "number" ? storedSeq : exec.seq) + 1;
    if (stored.state === "terminating") {
      await this.#reap(execId, exec.key);
    } else if (stored.state === "pausing" || stored.state === "paused") {
      exec.state = stored.state;
      await this.#stop(execId, exec, nextSeq, "the exec deadline passed while paused");
    } else if (stored.state === "running" || stored.state === "starting") {
      // Substrate never took the stop it was told of: stop it there now instead of dropping tracking.
      exec.state = "running";
      await this.#stop(execId, exec, nextSeq, "the exec deadline passed while paused");
    } else if (stored.state === "exited" || stored.state === "lost") {
      // Substrate already closed the record; nothing remains to reap.
    } else {
      return;
    }
    this.#execs.delete(execId);
  }

  async #reap(execId: string, key: string): Promise<void> {
    const remaining = (await this.#signal(execId, "KILL")).length;
    recordOf(await this.#ports.client.act(FEATURE, key, "reaped", { code: 137, remaining }));
  }

  async #signal(execId: string, signal: GroupSignal): Promise<string[]> {
    const outcome = await this.#ports.sandbox(signalWorkload(`${EXEC_MARKER}=${execId}`, signal), SIGNAL_TIMEOUT_MS);
    if (outcome.exitCode !== 0) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    return parseStates(outcome.stdout ?? "");
  }

  async #pause(execId: string, exec: Running, seq: number): Promise<void> {
    if (exec.state !== "running") {
      throw makeRealmError("POLICY_DENIED");
    }
    recordOf(await this.#ports.client.act(FEATURE, exec.key, "pause", { seq }));
    exec.seq = seq;
    exec.state = "pausing";
    await this.#freeze(execId, exec);
  }

  // Paused only once substrate has accepted that the group is frozen.
  async #freeze(execId: string, exec: Running): Promise<void> {
    const processStates = await this.#signal(execId, "STOP");
    recordOf(await this.#ports.client.act(FEATURE, exec.key, "frozen", { processStates }));
    exec.state = "paused";
  }

  async #resume(execId: string, exec: Running, seq: number): Promise<void> {
    const stored = await this.#ports.client.get(FEATURE, exec.key);
    if (exec.state !== "paused" || stored?.state !== "paused") {
      throw makeRealmError("POLICY_DENIED");
    }
    const processStates = await this.#signal(execId, "CONT");
    try {
      recordOf(await this.#ports.client.act(FEATURE, exec.key, "resume", { seq, processStates }));
    } catch (error: unknown) {
      // Unrecorded, so not resumed: freeze it again. The next round checks the record either way, and a freeze that
      // fails here must not hide why the resume did.
      exec.retry = "resync";
      await this.#signal(execId, "STOP").catch(() => undefined);
      throw error;
    }
    exec.seq = seq;
    exec.state = "running";
  }

  async #stop(execId: string, exec: Running, seq: number, why: string): Promise<void> {
    if (exec.state !== "running" && exec.state !== "pausing" && exec.state !== "paused") {
      throw makeRealmError("POLICY_DENIED");
    }
    recordOf(await this.#ports.client.act(FEATURE, exec.key, "stop", { seq, why }));
    exec.seq = seq;
    exec.state = "terminating";
    await this.#reap(execId, exec.key);
    exec.state = "exited";
  }

  // The exec call has returned. The record is closed; a substrate that cannot be told leaves it for reconciliation.
  async #settle(execId: string, exec: Running, code: number): Promise<void> {
    try {
      if (exec.state === "running") {
        await this.#ports.client.act(FEATURE, exec.key, "returned", { code });
      } else if (exec.state === "pausing" || exec.state === "paused") {
        await this.#stop(execId, exec, exec.seq + 1, "the exec deadline passed while paused");
      }
    } catch (error: unknown) {
      // No failure may drop tracking of a possibly paused exec: a transport or sandbox error is
      // indistinguishable from a programming error here, so every failure falls through to the
      // retry below, which keeps a paused or terminating exec listed until it is reaped.
      // Surface it first, so a persistent defect in this path is not retried silently forever.
      // Guaranteed sink: the optional callback's absence must not silence a persistent defect.
      if (this.#ports.onError !== undefined) {
        this.#ports.onError(error);
      } else {
        console.error(error);
      }
    }
    // A kill that did not go through stays listed and is retried each round until substrate has the exec reaped.
    if (exec.state === "running" || exec.state === "exited") {
      this.#execs.delete(execId);
    } else {
      exec.retry = "kill";
    }
  }
}
