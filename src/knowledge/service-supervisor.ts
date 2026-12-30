// Supervised sandbox services (CF-REALM-06). A declared service runs detached in the sandbox, marked with its name;
// this supervisor probes it, restarts it within its budget and reports each step to substrate. It keeps no process
// table of its own: after a daemon restart the records and the marker find a live service, so it is not started twice.

import { makeRealmError } from "../core/errors.js";
import {
  parseProbe,
  probeServiceWorkload,
  SERVICE_MARKER,
  signalWorkload,
  startServiceWorkload,
  type ServiceProbe,
} from "../runtime/dataplane-scripts.js";
import { recordOf, type StoredRecord } from "./dataplane-client.js";
import { eachInTurn } from "./each-in-turn.js";
import type { DataplanePorts, StateFile } from "./dataplane-ports.js";

const FEATURE = "CF-REALM-06";
const SCRIPT_TIMEOUT_MS = 10_000;
const MAX_GENERATION = 1000;

export interface ServiceDeclaration {
  readonly name: string;
  readonly argv: readonly string[];
  readonly port: number | null;
  readonly restartBudget?: number;
  readonly backoffSeconds?: number;
}

export interface ServiceView {
  readonly name: string;
  readonly state: string;
}

export class ServiceSupervisor {
  readonly #ports: DataplanePorts;
  readonly #file: StateFile;
  // Refuses a command the confinement in force does not admit.
  readonly #admit: (argv: readonly string[]) => Promise<void>;
  // Units whose stop note this process has already emitted: ticks must not repeat it.
  readonly #stopNoted = new Set<string>();

  constructor(ports: DataplanePorts, file: StateFile, admit: (argv: readonly string[]) => Promise<void>) {
    this.#ports = ports;
    this.#file = file;
    this.#admit = admit;
  }

