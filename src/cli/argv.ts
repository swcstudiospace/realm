// The realm command line's grammar: the command catalogue, the usage and help texts, and the parser for the commands main.ts
// reads flags for itself. Pure: it reads no file, no environment and no stream.

import { packageVersion } from "../core/package-version.js";
import { HOST_RUNTIMES } from "../host/runtimes.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import type { CliResult } from "./main.js";

export const CLI_COMMANDS = ["init", "up", "down", "status", "doctor", "heal", "mcp", "acp", "ssh-session", "anchor", "audit", "metrics", "checkpoint", "host", "rollback", "preflight", "broker", "events", "confinement", "lease", "reset", "drift", "verify-clean", "break-glass", "grant-dir", "crew", "gateway", "thread"] as const;
export type CliCommand = (typeof CLI_COMMANDS)[number];

const WORKSPACE = "[--workspace <absolute path>]";

// One synopsis per command: `realm <command> --help` prints its own, and the full usage lists them all.
const SYNOPSIS: Readonly<Record<CliCommand, string>> = Object.freeze({
  init: `realm init --image <name@sha256:digest> ${WORKSPACE} [--state-dir <absolute path>] [--hosts]`,
  up: `realm up ${WORKSPACE}`,
  down: `realm down ${WORKSPACE}`,
  status: `realm status ${WORKSPACE} [--minimal]`,
  doctor: "realm doctor [--workspace <absolute path> | --fix [--dry-run]]",
  heal: `realm heal ${WORKSPACE} [--dry-run]`,
  mcp: `realm mcp ${WORKSPACE} [--host <id>] [--reattach]`,
  acp: `realm acp ${WORKSPACE} [--host <id>] [--reattach]`,
  "ssh-session": "realm ssh-session --workspace <absolute path> -- <agent argv...>",
  anchor: "realm anchor --session <id> [--publish] [--rpc <url>] | realm anchor key --pubkey",
  audit: "realm audit verify [--file <path> | --session <id>] [--head <seq>:<sha256>] [--anchor <record.json>] | realm audit proof --session <id> --seq <n> [--anchor <record.json>]",
  metrics: `realm metrics ${WORKSPACE}`,
  checkpoint: "realm checkpoint create|restore --workspace <absolute path> --id <checkpointId>",
  host: "realm host <list|detect|status|install|uninstall|setup> [<host> ...] [--dry-run] [--config-home <absolute path>] [--workspace <absolute path> --key-line <key line>] | realm host token <status|rotate> [--revoke-previous]",
  rollback: "realm rollback --workspace <absolute path> --to <seq> [--yes <digest>]",
  preflight: "realm preflight --workspace <absolute path> [--host <id>] [--ttl-seconds <seconds>] | realm preflight --verify <receipt file> --workspace <absolute path> [--host <id>]",
  broker: "realm broker list --workspace <absolute path>",
  events: "realm events tail [--since <seq>] [--session <id>] [--json]",
  confinement: `realm confinement derive --graph <file> [--json] | realm confinement phase ${WORKSPACE} [--to <phase>] | realm confinement prove ${WORKSPACE} [--json] | realm confinement prove --verify <proof file>`,
  lease: "realm lease <status|acquire|renew|release|verify> ...",
  reset: "realm reset plan|run|rollback|status --session <id> [--confirm <inventory digest>]",
  drift: `realm drift [--json] ${WORKSPACE}`,
  "verify-clean": "realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--timeout-ms <ms>] -- <argv...> | realm verify-clean --verify <receipt file>",
  "break-glass": "realm break-glass request --grant <host:port|absolute path> --reason <text> --ttl <seconds> | approve <request-id> [--ttl <seconds>] | list | status | revoke <request-id>",
  "grant-dir": "realm grant-dir add --path <dir> --reason <text> [--scope read-only|read-write] [--ttl <seconds> | --standing] [--workspace <abs>] | revoke <grant-id> [--workspace <abs>] | list|status [--workspace <abs>]",
  crew: "realm crew create --member <role>=<absolute workspace path> ... | realm crew status [--crew <id>] | realm crew handoff --crew <id> --token <fencing token> | realm crew dissolve --crew <id> | realm crew verify <receipt file>",
  gateway: "realm gateway serve --config <absolute path>",
  thread: "realm thread list | realm thread status <threadId>",
});

export const USAGE = [
  `Usage: realm <${CLI_COMMANDS.join("|")}>`,
  ...CLI_COMMANDS.map((command) => `  ${SYNOPSIS[command]}`),
  "  realm <command> --help | realm --help | realm --version",
].join("\n");

function isCliCommand(value: string): value is CliCommand {
  return (CLI_COMMANDS as readonly string[]).includes(value);
}

function printed(text: string): CliResult {
  return { exitCode: 0, stdout: `${text}\n`, stderr: "" };
}

// `--help`, `--version` and `<command> --help`, each only as the whole command line, so a word of an inner argv (after `--`)
// is never taken for one. Undefined for anything else.
export function helpResult(argv: readonly string[]): CliResult | undefined {
  const [first, second] = argv;
  if (argv.length === 1 && (first === "--help" || first === "-h" || first === "help")) {
    return printed(USAGE);
  }
  if (argv.length === 1 && first === "--version") {
    return printed(packageVersion());
  }
  if (argv.length === 2 && first !== undefined && isCliCommand(first) && (second === "--help" || second === "-h")) {
    return printed(`Usage: ${SYNOPSIS[first]}`);
  }
  return undefined;
}

