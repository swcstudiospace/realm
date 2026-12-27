// The read-only observer of the drift sentinel (Realm 20 E11). It reads the running container of one session through the two libpod
// calls that only read (info, inspect) and returns what the baseline is compared with: the image digest the engine reports, the
// io.realm.toolchains label, and the hardening properties the existing verifier (the one the create path and the adoption verdict
// use) refuses the container for. It starts, stops, removes and creates nothing, and its type admits no call that could: the libpod
// dependency is narrowed to the two read methods. When a toolchain prober is wired (src/health/toolchain-probe.ts) it also asks the
// sandbox which versions its toolchains report (FF-H-10), so a mislabelled image is seen for what it runs; that probe is one fixed,
// read-only command through the runner the daemon already uses, and a probe that cannot be made is an unavailable dimension.
//
// The declared toolchain baseline is read from sandbox/expected-digests.json, the file the image build is verified against
// (scripts/check/verify-image-digests.mjs), so the sentinel and the build share one source of truth. The package ships that file.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { ToolchainProbeResult } from "./drift.js";
import { digestOf, type HardeningBinding } from "../runtime/hardening.js";
import type { LibpodInspect } from "../runtime/libpod-client.js";
import { realmSandboxName } from "../runtime/openshell.js";
import { conformanceFailures, type ConformanceReaders, type SessionContainers } from "../runtime/session-execution.js";
import { grantedSandboxBindingOf } from "../runtime/session-grants.js";
import type { EnvironmentLike } from "../session/paths.js";

const TOOLCHAINS_LABEL_KEY = "io.realm.toolchains";
// The bound of one libpod call, in milliseconds: the same as the startup sweep's.
const OBSERVE_CALL_TIMEOUT_MS = 30_000;
const EXPECTED_DIGESTS_RELATIVE = ["sandbox", "expected-digests.json"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The sha256 digest of a digest-pinned image reference. A reference with no digest is SCHEMA_INVALID: the daemon loads only pinned
// images, so this is a defect, not an input.
export function pinnedImageDigest(image: string): string {
  const digest = digestOf(image);
  if (digest === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return digest;
}

// The declared toolchain versions by name from the text of sandbox/expected-digests.json. Anything that is not the declared shape
// (an object of name to an object with a version string) is SCHEMA_INVALID.
function toolchainsOfExpectedDigests(text: string): Readonly<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const toolchains = isRecord(parsed) ? parsed["toolchains"] : undefined;
  if (!isRecord(toolchains) || Object.keys(toolchains).length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const versions: Record<string, string> = {};
  for (const [name, entry] of Object.entries(toolchains)) {
    const version = isRecord(entry) ? entry["version"] : undefined;
    if (typeof version !== "string" || version === "") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    versions[name] = version;
  }
  return versions;
}

// The path of the shipped declaration: found by walking up from this module to the package root, as the schema and version
// readers do, so it resolves from the source and the compiled layout alike.
function expectedDigestsPath(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      return join(dir, ...EXPECTED_DIGESTS_RELATIVE);
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    dir = parent;
  }
}

// Reads the declared toolchain baseline. An unreadable or malformed file throws; the caller reports the dimension as unavailable.
export function loadToolchainBaseline(path: string = expectedDigestsPath()): Readonly<Record<string, string>> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return toolchainsOfExpectedDigests(text);
}

// What the observer reads of one running container.
export interface ContainerObservation {
  readonly imageDigest: string | undefined;
  readonly toolchainsLabel: string | undefined;
  readonly hardeningFailures: readonly string[] | undefined;
  // What the sandbox reported for its toolchains. Absent when no prober is wired.
  readonly toolchainsProbed?: ToolchainProbeResult;
  // True when the container could not be read this time (an engine failure or timeout), as opposed to gone: its dimensions are then
  // unavailable, not drifted. Set by the monitor when the observation itself fails.
  readonly unobserved?: boolean;
}

