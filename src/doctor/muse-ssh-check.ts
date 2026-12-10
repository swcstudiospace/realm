// The muse-ssh doctor item (Phase 88), extracted from checks.ts on the quota-check /
// gateway-store-check seam style: this module owns its probe seam and options, and
// checks.ts passes the DoctorOptions seam through and appends the result last.
//
// Read-only like the omp-plugin item: the check installs nothing and repairs nothing.
// Never optimistic: installed alone never passes; only a live presence marker (a muse-ssh
// process that loaded and settled an attach) makes the session active, and a marker is not
// proof the sandbox is healthy. Designated-but-not-active warns because writes for such a
// session stay blocked.

import { RealmError } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import { withTimeout } from "../core/timeout.js";
import { createHostAdapter } from "../host/adapter.js";
import { defaultManifestFor } from "../host/manifest.js";
import { HOST_RUNTIMES } from "../host/runtimes.js";
import type { HostEnv } from "../host/types.js";
import { nullLogger } from "../observe/logger.js";
import type { CheckResult } from "./checks.js";
import { museSshSessionStatus, readMuseSshPresence, type MuseSshSessionStatus } from "./checks-host.js";

// What the muse-ssh probe reports (Phase 88). installed false: no muse-ssh receipt. installed true:
// live counts presence markers whose process is alive and unreadable counts markers that could not
// be read. The session status itself is derived by museSshSessionStatus, never by the probe.
export type MuseSshReading =
  | { readonly installed: false }
  | {
      readonly installed: true;
      readonly live: number;
      readonly unreadable: number;
    };
export type MuseSshProbe = () => Promise<MuseSshReading>;

export interface MuseSshCheckOptions {
  // The state directory (D-37), resolved by the caller.
  readonly stateDir: string;
  // Muse-ssh seam (Phase 88). Absent, the check reads the muse-ssh receipt state through the host
  // adapter and the muse-ssh presence markers through readMuseSshPresence. Tests inject a fake so
  // no file is read.
  readonly probeMuseSsh?: MuseSshProbe;
  // The bound for one probe step, in milliseconds. Defaults to 5000 (the doctor default).
  readonly timeoutMs?: number;
}

const FIX_MUSE_SSH_INSTALL =
  "Run realm host install muse-ssh --workspace <absolute project path> --key-line '<the Muse public key line>', then rerun doctor. Doctor installs, removes and repairs nothing.";
const FIX_MUSE_SSH_LOAD =
  "Start a Muse SSH session yourself through the forced command and wait for the realm session to become active, then rerun doctor. Doctor never signals a process.";
const FIX_MUSE_SSH_MARKERS =
  "Inspect the hosts directory and the muse-ssh presence markers without following symlinks; restore a known-good marker or remove the unreadable one, then rerun doctor.";
const FIX_MUSE_SSH_INSPECT =
  "Inspect the muse-ssh receipt and presence markers under the state directory without following symlinks, then rerun doctor.";

const DEFAULT_PROBE_TIMEOUT_MS = 5000;

// muse-ssh (Phase 88). Warn when the host is not installed or is designated but not active (no live
// presence marker: writes for such a session stay blocked, so installed alone never passes); pass only
// on a live marker. Unreadable markers warn even when a live session exists, as for omp-plugin.
export async function museSshCheck(options: MuseSshCheckOptions): Promise<CheckResult> {
  const id = "muse-ssh" as const;
  const probe = options.probeMuseSsh ?? defaultMuseSshProbe(options);
  let reading: MuseSshReading;
  try {
    reading = await withTimeout(probe(), options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    return { id, status: "fail", detail: `muse-ssh host state could not be read (${error instanceof RealmError ? error.code : "SCHEMA_INVALID"})`, fix: FIX_MUSE_SSH_INSPECT };
  }
  if (!reading.installed) {
    return { id, status: "warn", detail: "muse-ssh host not installed", fix: FIX_MUSE_SSH_INSTALL };
  }
  if (reading.unreadable > 0) {
    return {
      id,
      status: "warn",
      detail: `muse-ssh host installed, ${String(reading.unreadable)} unreadable presence marker(s)`,
      fix: FIX_MUSE_SSH_MARKERS,
    };
  }
  const sessionStatus: MuseSshSessionStatus = museSshSessionStatus({ installed: reading.installed, live: reading.live });
  if (sessionStatus !== "active") {
    return {
      id,
      status: "warn",
      detail: "muse-ssh host installed but designated-not-active, no live muse-ssh session; writes stay blocked",
      fix: FIX_MUSE_SSH_LOAD,
    };
  }
  return {
    id,
    status: "pass",
    detail: `muse-ssh host installed and active, ${String(reading.live)} live session(s)`,
    fix: null,
  };
}

// The default probe reads only through the seams the other doctor items already read: the muse-ssh
// receipt state through the host adapter and the presence markers through readMuseSshPresence. It
// writes nothing and starts nothing. A drifted receipt still counts as installed fact; active rests
// only on the live marker count the caller derives with museSshSessionStatus.
function defaultMuseSshProbe(options: MuseSshCheckOptions): MuseSshProbe {
  return async (): Promise<MuseSshReading> => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const env: HostEnv = { home: options.stateDir, env: {}, pathDirs: [] };
    const adapter = createHostAdapter(HOST_RUNTIMES["muse-ssh"], defaultManifestFor("muse-ssh", packageVersion()), {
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
    const presence = await readMuseSshPresence(options.stateDir, timeoutMs);
    return { installed: true, live: presence.live, unreadable: presence.unreadable };
  };
}
