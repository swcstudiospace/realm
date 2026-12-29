// The daemon's half of the checkpoint fork race (CF-REALM-11): it copies one checkpoint into several sibling workspaces,
// brings a sandbox up on each, reports each fork's verification and the origin's digest, applies the adopted fork to an
// unchanged origin and reaps the rest. The race is kept on disk, so a restart reaps each fork once.

import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { bindRoot } from "../fs/root.js";
import { isRecord, recordOf, type DataplaneClient, type StoredRecord } from "../knowledge/dataplane-client.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { exportCheckpointTree } from "../session/checkpoint-export.js";
import { importCheckpoint, removeImportedCheckpoint } from "../session/checkpoint-import.js";
import { restoreRecorded, snapshotRecorded } from "../session/checkpoint-lineage.js";
import { readCheckpoint, sameEntries, scanWorkspaceEntries } from "../session/checkpoint.js";
import { checkpointDirOf, sessionIdOfWorkspace } from "../session/paths.js";
import { workspaceEntryOf } from "../session/workspace-registry.js";
import type { SessionEntry } from "./sessions.js";
import { readStateRecords, writeStateRecord } from "./state-records.js";

// What the race needs of the daemon's session handling.
export interface ForkHost {
  entry(sessionId: string): SessionEntry | undefined;
  // Admits a sandbox on the workspace; throws unless it reached active.
  up(workspaceRoot: string): Promise<void>;
  // Destroys a session's sandbox; a session the daemon does not hold is a no-op.
  down(sessionId: string): Promise<void>;
}

export interface ForkRaceDeps {
  readonly stateDir: string;
  readonly client: DataplaneClient;
  readonly host: ForkHost;
  readonly logger: Logger;
  // When it answers true a tick in progress winds down instead of emitting further writes.
  readonly isStopped?: () => boolean;
}

export interface ForkRequest {
  readonly checkpointId: string;
  readonly raceKey: string;
  readonly workers: readonly string[];
  readonly judge: string;
  readonly timeoutSeconds?: number;
}

export interface ForkStarted {
  readonly race: string;
  readonly forks: readonly { readonly sessionId: string; readonly workspaceRoot: string; readonly bound: boolean }[];
}

interface Race {
  readonly race: string;
  readonly originSession: string;
  readonly originRoot: string;
  readonly originDigest: string;
  forks: { readonly sessionId: string; readonly root: string }[];
  winnerDigest?: string;
  settled?: "applied" | "refused";
  // Durable dedup for substrate notes already told, so memory alone never suppresses a re-tell.
  originToldDigest?: string;
  unstartedTold?: string[];
}

export interface ForkRaces {
  start(origin: SessionEntry, request: ForkRequest): Promise<ForkStarted>;
  // Runs the fork's verification command in its sandbox and reports the verdict.
  finish(sessionId: string, argv: readonly string[]): Promise<{ readonly race: string; readonly passed: boolean }>;
  tick(): Promise<void>;
}

const FEATURE = "CF-REALM-11";

const hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// Whether a stored race has every member the daemon acts on.
function completeRace(value: Record<string, unknown>): boolean {
  const forks = value["forks"];
  return (
    ["race", "originSession", "originRoot", "originDigest"].every((name) => typeof value[name] === "string" && value[name] !== "") &&
    (value["winnerDigest"] === undefined || typeof value["winnerDigest"] === "string") &&
    (value["settled"] === undefined || value["settled"] === "applied" || value["settled"] === "refused") &&
    (value["originToldDigest"] === undefined || typeof value["originToldDigest"] === "string") &&
    (value["unstartedTold"] === undefined ||
      (Array.isArray(value["unstartedTold"]) && value["unstartedTold"].every((entry: unknown) => typeof entry === "string"))) &&
    Array.isArray(forks) &&
    forks.every((fork: unknown) => isRecord(fork) && typeof fork["sessionId"] === "string" && fork["sessionId"] !== "" && typeof fork["root"] === "string" && fork["root"] !== "")
  );
}

async function digestOf(root: string): Promise<string> {
  return hex(JSON.stringify(await scanWorkspaceEntries(bindRoot(root))));
}

