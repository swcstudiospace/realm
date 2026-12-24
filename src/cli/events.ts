// realm events tail (Realm 20, E19, SPE-51416): reads the events spool the daemon writes under the state directory and prints
// the retained envelopes, oldest first. It is a plain file read: no daemon is needed, nothing is written, and nothing leaves the
// host. The envelope contract and its compatibility rules are docs/integration/events.md.
//
//   realm events tail [--since <seq>] [--session <id>] [--json]
//
// --since keeps only envelopes whose seq is greater than <seq>. The seq is per session, so with several sessions in the spool a
// consumer keeps one cursor per session and passes --session; without it the bound applies to every session. --json prints one
// envelope per line, exactly as the spool holds it; without it each line is "<ts> <session> #<seq> <name> <payload JSON>". Exit
// 0 with whatever was read (an absent spool is an empty reading); 2 for a usage error or an unresolvable state directory; 1 when the
// spool could not be read. Lines of a newer schema version, and lines that are not envelopes (a torn tail), are skipped and
// counted on stderr, never printed.

import { ERROR_CATALOGUE, type ErrorCode } from "../core/errors.js";
import { eventsDirOf, readSpool, type SpoolReadOptions } from "../events/spool.js";
import { isEventScope } from "../events/envelope.js";
import type { CliResult } from "./main.js";

const EVENTS_USAGE = "Usage: realm events tail [--since <seq>] [--session <id>] [--json]";

interface TailArgs {
  readonly options: SpoolReadOptions;
  readonly json: boolean;
}

function parseTailArgs(words: readonly string[]): TailArgs | undefined {
  if (words[0] !== "tail") {
    return undefined;
  }
  let sinceSeq: number | undefined;
  let sessionId: string | undefined;
  let json = false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    const value = words[index + 1];
    if (word === "--json" && !json) {
      json = true;
    } else if (word === "--since" && sinceSeq === undefined && value !== undefined && /^[0-9]{1,15}$/.test(value)) {
      sinceSeq = Number(value);
      index += 1;
    } else if (word === "--session" && sessionId === undefined && value !== undefined && isEventScope(value)) {
      sessionId = value;
      index += 1;
    } else {
      return undefined;
    }
  }
  return { options: { ...(sinceSeq === undefined ? {} : { sinceSeq }), ...(sessionId === undefined ? {} : { sessionId }) }, json };
}

// Runs `realm events <words>`. stateDir is resolved by the caller from the realm config; its failure is the catalogue code.
export function runEventsCommand(
  words: readonly string[],
  stateDir: () => { readonly stateDir: string } | { readonly code: ErrorCode },
): CliResult {
  const args = parseTailArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${EVENTS_USAGE}\n` };
  }
  const resolved = stateDir();
  if ("code" in resolved) {
    return { exitCode: 2, stdout: "", stderr: `realm events: cannot resolve a state directory (${resolved.code}: ${ERROR_CATALOGUE[resolved.code].reason})\n` };
  }
  let reading;
  try {
    reading = readSpool(eventsDirOf(resolved.stateDir), args.options);
  } catch {
    return { exitCode: 1, stdout: "", stderr: "realm events: the events spool could not be read\n" };
  }
  const lines = reading.events.map((envelope) =>
    args.json
      ? JSON.stringify(envelope)
      : `${envelope.ts} ${envelope.sessionId} #${String(envelope.seq)} ${envelope.name} ${JSON.stringify(envelope.payload)}`,
  );
  const skipped =
    reading.unsupported + reading.invalid === 0
      ? ""
      : `realm events: skipped ${String(reading.unsupported)} line(s) of a newer schema version and ${String(reading.invalid)} line(s) that are not envelopes\n`;
  return { exitCode: 0, stdout: lines.length === 0 ? "" : `${lines.join("\n")}\n`, stderr: skipped };
}
