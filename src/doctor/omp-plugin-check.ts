// The omp-plugin doctor item (Phase 55, HEALTH-01), split from checks.ts on the muse-ssh-check seam style: this module owns
// its probe seam and options, and checks.ts passes the DoctorOptions members through.

import { RealmError } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import { withTimeout } from "../core/timeout.js";
import { createHostAdapter } from "../host/adapter.js";
import { defaultManifestFor } from "../host/manifest.js";
import { HOST_RUNTIMES } from "../host/runtimes.js";
import type { HostEnv } from "../host/types.js";
import { nullLogger } from "../observe/logger.js";
import type { CommandOutcome, RunCommand } from "../runtime/podman-probe.js";
import type { EnvironmentLike } from "../session/paths.js";
import { readOmpPresence } from "./checks-host.js";
import type { CheckResult } from "./checks.js";

// The newest Omp major line with a recorded live run (docs/integration/omp.md). A newer major runs, and the item warns.
const VERIFIED_OMP_MAJOR = 18;

export interface OmpPluginCheckOptions {
  readonly stateDir: string;
  // The host environment the version command inherits its allowlisted names from.
  readonly env: EnvironmentLike;
  readonly runCommand: RunCommand;
  // The bound for one probe step, in milliseconds.
  readonly timeoutMs: number;
  // Test seam: absent, the check reads the receipt, the shim target, the presence markers and `omp --version`.
  readonly probeOmpPlugin?: OmpPluginProbe;
}

// What the Omp plugin probe reports (Phase 55, HEALTH-01). installed false: no omp receipt.
// installed true: version is the parsed Omp version text (null when `omp --version` could not be
// read or parsed), target is whether the file the installed shim imports exists, liveSessions
// counts presence markers whose process is alive, and unreadableMarkers counts the rest.
export type OmpPluginTarget = "present" | "missing" | "unreadable";
export type OmpPluginReading =
  | { readonly installed: false }
  | {
      readonly installed: true;
      readonly version: string | null;
      readonly target: OmpPluginTarget;
      readonly liveSessions: number;
      readonly unreadableMarkers: number;
    };
export type OmpPluginProbe = () => Promise<OmpPluginReading>;

// The lowest Omp version the plugin was written for (docs/integration/omp-lifecycle-runbook.md
// prerequisites; D-1206 in test/support/omp-live.ts). Newer versions run and are recorded.
export const MIN_OMP_VERSION = "18.12.6";

// ---- Phase 55 item (HEALTH-01). Read-only: the check installs, removes and repairs nothing, and
// doctor --fix is unchanged. Every read goes through the injected probe, wrapped in withTimeout,
// so a hung probe is a TOOL_TIMEOUT fail, never a hung doctor run. A detail names the catalogue
// code, the version and counts only, never a path or file content.

const FIX_OMP_INSTALL = "Run realm host install omp, then rerun doctor. Doctor installs, removes and repairs nothing.";
const FIX_OMP_UPGRADE = `Upgrade Omp to ${MIN_OMP_VERSION} or later yourself, then rerun doctor. Realm does not install or upgrade Omp.`;
const FIX_OMP_BUILD = "Run npm run build so the built extension entry exists, then run realm host install omp and rerun doctor.";
const FIX_OMP_SHIM = "Inspect the installed Omp shim without following symlinks, repair it by hand, then run realm host install omp and rerun doctor.";
const FIX_OMP_MARKERS = "Inspect the hosts directory and the omp presence markers without following symlinks; restore a known-good marker or remove the unreadable one, then rerun doctor.";
const FIX_OMP_LOAD = "Start an Omp session yourself and wait for the realm status item to settle, then rerun doctor. Doctor never signals a process.";
const FIX_OMP_UNVERIFIED =
  "Check the guard in a scratch Omp session (a removed tool is refused, /realm-off gives the native tools back), or run an Omp release on the verified line; see docs/integration/omp.md.";
const FIX_OMP_INSPECT = "Inspect the Omp receipt and presence markers under the state directory without following symlinks, then rerun doctor.";

// The first x.y.z in the text (`omp --version` prints `omp/18.12.6`). Undefined when there is none.
const OMP_VERSION_PATTERN = /(?<!\d)(\d+)\.(\d+)\.(\d+)(?!\d)/;

