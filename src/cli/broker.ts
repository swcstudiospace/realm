// realm broker: the brokered capabilities of a workspace's session and how the broker has decided (Realm 20, E9).
//
//   realm broker list --workspace <absolute path>
//     Asks the daemon (the `broker` control method) for the capabilities the session's policy declares, as the broker
//     compiled them (id, kind, source kind, hosts, paths, ttl, rate window) and the decision counts (granted, refused, the
//     latest outcome code), and prints that status as JSON on stdout. It carries no credential, token file path or user
//     name: a status is safe to paste. Exit 0 when answered; 1 on a refusal (stdout names the catalogue code, stderr its
//     reason); 2 for a usage error.
//
// The module reads no process environment: the words arrive parsed and the socket path and the send function arrive in
// BrokerCliDeps.

import { RealmError, makeRealmError } from "../core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import type { CliResult, SendControlRequest } from "./main.js";

export interface BrokerCliDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
}

export const BROKER_USAGE =
  "Usage: realm broker list --workspace <absolute path> (prints the session's declared brokered capabilities and the broker's decision counts as JSON; no credential is ever printed)";

// The workspace of `list --workspace <path>`, or undefined for any other words.
function workspaceOf(words: readonly string[]): string | undefined {
  const [verb, flag, workspace, ...rest] = words;
  if (verb !== "list" || flag !== "--workspace" || workspace === undefined || rest.length > 0) {
    return undefined;
  }
  if (!workspace.startsWith("/") || workspace.length <= 1 || workspace.split("/").includes("..")) {
    return undefined;
  }
  return workspace;
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm broker: ${error.reason}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: "realm broker: the daemon is not running\n" };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm broker: the daemon answer could not be read\n" };
}

export async function runBrokerCommand(words: readonly string[], deps: BrokerCliDeps): Promise<CliResult> {
  const workspace = workspaceOf(words);
  if (workspace === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${BROKER_USAGE}\n` };
  }
  try {
    const reply = await deps.send(
      deps.socketPath,
      { id: 1, method: "broker", params: { selection: selectionOf(workspace) } },
      deps.timeoutMs ?? CONTROL_TIMEOUT_MS.broker,
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}