export function createForkRaces(deps: ForkRaceDeps): ForkRaces {
  const { stateDir, client, host, logger } = deps;
  const dir = join(stateDir, "dataplane", "forks");
  // Races whose sandboxes are being started by this process now.
  const launching = new Set<string>();
  // What this process has already told substrate, so a tick repeats nothing: each race's origin digest, and the forks
  // reported as not started.
  const originTold = new Map<string, string>();
  const unstartedTold = new Set<string>();

  const fileOf = (race: string): string => join(dir, `${hex(race)}.json`);

  function save(race: Race): void {
    writeStateRecord(fileOf(race.race), race);
  }

  function races(): Race[] {
    return readStateRecords<Race>(dir, completeRace, () => {
      logger.warn("dataplane.state_record_unreadable");
    });
  }

  const running = (sessionId: string): boolean => {
    const entry = host.entry(sessionId);
    return entry !== undefined && entry.handle.controller.snapshot().state !== "unbound";
  };

  async function reap(race: Race, keep: string | undefined): Promise<void> {
    const forkIds = race.forks.map((fork) => fork.sessionId);
    for (const fork of [...race.forks]) {
      if (fork.sessionId === keep) {
        continue;
      }
      await host.down(fork.sessionId);
      await rm(fork.root, { recursive: true, force: true });
      await client.emit(fork.sessionId, "note", "fork reaped", { action: "realm.fork.reaped", race: race.race });
      race.forks = race.forks.filter((other) => other !== fork);
      save(race);
    }
    rmSync(fileOf(race.race), { force: true });
    originTold.delete(race.race);
    for (const sessionId of forkIds) {
      unstartedTold.delete(sessionId);
    }
  }

  // Puts the winner's tree in the origin workspace through the checkpoint library, unless the origin moved.
  async function apply(race: Race, winner: { readonly sessionId: string; readonly root: string }): Promise<"applied" | "refused"> {
    const current = await digestOf(race.originRoot);
    if (current === race.winnerDigest) {
      return "applied";
    }
    if (current !== race.originDigest) {
      return "refused";
    }
    const checkpointId = `fork-${hex(race.race).slice(0, 16)}`;
    await host.down(winner.sessionId);
    const taken = await readCheckpoint(checkpointDirOf(stateDir, winner.sessionId, checkpointId)).then(
      () => true,
      () => false,
    );
    if (!taken) {
      await snapshotRecorded({
        entry: workspaceEntryOf(bindRoot(winner.root), winner.sessionId),
        stateRoot: stateDir,
        sandboxRunning: running,
        checkpointId,
      });
    }
    race.winnerDigest = await digestOf(winner.root);
    save(race);
    await removeImportedCheckpoint(stateDir, race.originSession, checkpointId);
    await importCheckpoint({ stateRoot: stateDir, fromSessionId: winner.sessionId, checkpointId, toSessionId: race.originSession, importId: checkpointId });
    const live = running(race.originSession);
    await host.down(race.originSession);
    try {
      await restoreRecorded({
        entry: workspaceEntryOf(bindRoot(race.originRoot), race.originSession),
        stateRoot: stateDir,
        sandboxRunning: running,
        checkpointId,
      });
    } finally {
      if (live) {
        await host.up(race.originRoot);
      }
    }
    return "applied";
  }

  async function settle(race: Race, record: StoredRecord): Promise<void> {
    if (record.state === "forking" && !launching.has(race.race)) {
      // A start a crash interrupted: the set can no longer be completed.
      for (const fork of race.forks) {
        const toldDurably = (race.unstartedTold ?? []).includes(fork.sessionId);
        if (!running(fork.sessionId) && !toldDurably && !unstartedTold.has(fork.sessionId)) {
          await client.emit(fork.sessionId, "note", "fork not started", { action: "realm.fork.refused", race: race.race });
          unstartedTold.add(fork.sessionId);
          race.unstartedTold = [...(race.unstartedTold ?? []), fork.sessionId];
          save(race);
        }
      }
      return;
    }
    if (record.state === "judging") {
      const digest = await digestOf(race.originRoot);
      // Skip only on the durable record (re-read from disk each tick), not process memory alone.
      if (race.originToldDigest !== digest && originTold.get(race.race) !== digest) {
        await client.emit(race.originSession, "note", "fork origin digest", { action: "realm.fork.origin", race: race.race, digest });
        originTold.set(race.race, digest);
        race.originToldDigest = digest;
        save(race);
      }
      return;
    }
    if (record.state === "discarded") {
      await reap(race, undefined);
      return;
    }
    if (record.state !== "adopted") {
      return;
    }
    const winner = race.forks.find((fork) => fork.sessionId === record.data["winner"]);
    if (race.settled === undefined && winner !== undefined) {
      race.settled = await apply(race, winner);
      save(race);
      if (race.settled === "refused") {
        logger.warn("dataplane.fork_origin_moved", { sessionId: race.originSession });
        await client.emit(race.originSession, "note", "fork not applied: the origin moved", { action: "realm.fork.apply_refused", race: race.race, winner: winner.sessionId });
      }
    }
    // A winner that could not be applied stays for its owner.
    await reap(race, race.settled === "refused" ? winner?.sessionId : undefined);
  }

  return {
    async start(origin, request) {
      const { sessionId, pinned } = origin;
      const manifest = await readCheckpoint(checkpointDirOf(stateDir, sessionId, request.checkpointId));
      const current = await scanWorkspaceEntries(pinned);
      // Adoption replaces the origin, so the forks start from exactly what it holds now.
      if (!sameEntries(manifest.entries, current)) {
        throw makeRealmError("ROLLBACK_REFUSED");
      }
      const originDigest = hex(JSON.stringify(current));
      const suffix = hex(JSON.stringify([sessionId, request.checkpointId, request.raceKey])).slice(0, 8);
      const roots = request.workers.map((_, index) => join(dirname(pinned.realPath), `.${basename(pinned.realPath)}-fork-${suffix}-${String(index + 1)}`));
      // Created exclusively, so a repeated start never writes over a running fork.
      for (const [index, root] of roots.entries()) {
        try {
          mkdirSync(root, { mode: 0o700 });
        } catch {
          for (const made of roots.slice(0, index)) {
            rmSync(made, { recursive: true, force: true });
          }
          throw makeRealmError("LOCK_CONFLICT");
        }
      }
      const forks = roots.map((root) => ({ root: bindRoot(root).realPath, sessionId: sessionIdOfWorkspace(bindRoot(root).realPath) }));
      let key: string;
      try {
        key = recordOf(
          await client.create(FEATURE, {
            originSession: sessionId,
            originCheckpoint: request.checkpointId,
            raceKey: request.raceKey,
            originDigest,
            forks: forks.map((fork, index) => ({ sessionId: fork.sessionId, worker: request.workers[index] })),
            judge: request.judge,
            ...(request.timeoutSeconds === undefined ? {} : { timeoutSeconds: request.timeoutSeconds }),
          }),
        ).key;
      } catch (error: unknown) {
        for (const root of roots) {
          rmSync(root, { recursive: true, force: true });
        }
        throw error;
      }
      const race: Race = { race: key, originSession: sessionId, originRoot: pinned.realPath, originDigest, forks };
      launching.add(key);
      try {
        save(race);
        const started: ForkStarted["forks"][number][] = [];
        let refused = false;
        for (const fork of forks) {
          let bound = false;
          if (!refused) {
            try {
              await exportCheckpointTree(stateDir, sessionId, request.checkpointId, fork.root);
              await host.up(fork.root);
              bound = true;
            } catch {
              refused = true;
            }
            await client.emit(fork.sessionId, "note", bound ? "fork bound" : "fork refused", {
              action: bound ? "realm.fork.bound" : "realm.fork.refused",
              race: key,
            });
            if (!bound) {
              unstartedTold.add(fork.sessionId);
            }
          }
          started.push({ sessionId: fork.sessionId, workspaceRoot: fork.root, bound });
        }
        return { race: key, forks: started };
      } finally {
        launching.delete(key);
      }
    },
    async finish(sessionId, argv) {
      const race = races().find((candidate) => candidate.forks.some((fork) => fork.sessionId === sessionId));
      const entry = host.entry(sessionId);
      if (race === undefined || entry === undefined) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      const outcome = await entry.handle.dispatcher.call({ exec: { argv: [...argv] } }, { correlationId: newCorrelationId() });
      if (outcome.outcome === "refused") {
        throw makeRealmError(outcome.code);
      }
      const passed = outcome.tool === "exec" && outcome.value.exitCode === 0;
      await client.emit(sessionId, "note", "fork finished", { action: "realm.fork.finished", race: race.race, passed });
      return { race: race.race, passed };
    },
    async tick() {
      for (const race of races()) {
        if (deps.isStopped?.() === true) {
          return;
        }
        try {
          const record = await client.get(FEATURE, race.race);
          if (record !== undefined) {
            await settle(race, record);
          }
        } catch {
          logger.warn("dataplane.fork_tick_failed", { sessionId: race.originSession });
        }
      }
    },
  };
}