  async declare(declaration: ServiceDeclaration): Promise<ServiceView> {
    await this.#admit(declaration.argv);
    const { name, argv, port, restartBudget, backoffSeconds } = declaration;
    const input = {
      sessionId: this.#ports.sessionId,
      serviceName: name,
      argv: [...argv],
      port,
      ...(restartBudget === undefined ? {} : { restartBudget }),
      ...(backoffSeconds === undefined ? {} : { backoffSeconds }),
    };
    // A unit that stopped or failed is final: declaring it again starts the next generation.
    let record = recordOf(await this.#ports.client.create(FEATURE, input));
    for (let generation = 1; generation <= MAX_GENERATION && (record.state === "stopped" || record.state === "failed"); generation += 1) {
      record = recordOf(await this.#ports.client.create(FEATURE, { ...input, generation }));
    }
    // A unit stopped before it started is still "declared": declaring it again asks to run it.
    if (record.state === "declared" && this.#file.state.stopped.includes(record.key)) {
      this.#file.state.stopped = this.#file.state.stopped.filter((key) => key !== record.key);
      this.#file.save();
      this.#stopNoted.delete(record.key);
    }
    await this.#step(record);
    return { name, state: (await this.#ports.client.get(FEATURE, record.key))?.state ?? record.state };
  }

  async list(): Promise<ServiceView[]> {
    // One line per unit: the live generation, else the most recently ended one (records come newest first).
    const units = new Map<string, StoredRecord>();
    for (const record of await this.#records()) {
      const unit = JSON.stringify([record.data["serviceName"], record.data["argv"]]);
      const shown = units.get(unit);
      if (shown === undefined || ((shown.state === "stopped" || shown.state === "failed") && record.state !== "stopped" && record.state !== "failed")) {
        units.set(unit, record);
      }
    }
    return [...units.values()].map((record) => ({ name: String(record.data["serviceName"]), state: record.state }));
  }

  // An explicit stop. It is recorded before anything is killed, so a restart timer that fires meanwhile starts nothing.
  async stop(name: string): Promise<ServiceView[]> {
    const units = (await this.#records()).filter((record) => record.data["serviceName"] === name);
    if (units.length === 0) {
      throw makeRealmError("POLICY_DENIED");
    }
    try {
      // Every unit is recorded stopped before the first emit or act, so the kill in the finally
      // cannot leave a unit unreached by the loop looking live to a later tick.
      for (const unit of units) {
        if (!this.#file.state.stopped.includes(unit.key)) {
          this.#file.state.stopped = [...this.#file.state.stopped, unit.key];
          this.#file.save();
        }
      }
      for (const unit of units) {
        await this.#requestStop(unit.key);
        if (unit.state === "ready") {
          recordOf(await this.#ports.client.act(FEATURE, unit.key, "stop"));
        } else if (unit.state === "backing_off") {
          recordOf(await this.#ports.client.act(FEATURE, unit.key, "giveUp"));
        }
      }
    } finally {
      // The processes are stopped even when substrate cannot be told; a later round settles the records.
      if (this.#ports.state() === "active") {
        await this.#kill(name);
      }
    }
    return this.list();
  }

  // One supervision round over every unit of the session.
  async tick(): Promise<void> {
    if (this.#ports.state() !== "active") {
      return;
    }
    await eachInTurn(await this.#records(), (record) => this.#step(record));
  }

  async #requestStop(unit: string): Promise<void> {
    if (this.#stopNoted.has(unit)) {
      return;
    }
    this.#stopNoted.add(unit);
    try {
      await this.#ports.client.emit(this.#ports.sessionId, "note", "service stop requested", { action: "realm.service.stop", unit });
    } catch (error: unknown) {
      this.#stopNoted.delete(unit);
      throw error;
    }
  }

  async #kill(name: string): Promise<void> {
    const killed = await this.#ports.sandbox(signalWorkload(`${SERVICE_MARKER}=${name}`, "KILL"), SCRIPT_TIMEOUT_MS);
    if (killed.exitCode !== 0) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  }

  #records(): Promise<readonly StoredRecord[]> {
    return this.#ports.client.list(FEATURE, { keyPrefix: `${this.#ports.sessionId}:` });
  }

  async #step(record: StoredRecord): Promise<void> {
    if (this.#ports.state() !== "active") {
      return;
    }
    const name = String(record.data["serviceName"]);
    const argv = record.data["argv"] as readonly string[];
    const port = typeof record.data["port"] === "number" ? record.data["port"] : null;
    const stopped = this.#file.state.stopped.includes(record.key);
    const act = (action: string, input: Record<string, unknown> = {}) => this.#ports.client.act(FEATURE, record.key, action, input);
    if (record.state === "declared") {
      // Refused while substrate has not yet seen the sandbox active; the next round asks again.
      if (!stopped && (await act("start")).ok) {
        await this.#launch(name, argv);
      }
    } else if (record.state === "starting") {
      const probe = await this.#probe(name, port);
      if (probe.alive) {
        if (stopped) {
          // Substrate ends a starting unit through its exit, which the next round reports.
          await this.#kill(name);
        } else if (port === null || probe.portOpen) {
          recordOf(await act("probe", { port }));
        }
      } else if (probe.exitCode !== null || stopped) {
        recordOf(await act("exitedEarly", { code: probe.exitCode ?? 137 }));
      } else {
        // Accepted but never spawned, or the sandbox was recreated since.
        await this.#launch(name, argv);
      }
    } else if (record.state === "ready") {
      if (stopped) {
        // A stop substrate did not take when it was asked for.
        await this.#kill(name);
        recordOf(await act("stop"));
        return;
      }
      const probe = await this.#probe(name, port);
      if (!probe.alive) {
        recordOf(await act("died", { code: probe.exitCode ?? 137 }));
      }
    } else if (record.state === "backing_off") {
      const failures = Number(record.data["failures"]);
      const retryAt = record.data["retryAt"];
      if (stopped || failures > Number(record.data["restartBudget"])) {
        if (stopped) {
          // Substrate gives up early only on a stop it has seen.
          await this.#requestStop(record.key);
        }
        recordOf(await act("giveUp"));
      } else if (typeof retryAt !== "string" || this.#ports.now() >= Date.parse(retryAt)) {
        if ((await act("retry", { attempt: failures })).ok) {
          await this.#launch(name, argv);
        }
      }
    }
  }

  async #launch(name: string, argv: readonly string[]): Promise<void> {
    await this.#admit(argv);
    const outcome = await this.#ports.sandbox(startServiceWorkload(name, argv), SCRIPT_TIMEOUT_MS);
    if (outcome.exitCode !== 0) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  }

  async #probe(name: string, port: number | null): Promise<ServiceProbe> {
    const outcome = await this.#ports.sandbox(probeServiceWorkload(name, port), SCRIPT_TIMEOUT_MS);
    const probe = outcome.exitCode === 0 ? parseProbe(outcome.stdout ?? "") : undefined;
    if (probe === undefined) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    return probe;
  }
}
