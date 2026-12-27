// Builds the daemon's health monitor (Realm 20 E11, E12) from the parts the daemon already holds: its session registry and store, its
// libpod client, its loaded policy and runtime config. The monitor itself lives in src/health/monitor.ts; this module is only the
// edge that binds it to the daemon, so daemon.ts carries one call.
//
// The drift baseline is declared inside this repository: the image digest the daemon was configured with, the toolchain versions of
// sandbox/expected-digests.json and the digest of the policy the daemon loaded, which every session of this daemon is created under.

import { appendAudit } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { RealmError, type ErrorCode } from "../core/errors.js";
import { loadPolicyFile } from "../core/policy.js";
import { policyDigest } from "../health/digest.js";
import { warmPoolPolicyOf } from "./warm-pool-host.js";
import { scanWarmSlots } from "../session/warm-pool.js";
import { createDriftObserver, loadToolchainBaseline, pinnedImageDigest } from "../health/drift-observer.js";
import { createToolchainProber } from "../health/toolchain-probe.js";
import { startHealthMonitor, type HealAttemptResult, type HealthMonitor } from "../health/monitor.js";
import { newCorrelationId } from "../observe/ids.js";
import type { EventEmitter } from "../events/emitter.js";
import type { Logger } from "../observe/logger.js";
import type { Metrics } from "../observe/metrics.js";
import type { RuntimeConfig } from "../runtime/config.js";
import type { OpenShellRunner } from "../runtime/openshell.js";
import { readHostProcStatus } from "../runtime/kernel-caps.js";
import { readHostOciConfig } from "../runtime/seccomp-evidence.js";
import type { ConformanceReaders, SessionContainers } from "../runtime/session-execution.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { SessionStore } from "../session/store.js";
import { isSessionLockHeld, type SessionRegistry } from "./sessions.js";

// The cadences of the two monitor jobs, in milliseconds. The daemon entry enables the monitor by passing them (daemon/main.ts);
// without them no timer runs and no session is judged.
export interface DaemonHealthOptions {
  readonly intervalMs: number;
  readonly driftIntervalMs: number;
  // Test seam: the monotonic clock the SLI windows and heal bounds are measured on. Defaults to performance.now.
  readonly monotonicMs?: () => number;
  // Test seam: the declared toolchain baseline reader. Defaults to loadToolchainBaseline (sandbox/expected-digests.json).
  readonly loadToolchains?: () => Readonly<Record<string, string>>;
}

// The members of the daemon's start options the monitor reads. StartDaemonOptions satisfies it as it stands.
export interface DaemonHealthSource {
  readonly health?: DaemonHealthOptions;
  readonly policyPath: string;
  readonly secretRoot?: string;
  readonly sandboxStateRoot?: string;
  // The explicit operator opt-in to a rootful Podman, as the adoption verdict takes it.
  readonly allowRootfulPodman?: boolean;
  // The host readers of the hardening evidence. Default to the production readers.
  readonly readOciConfig?: ConformanceReaders["readOciConfig"];
  readonly readProcStatus?: ConformanceReaders["readProcStatus"];
  // The host environment the never-grantable set of directory grants is derived from.
  readonly env?: EnvironmentLike | undefined;
}

export interface DaemonHealthInputs {
  readonly options: DaemonHealthSource;
  readonly policy: Policy;
  readonly config: Pick<RuntimeConfig, "image">;
  readonly stateDir: string;
  readonly metrics: Metrics;
  readonly logger: Logger;
  readonly clock: () => Date;
  readonly registry: SessionRegistry;
  readonly store: Pick<SessionStore, "load">;
  readonly libpod: Pick<SessionContainers, "info" | "inspectContainer">;
  readonly isStopping: () => boolean;
  // The events fabric: the monitor's heal and escalation events.
  readonly events: Pick<EventEmitter, "emit">;
  // The runner the sandbox exec goes through. When given, the drift sentinel probes the toolchains the sandbox reports (FF-H-10);
  // absent, it compares the image label.
  readonly runOpenShell?: OpenShellRunner;
}

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

