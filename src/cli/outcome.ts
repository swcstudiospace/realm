// The shared result of a refused command.

import { RealmError, type ErrorCode } from "../core/errors.js";
import type { CliResult } from "./main.js";

export function errnoCodeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function isDaemonAbsentSocket(error: unknown): boolean {
  const code = errnoCodeOf(error);
  return code === "ENOENT" || code === "ECONNREFUSED";
}

export function refusalCodeOf(error: unknown): ErrorCode {
  if (error instanceof RealmError) {
    return error.code;
  }
  return isDaemonAbsentSocket(error) ? "REALM_NOT_ACTIVE" : "SCHEMA_INVALID";
}

// Exit 1 with the catalogue code on stdout and the catalogue reason on stderr. A raw ENOENT/ECONNREFUSED socket or fs error
// reads as REALM_NOT_ACTIVE, any other non-RealmError as SCHEMA_INVALID; its message is not printed: it can carry a host path.
export function refusalResult(command: string, error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm ${command}: ${error.reason}\n` };
  }
  const code = refusalCodeOf(error);
  return { exitCode: 1, stdout: `${code}\n`, stderr: `realm ${command}: the request failed\n` };
}
