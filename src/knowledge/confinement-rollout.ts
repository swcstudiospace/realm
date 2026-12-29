// Live policy epoch rollout (CF-REALM-03) and egress tickets (CF-REALM-04). Both change one thing, the running sandbox's
// network policy: the applied epoch's egress list (or the base rules) plus the destinations of the granted tickets.
// The sandbox's filesystem policy is fixed at create; an epoch's write paths are held by the daemon's file tools and its
// commands by the exec tools.

import { posix } from "node:path";
import type { EgressRule } from "../contract/validate.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { cutWorkload } from "../runtime/dataplane-scripts.js";
import { validateEgressAllow } from "../runtime/egress.js";
import { isRecord, type StoredRecord } from "./dataplane-client.js";
import type { Confined, DataplanePorts, StateFile } from "./dataplane-ports.js";

const EPOCHS = "CF-REALM-03";
const TICKETS = "CF-REALM-04";
const CUT_TIMEOUT_MS = 15_000;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

// `host` or `host:port`; a bare host means port 443.
function ruleOf(entry: string): { host: string; port: number } {
  const match = /^(.*?)(?::(\d+))?$/.exec(entry);
  return { host: match?.[1] ?? entry, port: match?.[2] === undefined ? 443 : Number(match[2]) };
}

const keyOf = (rule: EgressRule): string => `${rule.host.toLowerCase()}:${String(rule.port)}`;

function union(...lists: (readonly EgressRule[])[]): EgressRule[] {
  return [...new Map(lists.flat().map((rule) => [keyOf(rule), rule])).values()];
}

export class ConfinementRollout {
  readonly #ports: DataplanePorts;
  readonly #file: StateFile;
  // True while a narrowing epoch is pending: new operations are refused until it is applied.
  #holding = false;
  readonly #drained = new Set<number>();
  // The sandbox was (re)created from the policy file, so an epoch or ticket in force is applied to it again.
  #recreated = true;
  // The sandbox's rules are not known to be the ones in force (a failed or rolled back epoch): apply them whatever they are.
  #dirty = false;

  constructor(ports: DataplanePorts, file: StateFile) {
    this.#ports = ports;
    this.#file = file;
  }

  sandboxRecreated(): void {
    this.#recreated = true;
  }

  // Refuses a new write or exec this session must not run now.
  admit(argv?: readonly string[]): void {
    const { applied, blockedEpoch } = this.#file.state;
    if (this.#holding || blockedEpoch !== null) {
      throw makeRealmError("POLICY_DENIED");
    }
    const command = argv?.[0];
    if (command !== undefined && applied !== null && applied.commands.length > 0) {
      if (!applied.commands.includes(command) && !applied.commands.includes(command.slice(command.lastIndexOf("/") + 1))) {
        throw makeRealmError("POLICY_DENIED");
      }
    }
  }

  // As `admit`, for a command. A command writes where it likes and nothing can hold its writes, so none runs while any
  // path is held for review.
  async admitCommand(argv: readonly string[]): Promise<void> {
    this.admit(argv);
    const review = await this.#reviewPaths();
    if (review === undefined) {
      // Substrate unavailable: fail closed only for a restricted (epoch-applied) session.
      if (this.#file.state.applied !== null) {
        throw makeRealmError("POLICY_DENIED");
      }
      return;
    }
    if (review.length > 0) {
      throw makeRealmError("POLICY_DENIED");
    }
  }

  // As `admit`, for a host-side operation about to rewrite workspace files: each must be inside the write paths and none
  // held for review. The files are listed only when something restricts them.
  async admitRewrite(changes: () => Promise<readonly string[]>): Promise<void> {
    this.admit();
    const review = await this.#reviewPaths();
    if (review === undefined) {
      // Substrate unavailable: fail closed only when write paths restrict this rewrite.
      if ((this.#file.state.applied?.writePaths.length ?? 0) > 0) {
        throw makeRealmError("POLICY_DENIED");
      }
      return;
    }
    if (review.length === 0 && (this.#file.state.applied?.writePaths.length ?? 0) === 0) {
      return;
    }
    for (const path of await changes()) {
      this.admitPath(path);
      if (review.some((prefix) => prefix === "" || path === prefix || path.startsWith(`${prefix}/`))) {
        throw makeRealmError("POLICY_DENIED");
      }
    }
  }

  // The paths substrate holds for review. Undefined when substrate cannot answer (transient);
  // throws only on an explicit answer that writes are not admitted.
  async #reviewPaths(): Promise<string[] | undefined> {
    const reply = await this.#ports.client.query(EPOCHS, "admits", { sessionId: this.#ports.sessionId });
    const result = reply.result;
    if (!reply.ok || !isRecord(result)) {
      return undefined;
    }
    if (result["writes"] !== true) {
      throw makeRealmError("POLICY_DENIED");
    }
    return strings(result["reviewPaths"]);
  }

  admitPath(path: string): void {
    const relPath = posix.normalize(path);
    const paths = this.#file.state.applied?.writePaths ?? [];
    if (paths.length > 0 && !paths.some((prefix) => prefix === "" || relPath === prefix || relPath.startsWith(`${prefix}/`))) {
      throw makeRealmError("POLICY_DENIED");
    }
  }

  // One round of the epoch protocol. `inFlight` counts the writes and execs still running under the old confinement.
  async epochs(inFlight: number): Promise<void> {
    const reply = await this.#ports.client.query(EPOCHS, "pending", { sessionId: this.#ports.sessionId });
    if (!reply.ok || !Array.isArray(reply.result)) {
      throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
    }
    const pending = (reply.result as readonly StoredRecord[]).filter((record) => record.state === "approved" || record.state === "draining");
    this.#holding = pending.some((record) => record.data["narrowing"] === true && record.data["epoch"] !== this.#file.state.applied?.epoch);
    for (const record of pending) {
      const epoch = record.data["epoch"];
      const policyDigest = record.data["policyDigest"];
      if (typeof epoch !== "number" || typeof policyDigest !== "string" || inFlight > 0) {
        continue;
      }
      const observed = { epoch, policyDigest };
      if (record.state === "approved") {
        if (!this.#drained.has(epoch)) {
          await this.#report("realm.epoch.drained", observed);
          this.#drained.add(epoch);
        }
      } else if (this.#file.state.applied?.epoch !== epoch && this.#file.state.blockedEpoch !== epoch) {
        await this.#apply(record, observed);
      }
    }
    await this.#confirm();
  }

  async #report(action: string, payload: Record<string, unknown>): Promise<void> {
    await this.#ports.client.emit(this.#ports.sessionId, "note", action, { action, ...payload });
  }