// The monitor of a daemon started with the health option, or undefined when it was started without it.
export function startDaemonHealth(inputs: DaemonHealthInputs): HealthMonitor | undefined {
  const { logger, registry, store, policy, options } = inputs;
  const cadence = options.health;
  if (cadence === undefined) {
    return undefined;
  }
  let toolchains: Readonly<Record<string, string>> | undefined;
  try {
    toolchains = (cadence.loadToolchains ?? ((): Readonly<Record<string, string>> => loadToolchainBaseline()))();
  } catch (error: unknown) {
    // The dimension then reports drifted with an unavailable baseline: a baseline that cannot be read confirms nothing.
    logger.warn("drift.baseline_unavailable", { code: codeOf(error) });
  }
  return startHealthMonitor({
    policy,
    stateDir: inputs.stateDir,
    metrics: inputs.metrics,
    logger,
    nowMs: () => inputs.clock().getTime(),
    monotonicMs: cadence.monotonicMs ?? ((): number => performance.now()),
    events: inputs.events,
    intervalMs: cadence.intervalMs,
    driftIntervalMs: cadence.driftIntervalMs,
    isStopping: inputs.isStopping,
    sessions: () =>
      [...registry.values()].map((entry) => ({
        sessionId: entry.sessionId,
        state: entry.handle.controller.snapshot().state,
        workspaceRoot: entry.pinned.realPath,
        operationInFlight: isSessionLockHeld(entry.sessionId),
      })),
    drift: {
      baseline: { imageDigest: pinnedImageDigest(inputs.config.image), toolchains, policyDigest: policyDigest(policy) },
      observer: createDriftObserver({
        libpod: inputs.libpod,
        stateDir: inputs.stateDir,
        env: options.env,
        containerIdOf: (sessionId) => store.load(sessionId)?.containerId ?? undefined,
        image: inputs.config.image,
        secretRoot: options.secretRoot,
        sandboxStateRoot: options.sandboxStateRoot,
        ...(options.allowRootfulPodman === undefined ? {} : { allowRootfulPodman: options.allowRootfulPodman }),
        readOciConfig: options.readOciConfig ?? readHostOciConfig,
        readProcStatus: options.readProcStatus ?? readHostProcStatus,
        ...(inputs.runOpenShell === undefined || toolchains === undefined
          ? {}
          : { probeToolchains: createToolchainProber({ runner: inputs.runOpenShell, names: Object.keys(toolchains) }) }),
      }),
      // The warm pool's slots are observed against the configured image and the pool's own readiness window.
      pool: { scan: () => scanWarmSlots(inputs.stateDir), image: inputs.config.image, maxAgeMs: () => warmPoolPolicyOf(policy).maxAgeMs },
      policyDigestNow: () => {
        try {
          return policyDigest(loadPolicyFile(options.policyPath));
        } catch (error: unknown) {
          logger.warn("drift.policy_unreadable", { code: codeOf(error) });
          return undefined;
        }
      },
    },
    // The existing bounded heal loop, through the session's own dispatcher so the attempt carries the dispatcher's audit pair. A
    // session the registry no longer holds is unbound: nothing to heal, and no heal is run.
    heal: async (sessionId): Promise<HealAttemptResult> => {
      const entry = registry.get(sessionId);
      if (entry === undefined) {
        return { outcome: "REALM_UNBOUND", healthy: false };
      }
      const outcome = await entry.handle.dispatcher.call({ heal: {} }, { correlationId: newCorrelationId() });
      if (outcome.outcome === "refused") {
        return { outcome: outcome.code, healthy: false };
      }
      if (outcome.tool !== "heal") {
        return { outcome: "ok", healthy: false };
      }
      const report = outcome.value;
      return {
        outcome: "ok",
        healthy: report.healthy,
        rounds: report.attempts,
        applied: report.actions.filter((action) => action.outcome === "applied").length,
        remaining: report.remaining,
      };
    },
    audit: (entry) => {
      appendAudit(inputs.stateDir, entry);
    },
  });
}