export interface ParsedArgv {
  readonly command: CliCommand;
  readonly workspace: string | undefined;
  // The words after `init`, `doctor`, `anchor`, `audit`, `checkpoint`, `host`, `rollback`, `preflight`, `broker`, `events`, `confinement`, `lease`, `reset`, `drift`, `verify-clean` or `crew`; empty for every other command.
  readonly words: readonly string[];
  // realm mcp and realm acp only: the canonical mcp-config host id of --host, and whether --reattach was given.
  readonly host: HostId | undefined;
  readonly reattach: boolean;
  // realm status only: --minimal (the two-state external view, Phase 93).
  readonly minimal: boolean;
}

// The one rule for an explicit --workspace: an absolute path, by string operations (node:path is outside the P6-D7
// allowlist): rooted, at least one segment, no `..` segment. An empty value is refused: it would resolve to the cwd.
export function isAbsoluteWorkspace(root: string): boolean {
  const segments = root.split("/");
  return root.startsWith("/") && segments.some((part) => part !== "") && !segments.includes("..");
}

// The canonical ids a stdio session may name with --host: the mcp-config hosts. An alias, a differently cased name, an unknown id
// and an extension host (omp, whose markers its plugin writes) all fail here.
function stdioHostOf(value: string): HostId | undefined {
  return HOST_IDS.find((id) => id === value && HOST_RUNTIMES[id].integration === "mcp-config");
}

// realm mcp and realm acp take --workspace <path>, --host <id> and --reattach in any order, each at most once.
function parseStdioArgv(command: "mcp" | "acp", rest: readonly string[]): ParsedArgv | undefined {
  let workspace: string | undefined;
  let host: HostId | undefined;
  let reattach = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--reattach") {
      if (reattach) {
        return undefined;
      }
      reattach = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) {
      return undefined;
    }
    if (flag === "--workspace" && workspace === undefined) {
      workspace = value;
    } else if (flag === "--host" && host === undefined) {
      host = stdioHostOf(value);
      if (host === undefined) {
        return undefined;
      }
    } else {
      return undefined;
    }
    index += 1;
  }
  return { command, workspace, words: [], host, reattach, minimal: false };
}

// `up`, `down` and `metrics` take no arguments or `--workspace <path>`; `status` also takes `--minimal`, each flag at most
// once in any order. `mcp` and `acp` also take `--host <id>` and `--reattach`. `init`, `anchor`, `audit`, `checkpoint`,
// `host`, `rollback`, `preflight`, `broker`, `events`, `confinement`, `lease`, `reset`, `drift`, `verify-clean` and `crew` take their own words. `doctor` takes --workspace <path>, --fix [--dry-run], or no flags.
export function parseArgv(argv: readonly string[]): ParsedArgv | undefined {
  const [command, ...rest] = argv;
  if (command === undefined || !isCliCommand(command)) {
    return undefined;
  }
  if (command === "init" || command === "anchor" || command === "audit" || command === "checkpoint" || command === "host" || command === "rollback" || command === "preflight" || command === "broker" || command === "events" || command === "confinement" || command === "lease" || command === "reset" || command === "drift" || command === "verify-clean" || command === "break-glass" || command === "grant-dir" || command === "crew" || command === "ssh-session" || command === "gateway" || command === "thread") {
    return { command, workspace: undefined, words: rest, host: undefined, reattach: false, minimal: false };
  }
  if (command === "mcp" || command === "acp") {
    return parseStdioArgv(command, rest);
  }
  if (command === "doctor") {
    if (rest.length === 0 || (rest[0] === "--fix" && (rest.length === 1 || (rest.length === 2 && rest[1] === "--dry-run")))) {
      return { command, workspace: undefined, words: rest, host: undefined, reattach: false, minimal: false };
    }
    if (rest.length === 2 && rest[0] === "--workspace" && rest[1] !== undefined) {
      return { command, workspace: rest[1], words: [], host: undefined, reattach: false, minimal: false };
    }
    return undefined;
  }
  if (command === "heal") {
    // realm heal takes --workspace <path> and --dry-run, each at most once in any order.
    let workspace: string | undefined;
    let dryRun = false;
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index];
      if (flag === "--dry-run") {
        if (dryRun) {
          return undefined;
        }
        dryRun = true;
        continue;
      }
      const value = rest[index + 1];
      if (flag === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
        index += 1;
        continue;
      }
      return undefined;
    }
    return { command, workspace, words: dryRun ? ["--dry-run"] : [], host: undefined, reattach: false, minimal: false };
  }
  if (command === "status") {
    let workspace: string | undefined;
    let minimal = false;
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index];
      if (flag === "--minimal") {
        if (minimal) {
          return undefined;
        }
        minimal = true;
        continue;
      }
      const value = rest[index + 1];
      if (flag === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
        index += 1;
        continue;
      }
      return undefined;
    }
    return { command, workspace, words: [], host: undefined, reattach: false, minimal };
  }
  if (rest.length === 0) {
    return { command, workspace: undefined, words: [], host: undefined, reattach: false, minimal: false };
  }
  const [flag, value] = rest;
  if (rest.length === 2 && flag === "--workspace" && value !== undefined) {
    return { command, workspace: value, words: [], host: undefined, reattach: false, minimal: false };
  }
  return undefined;
}
