// The confined agent spawn for `realm ssh-session` (Phase 88, P6-D1): the one place the SSH
// forced-command entry starts the agent process. It is the ssh-session counterpart of
// src/daemon/launch.ts, which holds the detached-daemon spawn for the CLI and hosts: kept
// separate from ssh-session.ts so the entry's refusal checks carry no child_process import,
// and named in the CHILD_PROCESS_ALLOWED and spawn allowlists in eslint.config.js. The exec
// gate closure (scripts/check/gate-closure.mjs) must never reach it: no gate entry imports
// the CLI, and ssh-session.ts is not a gate entry or a gate dependency.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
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

export interface SpawnConfinedRequest {
  readonly launcherPath: string;
  readonly rules: unknown;
  readonly agent: readonly string[];
  readonly env: { readonly [key: string]: string };
  // The pre-connected daemon control socket (V18-FDPASS), when fd passing succeeded. It is
  // handed to the child as fd 3 through the stdio list below: libuv dup2s it onto fd 3 in the
  // child with FD_CLOEXEC clear, which is the dup-and-keep-alive Node has no in-process API
  // for, and the launcher then carries it across its own exec to the agent (see
  // landlock-launch.c). This process keeps its end open and untouched for the whole spawn and
  // closes it afterwards; it never reads or writes it.
  readonly daemonSocket?: Socket;
  readonly cwd: string;
}

// Runs the agent under the Landlock launcher and waits for it: the agent inherits this
// process's stdio (the SSH session channel), so no output is captured or bounded here.
// The launcher contract is RULES_FILE then the command argv; it re-checks the kernel ABI
// and exits 97 without exec'ing anything when confinement cannot be honoured, and that
// code passes through as this verb's exit code. The rendered rules file is owner-only and
// removed once the launcher has read it (the child has exited or failed to start).
export async function defaultSpawnConfined(request: SpawnConfinedRequest) {
  const rulesDir = mkdtempSync(join(tmpdir(), "realm-ssh-rules-"));
  const rulesFile = join(rulesDir, "rules.txt");
  try {
    writeFileSync(rulesFile, renderConfinementRulesFile(request.rules as ConfinementRules), { mode: 0o600 });
    const child = spawn(request.launcherPath, [rulesFile, ...request.agent], {
      cwd: request.cwd,
      env: request.env,
      // With a daemon socket, the stdio list hands it to the child as fd 3 (dup2 by the
      // spawner, FD_CLOEXEC clear); without one, plain inheritance as before.
      stdio:
        request.daemonSocket === undefined
          ? "inherit"
          : ["inherit", "inherit", "inherit", request.daemonSocket],
    });
    let outcome: unknown[];
    try {
      outcome = await once(child, "exit");
    } catch {
      throw makeRealmError("POLICY_DENIED");
    }
    const code = outcome[0];
    return typeof code === "number" ? code : 1;
  } finally {
    rmSync(rulesDir, { recursive: true, force: true });
  }
}