  async #apply(record: StoredRecord, observed: { readonly epoch: number; readonly policyDigest: string }): Promise<void> {
    // Applied is a claim about a running sandbox; without one the epoch stays pending.
    if (this.#ports.state() !== "active") {
      return;
    }
    const state = this.#file.state;
    const confinement = record.data["confinement"];
    const declared = isRecord(confinement) ? confinement : {};
    let next: Confined;
    try {
      next = {
        epoch: observed.epoch,
        // A declaration without an egress list leaves the base rules; an empty or unreadable one allows nothing.
        egress: isRecord(confinement) && confinement["egressHosts"] === undefined ? null : validateEgressAllow(strings(declared["egressHosts"]).map(ruleOf)),
        commands: strings(declared["commands"]),
        writePaths: strings(declared["writePaths"]),
      };
      await this.#render(next, state.grants);
    } catch (error: unknown) {
      if (!(error instanceof RealmError)) {
        throw error;
      }
      if (record.data["narrowing"] === true) {
        state.blockedEpoch = observed.epoch;
        this.#file.save();
      }
      // The sandbox may hold a partly loaded policy: put the one in force back.
      this.#dirty = true;
      await this.#report("realm.epoch.failed", { ...observed, cause: error.code });
      return;
    }
    if (this.#ports.state() !== "active") {
      this.#recreated = true;
      return;
    }
    state.previous = state.applied;
    state.applied = next;
    state.confirmed = false;
    state.blockedEpoch = null;
    this.#holding = false;
    this.#recreated = false;
    this.#dirty = false;
    this.#file.save();
    await this.#report("realm.epoch.applied", observed);
  }

  // An epoch another session could not apply is rolled back: this session returns to the one it had.
  async #confirm(): Promise<void> {
    const state = this.#file.state;
    if (state.confirmed || state.applied === null) {
      return;
    }
    const stored = await this.#ports.client.get(EPOCHS, `epoch:${String(state.applied.epoch)}`);
    if (stored?.state === "rolled_back") {
      state.applied = state.previous;
      this.#dirty = true;
    } else if (stored?.state !== "active") {
      return;
    }
    state.previous = null;
    state.confirmed = true;
    this.#file.save();
  }

  // Brings the sandbox to the tickets in force: opens granted destinations, closes the others and cuts what they held
  // open. An expired grant is never restored, since the rules are rebuilt from what substrate still grants.
  async egress(): Promise<void> {
    const state = this.#file.state;
    const reply = await this.#ports.client.query(TICKETS, "enforce", { sessionId: this.#ports.sessionId, connections: [...state.grants] });
    const result = reply.result;
    if (!reply.ok || !isRecord(result) || !Array.isArray(result["allows"])) {
      throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
    }
    const allows = union(
      validateEgressAllow(
        result["allows"].map((allow: unknown) => (isRecord(allow) ? { host: allow["host"], port: allow["port"] } : allow)),
      ),
    );
    const granted = new Set(allows.map(keyOf));
    const removed = state.grants.filter((rule) => !granted.has(keyOf(rule)));
    const added = allows.some((rule) => !state.grants.some((held) => keyOf(held) === keyOf(rule)));
    const overlaid = allows.length > 0 || (state.applied !== null && state.applied.egress !== null);
    if (this.#ports.state() !== "active" || (removed.length === 0 && !added && !this.#dirty && !(this.#recreated && overlaid))) {
      return;
    }
    await this.#render(state.applied, allows);
    this.#recreated = false;
    this.#dirty = false;
    const standing = new Set((state.applied?.egress ?? this.#ports.baseEgress()).map(keyOf));
    for (const rule of removed) {
      if (standing.has(keyOf(rule))) {
        continue;
      }
      const outcome = await this.#ports.sandbox(cutWorkload(rule.host, rule.port), CUT_TIMEOUT_MS);
      if (outcome.exitCode !== 0) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      await this.#report("realm.egress.cut", { host: rule.host, port: rule.port, processes: Number((outcome.stdout ?? "0").trim()) });
    }
    // Saved last: a failure above leaves the destination recorded as open, so the next round cuts it again.
    state.grants = allows;
    this.#file.save();
  }

  async #render(confined: Confined | null, grants: readonly EgressRule[]): Promise<void> {
    await this.#ports.applyEgress(union(confined?.egress ?? this.#ports.baseEgress(), grants));
  }
}
