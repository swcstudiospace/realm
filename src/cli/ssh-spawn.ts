// The confined agent spawn for `realm ssh-session` (Phase 88, P6-D1): the one place the SSH
// forced-command entry starts the agent process. It is the ssh-session counterpart of
// src/daemon/launch.ts, which holds the detached-daemon spawn for the CLI and hosts: kept
// separate from ssh-session.ts so the entry's refusal checks carry no child_process import,
// and named in the CHILD_PROCESS_ALLOWED and spawn allowlists in eslint.config.js. The exec
// gate closure (scripts/check/gate-closure.mjs) must never reach it: no gate entry imports
// the CLI, and ssh-session.ts is not a gate entry or a gate dependency.

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";
import { makeRealmError } from "../core/errors.js";
import { renderConfinementRulesFile, type ConfinementRules } from "../host/confinement/landlock-rules.js";

// Probes the host kernel's Landlock ABI through the launcher's --probe-abi mode: the launcher
// is the one place the LANDLOCK_CREATE_RULESET_VERSION syscall already lives, and Node has no
// Landlock syscall of its own, so the value the confinement rules are built from comes from
// there rather than from a new ad-hoc probe path. Any failure — the launcher cannot run, exits
// nonzero (its fail-closed 97), or prints something that is not a non-negative integer — is a
// POLICY_DENIED: an unprobed host must never be guessed at, because a wrong guess either
// refuses a working session or claims a CONNECT grant the kernel cannot honour.
export function defaultProbeLandlockAbi(launcherPath: string): number {
  let printed: string;
  try {
    printed = execFileSync(launcherPath, ["--probe-abi"], { encoding: "utf8", timeout: 10_000 });
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  const abi = Number(printed.trim());
  if (!Number.isInteger(abi) || !(abi >= 0) || String(abi) !== printed.trim()) {
    throw makeRealmError("POLICY_DENIED");
  }
  return abi;
}

export type ProbeLandlockAbi = typeof defaultProbeLandlockAbi;

// Probes whether the host kernel can restrict unix-socket CONNECT by path, through the
// launcher's --probe-connect-unix mode: the probe is a ruleset creation carrying only
// LANDLOCK_ACCESS_FS_RESOLVE_UNIX (kernel 7.1; older kernels refuse it with EINVAL). The
// launcher prints 1 when the right exists and 0 when it does not, exiting 0 either way. Any failure — the launcher cannot run, exits nonzero, or prints something
// other than 0 or 1 — is a POLICY_DENIED, like the ABI probe: an unprobed host must never
// be guessed at, because a wrong guess either refuses a working session or claims a
// CONNECT grant the kernel cannot honour.
export function defaultProbeLandlockConnectUnix(launcherPath: string): boolean {
  let printed: string;
  try {
    printed = execFileSync(launcherPath, ["--probe-connect-unix"], { encoding: "utf8", timeout: 10_000 });
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  const answer = printed.trim();
  if (answer !== "0" && answer !== "1") {
    throw makeRealmError("POLICY_DENIED");
  }
  return answer === "1";
}

export type ProbeLandlockConnectUnix = typeof defaultProbeLandlockConnectUnix;

export interface SpawnConfinedRequest {
  readonly launcherPath: string;
  readonly rules: unknown;
  readonly agent: readonly string[];
  readonly env: { readonly [key: string]: string };
  readonly cwd: string;
}

// Runs the agent under the Landlock launcher and waits for it: the agent inherits this
// process's stdio (the SSH session channel), so no output is captured or bounded here.
// The rules travel on an inherited descriptor (launcher --rules-fd 3), never through a file:
// nothing another process can rewrite stands between building the rules and applying them.
// The launcher re-checks the kernel ABI and exits 97 without exec'ing anything when
// confinement cannot be honoured, and that code passes through as this verb's exit code.
export async function defaultSpawnConfined(request: SpawnConfinedRequest) {
  const rules = renderConfinementRulesFile(request.rules as ConfinementRules);
  const child = spawn(request.launcherPath, ["--rules-fd", "3", ...request.agent], {
    cwd: request.cwd,
    env: request.env,
    stdio: ["inherit", "inherit", "inherit", "pipe"],
  });
  const channel = child.stdio[3] as Writable;
  // A launcher that exits before reading everything breaks the pipe; its exit code reports
  // the failure, and it never applies a partial stream.
  channel.on("error", () => undefined);
  channel.end(rules);
  let outcome: unknown[];
  try {
    outcome = await once(child, "exit");
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  const code = outcome[0];
  return typeof code === "number" ? code : 1;
}
