// realm rollback: reverse-order replay from the checkpoint chain (n2-4 SPE-45731).
//
// Two invocations. Without --yes, the command fetches the plan and prints it
// with the digest the operator must echo back: nothing executes. With
// --yes <digest>, the daemon re-derives the plan, refuses on digest mismatch,
// and replays the executable prefix, printing the stop-with-receipt outcome.
// The CLI never invents a digest: confirmation is the daemon's own plan hash.
//
// The module reads no process.env: words arrive parsed, the socket path and the
// send function arrive in RollbackDeps.

import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import type { BlockedStep, RollbackPlan, RollbackReceipt, ReplayStep } from "../rollback/replay.js";
import type { CliResult, SendControlRequest } from "./main.js";

export interface RollbackDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
}

export const ROLLBACK_USAGE =
  "Usage: realm rollback --workspace <absolute path> --to <seq> [--yes <digest> [--fence <token>]] (without --yes, prints the plan and its digest; with --yes, executes the confirmed replay; --fence is the fencing token of the session's lease holder, required to replay on a leased session)";

interface RollbackArgs {
  readonly workspace: string;
  readonly toSeq: number;
  readonly yes: string | undefined;
  readonly fence: number | undefined;
}

function parseRollbackArgs(words: readonly string[]): RollbackArgs | undefined {
  let workspace: string | undefined;
  let toSeq: number | undefined;
  let yes: string | undefined;
  let fence: number | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--workspace") {
      if (workspace !== undefined) {
        return undefined;
      }
      workspace = words[index + 1];
      index += 1;
    } else if (word === "--to") {
      if (toSeq !== undefined) {
        return undefined;
      }
      const raw = words[index + 1];
      index += 1;
      if (raw === undefined || !/^[0-9]+$/.test(raw)) {
        return undefined;
      }
      toSeq = Number.parseInt(raw, 10);
    } else if (word === "--fence") {
      const raw = words[index + 1];
      index += 1;
      if (fence !== undefined || raw === undefined || !/^[1-9][0-9]{0,15}$/.test(raw)) {
        return undefined;
      }
      fence = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(fence)) {
        return undefined;
      }
    } else if (word === "--yes") {
      if (yes !== undefined) {
        return undefined;
      }
      yes = words[index + 1];
      index += 1;
      if (yes === undefined || !/^[0-9a-f]{64}$/.test(yes)) {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  if (workspace === undefined || toSeq === undefined || !workspace.startsWith("/")) {
    return undefined;
  }
  // A fence belongs to the replay: a plan reads nothing it could guard.
  if (fence !== undefined && yes === undefined) {
    return undefined;
  }
  return { workspace, toSeq, yes, fence };
}

function formatStep(step: ReplayStep): string {
  return `  seq ${String(step.seq)} ${step.kind} ${step.path} (${step.correlationId})`;
}

function formatBlocked(blocked: BlockedStep): string {
  return `  blocked at seq ${String(blocked.seq)} (${blocked.tool}): ${blocked.reason}`;
}

function formatPlan(plan: RollbackPlan): string {
  const lines = [
    `rollback plan for ${plan.sessionId}: head ${String(plan.headSeq)} to ${String(plan.toSeq)}`,
    ...plan.steps.map(formatStep),
  ];
  if (plan.blockedAt !== null) {
    lines.push(formatBlocked(plan.blockedAt));
  }
  if (plan.pending.length > 0) {
    lines.push(`  pending: ${plan.pending.join(", ")}`);
  }
  lines.push(`  session fields: ${plan.sessionFields}`);
  lines.push(`  digest: ${plan.digest}`);
  return `${lines.join("\n")}\n`;
}

function formatReceipt(receipt: RollbackReceipt): string {
  const lines = [`rollback receipt ${receipt.planDigest}: ${String(receipt.done.length)} done`];
  for (const step of receipt.done) {
    lines.push(`  seq ${String(step.seq)} ${step.kind}`);
  }
  if (receipt.blockedAt !== null) {
    lines.push(formatBlocked(receipt.blockedAt));
  }
  if (receipt.pending.length > 0) {
    lines.push(`  pending: ${receipt.pending.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm rollback: ${error.reason}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  const message = error instanceof Error ? error.message : "unknown failure";
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: `realm rollback: ${message}\n` };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: `realm rollback: ${message}\n` };
}

export async function runRollbackCommand(words: readonly string[], deps: RollbackDeps): Promise<CliResult> {
  const args = parseRollbackArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${ROLLBACK_USAGE}\n` };
  }
  let selection;
  try {
    selection = selectionOf(args.workspace);
  } catch (error: unknown) {
    return refusal(error);
  }
  const timeoutMs = deps.timeoutMs ?? CONTROL_TIMEOUT_MS["rollback-plan"];
  try {
    if (args.yes === undefined) {
      const reply = await deps.send(
        deps.socketPath,
        { id: 1, method: "rollback-plan", params: { selection, toSeq: args.toSeq } },
        timeoutMs,
      );
      if (reply.error !== undefined) {
        throw makeRealmError(reply.error.code, reply.error.causeCode);
      }
      return { exitCode: 0, stdout: formatPlan(reply.result as RollbackPlan), stderr: "" };
    }
    const executeTimeoutMs = deps.timeoutMs ?? CONTROL_TIMEOUT_MS["rollback-execute"];
    const reply = await deps.send(
      deps.socketPath,
      { id: 1, method: "rollback-execute", params: { selection, toSeq: args.toSeq, planDigest: args.yes, ...(args.fence === undefined ? {} : { fence: args.fence }) } },
      executeTimeoutMs,
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: formatReceipt(reply.result as RollbackReceipt), stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}