function parseOmpVersionText(text: string): readonly [number, number, number] | undefined {
  const match = OMP_VERSION_PATTERN.exec(text);
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// Negative when a is older than b, zero when equal, positive when newer.
function compareOmpVersions(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// omp-plugin (HEALTH-01). Pass only when the plugin is installed, the Omp version is at least
// MIN_OMP_VERSION and on a live-verified release line, the shim target is present and a live presence marker names a
// loaded session.
export async function ompPluginCheck(options: OmpPluginCheckOptions): Promise<CheckResult> {
  const id = "omp-plugin" as const;
  const probe = options.probeOmpPlugin ?? defaultOmpPluginProbe(options);
  let reading: OmpPluginReading;
  try {
    reading = await withTimeout(probe(), options.timeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    return { id, status: "fail", detail: `omp plugin state could not be read (${error instanceof RealmError ? error.code : "SCHEMA_INVALID"})`, fix: FIX_OMP_INSPECT };
  }
  if (!reading.installed) {
    return { id, status: "warn", detail: "omp plugin not installed", fix: FIX_OMP_INSTALL };
  }
  if (reading.version === null) {
    return { id, status: "fail", detail: "omp version could not be read", fix: FIX_OMP_UPGRADE };
  }
  const version = parseOmpVersionText(reading.version);
  const minimum = parseOmpVersionText(MIN_OMP_VERSION);
  if (version === undefined || minimum === undefined || compareOmpVersions(version, minimum) < 0) {
    return {
      id,
      status: "fail",
      detail: `omp version ${reading.version} is not ${MIN_OMP_VERSION} or later`,
      fix: FIX_OMP_UPGRADE,
    };
  }
  if (reading.target === "missing") {
    return { id, status: "fail", detail: "omp extension target missing", fix: FIX_OMP_BUILD };
  }
  if (reading.target === "unreadable") {
    return { id, status: "fail", detail: "omp extension target unreadable", fix: FIX_OMP_SHIM };
  }
  if (reading.unreadableMarkers > 0) {
    return {
      id,
      status: "warn",
      detail: `omp plugin installed (omp ${reading.version}), ${String(reading.unreadableMarkers)} unreadable presence marker(s)`,
      fix: FIX_OMP_MARKERS,
    };
  }
  if (version[0] > VERIFIED_OMP_MAJOR) {
    return {
      id,
      status: "warn",
      detail: `omp ${reading.version} is newer than the live-verified ${String(VERIFIED_OMP_MAJOR)}.x release line, ${String(reading.liveSessions)} live plugin session(s), extension target present`,
      fix: FIX_OMP_UNVERIFIED,
    };
  }
  if (reading.liveSessions === 0) {
    return { id, status: "warn", detail: `omp ${reading.version} installed but not loaded, no live plugin session`, fix: FIX_OMP_LOAD };
  }
  return {
    id,
    status: "pass",
    detail: `omp ${reading.version} installed and loaded, ${String(reading.liveSessions)} live plugin session(s), extension target present`,
    fix: null,
  };
}

// The default probe reads only through the seams the other doctor items already read: the omp
// receipt and shim target through the host adapter, the presence markers through readOmpPresence,
// and the Omp version through runCommand. Each read is bounded by probeTimeoutMs. It writes
// nothing and starts nothing except the version command.
function defaultOmpPluginProbe(options: OmpPluginCheckOptions): OmpPluginProbe {
  return async (): Promise<OmpPluginReading> => {
    const { timeoutMs } = options;
    const env: HostEnv = { home: options.stateDir, env: {}, pathDirs: [] };
    const adapter = createHostAdapter(HOST_RUNTIMES.omp, defaultManifestFor("omp", packageVersion()), {
      stateDir: options.stateDir,
      adaptersDir: "",
      logger: nullLogger,
      now: () => new Date(),
      readTimeoutMs: timeoutMs,
    });
    const found = await adapter.status(env);
    if (found.status !== "installed" && found.status !== "drifted") {
      return { installed: false };
    }
    const version = await readOmpVersion(options, timeoutMs);
    const presence = await readOmpPresence(options.stateDir, timeoutMs);
    return {
      installed: true,
      version,
      target: found.extensionTarget ?? "unreadable",
      liveSessions: presence.live,
      unreadableMarkers: presence.unreadable,
    };
  };
}

// `omp --version` under the allowlisted environment names, bounded by timeoutMs. A failure to
// start, a non-zero exit, a timeout or unparseable output is null: the check then fails, because
// the right version cannot be proven. The output text never enters a detail.
async function readOmpVersion(options: OmpPluginCheckOptions, timeoutMs: number): Promise<string | null> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "XDG_RUNTIME_DIR"]) {
    const value = options.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  let outcome: CommandOutcome;
  try {
    outcome = await withTimeout(
      options.runCommand("omp", ["--version"], { env, timeoutMs }),
      timeoutMs,
      "TOOL_TIMEOUT",
    );
  } catch {
    return null;
  }
  if (outcome.exitCode !== 0) {
    return null;
  }
  const version = parseOmpVersionText(outcome.stdout);
  return version === undefined ? null : `${String(version[0])}.${String(version[1])}.${String(version[2])}`;
}
