// The toolchain probe of the drift sentinel (Realm 20 E11, FF-H-10). The io.realm.toolchains label of an image is a claim the image
// makes about itself: a mislabelled image passes a label comparison, and a custom image built from another release is compared with
// a label that agrees with its own contents but not with the baseline. The probe asks the running sandbox instead: it runs one fixed,
// read-only script (the same version commands the image build's own gate runs, sandbox/Dockerfile) through the OpenShell runner the
// daemon already uses for the sandbox exec, and reads one `name=version` line per declared toolchain.
//
// The script is built from the declared names only; a name this module has no command for cannot be probed, and the probe then
// reports nothing (the dimension is unavailable, never assumed fine). The script takes no input from the session, creates one scratch
// directory under the sandbox's temporary directory for the tools' state and removes it again. A toolchain whose command fails
// reports "missing" (a real finding: the declared tool does not run); a probe that cannot run at all, exits non-zero, times out or
// answers in a shape other than one line per declared name reports nothing (unavailable, not drift).

import { RealmError } from "../core/errors.js";
import type { OpenShellRunner } from "../runtime/openshell.js";
import { runSandboxExec } from "../runtime/session-execution.js";

// The command that prints each toolchain's version, as the image build's gate reads it (sandbox/Dockerfile, the toolchains gate).
const VERSION_COMMANDS: Readonly<Record<string, string>> = {
  python: "/usr/bin/python3 --version | sed 's/^Python //'",
  php: "/usr/bin/php -r 'echo PHP_VERSION;'",
  elixir: "/usr/bin/elixir -e 'IO.write(System.version())'",
  rust: "/opt/rust/bin/rustc --version | cut -d' ' -f2",
  csharp: "/opt/dotnet/dotnet --version",
  typescript: "/opt/typescript/bin/tsc --version | sed 's/^Version //'",
  bun: "/opt/bun/bin/bun --version",
};

// What a toolchain that did not run reports.
const MISSING = "missing";
// The longest version text taken from a line.
const MAX_VERSION_LENGTH = 64;
const VERSION_LINE = /^([a-z][a-z0-9-]*)=(.*)$/;
const DEFAULT_PROBE_TIMEOUT_MS = 25_000;

// The script that prints `name=version` for each name, or undefined when a name has no known version command.
function toolchainProbeScript(names: readonly string[]): string | undefined {
  const lines: string[] = [];
  for (const name of names) {
    const command = Object.hasOwn(VERSION_COMMANDS, name) ? VERSION_COMMANDS[name] : undefined;
    if (command === undefined) {
      return undefined;
    }
    lines.push(`printf '%s=%s\\n' '${name}' "$(${command} 2>/dev/null | head -n 1)"`);
  }
  return [
    'gate="$(mktemp -d)" || exit 3',
    'export HOME="$gate" DOTNET_CLI_HOME="$gate/dotnet" DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 DOTNET_GENERATE_ASPNET_CERTIFICATE=false',
    ...lines,
    'rm -rf "$gate"',
  ].join("\n");
}

// The versions in the probe's output: exactly one line for each of the names, in any order. Anything else (a missing, repeated or
// extra name, a line that is not `name=version`) is undefined. An empty version reads as "missing".
function parseToolchainProbe(stdout: string, names: readonly string[]): Readonly<Record<string, string>> | undefined {
  const versions: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    if (line === "") {
      continue;
    }
    const match = VERSION_LINE.exec(line);
    const name = match?.[1];
    const version = match?.[2];
    if (name === undefined || version === undefined || !names.includes(name) || Object.hasOwn(versions, name)) {
      return undefined;
    }
    const trimmed = version.trim().slice(0, MAX_VERSION_LENGTH);
    versions[name] = trimmed === "" ? MISSING : trimmed;
  }
  return Object.keys(versions).length === names.length ? versions : undefined;
}

export interface ToolchainProberOptions {
  readonly runner: OpenShellRunner;
  // The declared toolchain names (the keys of the baseline).
  readonly names: readonly string[];
  readonly timeoutMs?: number;
}

// The prober of a session's sandbox: resolves the versions it reported, or undefined when the probe could not be made.
export function createToolchainProber(options: ToolchainProberOptions): (sessionId: string) => Promise<Readonly<Record<string, string>> | undefined> {
  const script = toolchainProbeScript(options.names);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  return async (sessionId) => {
    if (script === undefined) {
      return undefined;
    }
    // The one sanctioned sandbox exec seam: it runs the script under the in-sandbox watchdog and maps a dead runner or a deadline to
    // REALM_NOT_ACTIVE and TOOL_TIMEOUT. Either means the probe could not be made, which is unavailable, never drift.
    let outcome: Awaited<ReturnType<typeof runSandboxExec>>;
    try {
      outcome = await runSandboxExec(options.runner, sessionId, ["/usr/bin/bash", "-c", script], timeoutMs);
    } catch (error) {
      if (error instanceof RealmError && (error.code === "REALM_NOT_ACTIVE" || error.code === "TOOL_TIMEOUT")) {
        return undefined;
      }
      throw error;
    }
    return outcome.exitCode === 0 && outcome.stdout !== undefined ? parseToolchainProbe(outcome.stdout, options.names) : undefined;
  };
}
