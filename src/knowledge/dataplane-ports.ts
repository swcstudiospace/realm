// What the data plane runtime needs of its session, and the state it keeps across a daemon restart.

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EgressRule } from "../contract/validate.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import type { DataplaneClient } from "./dataplane-client.js";

export interface SandboxResult {
  readonly exitCode: number;
  readonly stdout?: string;
}

export interface DataplanePorts {
  readonly sessionId: string;
  readonly client: DataplaneClient;
  // The session state of the lifecycle controller; only "active" has a sandbox to act in.
  readonly state: () => string;
  // Runs one workload in the session's sandbox.
  readonly sandbox: (workload: readonly string[], timeoutMs: number) => Promise<SandboxResult>;
  // The egress rules in force without any epoch or ticket: the policy's, or the confinement phase's.
  readonly baseEgress: () => readonly EgressRule[];
  // Replaces the running sandbox's network policy with exactly these rules and waits for it to load. Throws when it could not.
  readonly applyEgress: (rules: readonly EgressRule[]) => Promise<void>;
  readonly now: () => number;
  // Told what a round could not do (for example a swallowed settle failure). It must not throw.
  readonly onError?: (error: unknown) => void;
}

export interface Confined {
  readonly epoch: number;
  // Null: the epoch declares nothing, the base rules apply.
  readonly egress: readonly EgressRule[] | null;
  readonly commands: readonly string[];
  readonly writePaths: readonly string[];
}

export interface RuntimeState {
  // The policy epoch applied to this session, and the one before it until substrate reports the new one active.
  applied: Confined | null;
  previous: Confined | null;
  confirmed: boolean;
  // A narrowing epoch this session could not apply: writes and execs are refused until a later one applies.
  blockedEpoch: number | null;
  // Destinations opened by a granted egress ticket and rendered into the sandbox.
  grants: readonly EgressRule[];
  // Services the owner stopped: never started again, whatever their record says.
  stopped: readonly string[];
}

export interface StateFile {
  readonly state: RuntimeState;
  save(): void;
}

export function openStateFile(stateDir: string, sessionId: string): StateFile {
  const dir = join(stateDir, "runtime");
  const path = join(dir, `${sessionId}.dataplane.json`);
  const state: RuntimeState = { applied: null, previous: null, confirmed: true, blockedEpoch: null, grants: [], stopped: [] };
  try {
    Object.assign(state, JSON.parse(readFileSync(path, "utf8")) as Partial<RuntimeState>);
  } catch (error: unknown) {
    // Absent on a first run. An unreadable file must not start an unconfined session.
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  return {
    state,
    save: () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomicWriteFile(path, `${JSON.stringify(state)}\n`, { expectedPriorSha256: observeSha256(path) });
    },
  };
}
