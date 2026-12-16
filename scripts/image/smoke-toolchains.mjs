// Smoke-tests the six run_code toolchains of a built sandbox image.
//
//   node scripts/image/smoke-toolchains.mjs --tag <image-ref> [--podman <command>]
//
// The io.realm.toolchains label names the version of each toolchain. For each language, one
// container with no network reports the toolchain's version and then builds or runs a minimal
// program with that toolchain's own tools. The version the container reports must equal the
// label's version. The PATH and environment are those the run-code launcher sets
// (sandbox/run-code), and the tools are the ones the Dockerfile installs and gates.
//
// Rust is compile-checked only, as run-code does: the image has no linker, so rustc emits
// metadata and nothing is linked or run.
//
// Exit 0: all six toolchains pass. Exit 1: the label is missing or malformed, or a toolchain
// fails. Exit 2: bad arguments. Each language prints one line: `PASS <lang> <version>` or
// `FAIL <lang>: <reason>`, where the reason is the first stderr line. Container output is
// never printed.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LABEL = "io.realm.toolchains";
const LANGUAGES = ["typescript", "python", "rust", "elixir", "php", "csharp"];
const CONTAINER_TIMEOUT_MS = 300_000;
const INSPECT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_REASON = 240;
const USAGE = "usage: node scripts/image/smoke-toolchains.mjs --tag <image-ref> [--podman <command>]";

// The launcher's PATH and locale, then a private scratch directory that is removed on exit.
const SHELL_ENV = [
  "set -eu",
  "export PATH=/usr/local/bin:/usr/bin:/bin:/opt/rust/bin:/opt/dotnet:/opt/typescript/bin",
  "export LANG=C.UTF-8",
  "export LC_ALL=C.UTF-8",
  "export PYTHONDONTWRITEBYTECODE=1",
  "export PYTHONUNBUFFERED=1",
  `d=$(mktemp -d /tmp/realm-smoke.XXXXXX)`,
  `trap 'rm -rf -- "$d"' EXIT`,
  `export TMPDIR="$d"`,
];

// The .NET variables of run-code, set only for the csharp check.
const DOTNET_ENV = [
  "export DOTNET_ROOT=/opt/dotnet",
  "export DOTNET_CLI_HOME=/tmp/dotnet-home",
  "export DOTNET_NOLOGO=1",
  "export DOTNET_CLI_TELEMETRY_OPTOUT=1",
  "export DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1",
  "export DOTNET_GENERATE_ASPNET_CERTIFICATE=false",
  "export DOTNET_MULTILEVEL_LOOKUP=0",
  "export DOTNET_CLI_USE_MSBUILD_SERVER=0",
  "export DOTNET_ADD_GLOBAL_TOOLS_TO_PATH=0",
  "export MSBUILDDISABLENODEREUSE=1",
  "export NUGET_PACKAGES=/tmp/dotnet-home/.nuget/packages",
  "export DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE=1",
];

const PRINT_VERSION = `printf 'realm-version %s\\n' "$version"`;

const BODIES = {
  typescript: [
    `version=$(tsc --version | cut -d' ' -f2)`,
    PRINT_VERSION,
    `cat > "$d/main.ts" <<'EOF'`,
    `const marker: string = "REALM_SMOKE_OK typescript";`,
    `console.log(marker);`,
    `EOF`,
    `tsc --target ES2022 --module commonjs --outDir "$d/out" "$d/main.ts"`,
    `/usr/local/bin/node "$d/out/main.js"`,
  ],
  python: [
    `version=$(python3 --version | cut -d' ' -f2)`,
    PRINT_VERSION,
    // --without-pip: the image has no python3-venv, so ensurepip is absent.
    `python3 -m venv --without-pip "$d/venv"`,
    `"$d/venv/bin/python" -c 'print("REALM_SMOKE_OK python")'`,
  ],
  rust: [
    `version=$(rustc --version | cut -d' ' -f2)`,
    PRINT_VERSION,
    `cat > "$d/main.rs" <<'EOF'`,
    `fn main() { println!("REALM_SMOKE_OK rust"); }`,
    `EOF`,
    `rustc --edition 2021 --crate-type bin --crate-name main --emit=metadata --out-dir "$d" "$d/main.rs"`,
    `printf 'REALM_SMOKE_OK rust\\n'`,
  ],
  elixir: [
    `version=$(elixir -e 'IO.write(System.version())')`,
    PRINT_VERSION,
    `mix --version >/dev/null`,
    `elixir -e 'IO.puts("REALM_SMOKE_OK elixir")'`,
  ],
  php: [
    `version=$(php -r 'echo PHP_VERSION;')`,
    PRINT_VERSION,
    `php -r 'echo "REALM_SMOKE_OK php\\n";'`,
  ],
  csharp: [
    `mkdir -p -m 0700 "$DOTNET_CLI_HOME"`,
    `version=$(dotnet --version)`,
    PRINT_VERSION,
    `cat > "$d/main.cs" <<'EOF'`,
    `System.Console.WriteLine("REALM_SMOKE_OK csharp");`,
    `EOF`,
    `dotnet run --file "$d/main.cs" --no-launch-profile -p:PublishAot=false -p:UseAppHost=false -p:NuGetAudit=false`,
  ],
};

