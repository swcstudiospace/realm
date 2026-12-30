// The session side of the data plane runtime, faked: a sandbox that records what it was asked to run, the egress rules
// applied to it, and the runtime state held in memory.

import type { EgressRule } from "../../src/contract/validate.js";
import type { DataplaneClient } from "../../src/knowledge/dataplane-client.js";
import type { DataplanePorts, RuntimeState, SandboxResult, StateFile } from "../../src/knowledge/dataplane-ports.js";

export interface FakePorts {
  readonly ports: DataplanePorts;
  // `<script> <args>` per sandbox run.
  readonly runs: string[];
  // `host:port,...` per applied network policy.
  readonly applied: string[];
  // What the test changes under the code.
  readonly session: {
    state: string;
    now: number;
    sandbox: (script: string, args: readonly string[]) => SandboxResult;
    applyEgress: () => Promise<void>;
  };
}

export function fakePorts(client: DataplaneClient): FakePorts {
  const runs: string[] = [];
  const applied: string[] = [];
  const session: FakePorts["session"] = { state: "active", now: 0, sandbox: () => ({ exitCode: 0 }), applyEgress: () => Promise.resolve() };
  const ports: DataplanePorts = {
    sessionId: "s1",
    client,
    state: () => session.state,
    sandbox: (workload) => {
      const script = String(workload[3]);
      const args = workload.slice(4);
      runs.push(`${script} ${args.join(" ")}`);
      return Promise.resolve(session.sandbox(script, args));
    },
    baseEgress: () => [{ host: "base.example", port: 443 }],
    applyEgress: (rules: readonly EgressRule[]) => {
      applied.push(rules.map((rule) => `${rule.host}:${String(rule.port)}`).join(","));
      return session.applyEgress();
    },
    now: () => session.now,
  };
  return { ports, runs, applied, session };
}

export function memoryState(over: Partial<RuntimeState> = {}): StateFile & { saves: number } {
  const file: StateFile & { saves: number } = {
    state: { applied: null, previous: null, confirmed: true, blockedEpoch: null, grants: [], stopped: [], ...over },
    saves: 0,
    save: () => {
      file.saves += 1;
    },
  };
  return file;
}
