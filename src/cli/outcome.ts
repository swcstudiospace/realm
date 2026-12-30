// The shared result of a refused command.

import { RealmError } from "../core/errors.js";
import type { CliResult } from "./main.js";

// Exit 1 with the catalogue code on stdout and the catalogue reason on stderr. Anything that is not a RealmError reads as
// SCHEMA_INVALID, and its message is not printed: it can carry a host path.
export function refusalResult(command: string, error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm ${command}: ${error.reason}\n` };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: `realm ${command}: the request failed\n` };
}