function containerScript(language) {
  const env = language === "csharp" ? [...SHELL_ENV, ...DOTNET_ENV] : SHELL_ENV;
  return [...env, ...BODIES[language]].join("\n");
}

function parseArgs(argv) {
  const options = { tag: undefined, podman: "podman", help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help") {
      options.help = true;
      continue;
    }
    if (flag !== "--tag" && flag !== "--podman") {
      throw new Error(`unknown argument ${flag}`);
    }
    const value = argv[index + 1];
    index += 1;
    if (value === undefined || value.length === 0 || value.startsWith("-")) {
      throw new Error(`${flag} needs a value`);
    }
    if (flag === "--tag") {
      options.tag = value;
    } else {
      options.podman = value;
    }
  }
  if (!options.help && options.tag === undefined) {
    throw new Error("--tag is required");
  }
  return options;
}

function firstLine(text) {
  const line = String(text ?? "")
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line === undefined ? undefined : line.slice(0, MAX_REASON);
}

function failureReason(error, timeoutMs) {
  if (error.code === "ETIMEDOUT") {
    return `timed out after ${timeoutMs / 1000} s`;
  }
  return firstLine(error.stderr) ?? error.code ?? `exit ${error.status}`;
}

// Returns the label's versions, or the reason no version map exists.
function readLabel(podman, tag) {
  let raw;
  try {
    raw = execFileSync(
      podman,
      ["image", "inspect", "--format", `{{index .Config.Labels "${LABEL}"}}`, tag],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: INSPECT_TIMEOUT_MS },
    );
  } catch (error) {
    return { reason: `cannot inspect ${tag}: ${failureReason(error, INSPECT_TIMEOUT_MS)}` };
  }
  const text = raw.trim();
  if (text === "" || text === "<no value>") {
    return { reason: `${LABEL} label is missing` };
  }
  const versions = new Map();
  for (const entry of text.split(",")) {
    const [rawName, rawVersion, ...rest] = entry.split("=");
    const name = rawName?.trim() ?? "";
    const version = rawVersion?.trim() ?? "";
    if (name === "" || version === "" || rest.length > 0 || versions.has(name)) {
      return { reason: `${LABEL} label is malformed` };
    }
    versions.set(name, version);
  }
  return { versions };
}

function checkLanguage(podman, tag, language, versions) {
  const expected = versions.get(language);
  if (expected === undefined) {
    return `FAIL ${language}: missing from the ${LABEL} label`;
  }
  let stdout;
  try {
    stdout = execFileSync(
      podman,
      ["run", "--rm", "--network", "none", "--entrypoint", "/bin/sh", tag, "-c", containerScript(language)],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: CONTAINER_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      },
    );
  } catch (error) {
    return `FAIL ${language}: ${failureReason(error, CONTAINER_TIMEOUT_MS)}`;
  }
  const lines = stdout.split("\n");
  const versionLine = lines.find((line) => line.startsWith("realm-version "));
  if (versionLine === undefined) {
    return `FAIL ${language}: no version line in container output`;
  }
  const reported = versionLine.slice("realm-version ".length);
  if (reported !== expected) {
    return `FAIL ${language}: container reports ${reported}, label names ${expected}`;
  }
  if (!lines.includes(`REALM_SMOKE_OK ${language}`)) {
    return `FAIL ${language}: smoke marker missing from container output`;
  }
  return `PASS ${language} ${expected}`;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`smoke-toolchains: ${error instanceof Error ? error.message : "invalid arguments"}`);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const label = readLabel(options.podman, options.tag);
  let failed = false;
  for (const language of LANGUAGES) {
    const line =
      label.versions === undefined
        ? `FAIL ${language}: ${label.reason}`
        : checkLanguage(options.podman, options.tag, language, label.versions);
    if (line.startsWith("FAIL ")) {
      failed = true;
    }
    console.log(line);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