// The container a session is observed through: its id from the session record and the workspace root its binding derives from.
interface ObservedSession {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

interface DriftObserverDeps extends ConformanceReaders {
  // Only the two methods that read. The observer cannot reach a call that changes a container.
  readonly libpod: Pick<SessionContainers, "info" | "inspectContainer">;
  // The container id the session record names, or undefined when it names none.
  readonly containerIdOf: (sessionId: string) => string | undefined;
  // The configured digest-pinned image.
  readonly image: string;
  readonly secretRoot: string | undefined;
  readonly sandboxStateRoot: string | undefined;
  // The explicit operator opt-in to a rootful Podman, as the adoption verdict takes it.
  readonly allowRootfulPodman?: boolean;
  // The daemon state directory, whose grant store names the directories a session's sandbox mounts, and the host environment
  // their never-grantable set is derived from.
  readonly stateDir: string;
  readonly env?: EnvironmentLike | undefined;
  readonly callTimeoutMs?: number;
  // Asks the running sandbox of a session which versions its declared toolchains report (src/health/toolchain-probe.ts), or resolves
  // undefined when the probe could not be made. Absent, the toolchains dimension compares the image label. A rejection is the same
  // as undefined.
  readonly probeToolchains?: (sessionId: string) => Promise<Readonly<Record<string, string>> | undefined>;
}

export interface DriftObserver {
  observe(session: ObservedSession): Promise<ContainerObservation>;
}

const GONE: ContainerObservation = { imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined };

function stringAt(source: unknown, path: readonly string[]): string | undefined {
  let node: unknown = source;
  for (const key of path) {
    node = isRecord(node) ? node[key] : undefined;
  }
  return typeof node === "string" ? node : undefined;
}

// One probe, bounded: its versions, or "unavailable" when it resolves nothing, rejects or does not answer in time.
async function probeOf(
  probe: (sessionId: string) => Promise<Readonly<Record<string, string>> | undefined>,
  sessionId: string,
  timeoutMs: number,
): Promise<ToolchainProbeResult> {
  try {
    const versions = await withTimeout(probe(sessionId), timeoutMs, "TOOL_TIMEOUT");
    return versions === undefined ? { status: "unavailable" } : { status: "probed", versions };
  } catch {
    return { status: "unavailable" };
  }
}

export function createDriftObserver(deps: DriftObserverDeps): DriftObserver {
  const timeoutMs = deps.callTimeoutMs ?? OBSERVE_CALL_TIMEOUT_MS;
  return {
    async observe(session: ObservedSession): Promise<ContainerObservation> {
      const containerId = deps.containerIdOf(session.sessionId);
      if (containerId === undefined) {
        return GONE;
      }
      const { secretRoot, sandboxStateRoot } = deps;
      if (secretRoot === undefined || sandboxStateRoot === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const info = await withTimeout(deps.libpod.info(), timeoutMs, "PODMAN_MACHINE_DOWN");
      const inspect: LibpodInspect | null = await withTimeout(deps.libpod.inspectContainer(containerId), timeoutMs, "PODMAN_MACHINE_DOWN");
      if (inspect === null) {
        return GONE;
      }
      const binding: HardeningBinding = {
        image: deps.image,
        rootless: info.rootless || deps.allowRootfulPodman === true,
        sessionId: session.sessionId,
        ...grantedSandboxBindingOf({
          stateDir: deps.stateDir,
          sessionId: session.sessionId,
          roots: { workspaceRoot: session.workspaceRoot, stateRoot: sandboxStateRoot, secretRoot },
          sandboxName: realmSandboxName(session.sessionId),
          env: deps.env,
        }),
      };
      const probe = deps.probeToolchains;
      return {
        imageDigest: stringAt(inspect, ["ImageDigest"]),
        toolchainsLabel: stringAt(inspect, ["Config", "Labels", TOOLCHAINS_LABEL_KEY]),
        hardeningFailures: conformanceFailures(inspect, binding, deps),
        ...(probe === undefined ? {} : { toolchainsProbed: await probeOf(probe, session.sessionId, timeoutMs) }),
      };
    },
  };
}
