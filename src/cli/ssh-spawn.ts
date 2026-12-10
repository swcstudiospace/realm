// The confined agent spawn for `realm ssh-session` (Phase 88, P6-D1): the one place the SSH
// forced-command entry starts the agent process. It is the ssh-session counterpart of
// src/daemon/launch.ts, which holds the detached-daemon spawn for the CLI and hosts: kept
// separate from ssh-session.ts so the entry's refusal checks carry no child_process import,
// and named in the CHILD_PROCESS_ALLOWED and spawn allowlists in eslint.config.js. The exec
// gate closure (scripts/check/gate-closure.mjs) must never reach it: no gate entry imports
// the CLI, and ssh-session.ts is not a gate entry or a gate dependency.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { renderConfinementRulesFile, type ConfinementRules } from "../host/confinement/landlock-rules.js";

export interface SpawnConfinedRequest {
  readonly launcherPath: string;
  readonly rules: unknown;
  readonly agent: readonly string[];
  readonly env: { readonly [key: string]: string };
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
      stdio: "inherit",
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
