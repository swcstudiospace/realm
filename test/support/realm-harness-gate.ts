// Realm quality-harness gate (QF-001/QF-002). The harness split lives here:
// hermetic node:test assertions run in CI always (green-or-skip-cleanly: they
// touch no container, daemon, network, or child process), while the live-gated
// runs below need an explicit operator opt-in plus Podman 5.x and skip with a
// named reason otherwise, exactly like the existing integration suites
// (test/integration/*, PODMAN_MISSING / PODMAN_UNSUPPORTED_VERSION).

import { podmanSkipReason, type PodmanProbe } from "../../src/runtime/podman-version.js";

// Opt-in variables for the live legs. The hermetic legs never read them.
export const LIVE_E2E_VARIABLE = "REALM_LIVE_E2E";
export const LIVE_PERF_VARIABLE = "REALM_LIVE_PERF";

export interface HarnessGateInputs {
  readonly env: NodeJS.ProcessEnv;
  readonly podman: PodmanProbe;
}

function liveSkipReason(
  variable: string,
  suite: string,
  marker: string,
  inputs: HarnessGateInputs,
): string | false {
  if (inputs.env[variable] !== "1") {
    return `${variable}=1 is not set; the live ${suite} run needs an explicit operator opt-in (${marker})`;
  }
  const podman = podmanSkipReason(inputs.podman);
  if (podman !== false) {
    return podman;
  }
  return false;
}

// QF-001 live e2e leg: REALM_LIVE_E2E=1 plus Podman 5.x, else a named skip.
export function e2eSkipReason(inputs: HarnessGateInputs): string | false {
  return liveSkipReason(LIVE_E2E_VARIABLE, "e2e", "REALM_LIVE_E2E_SKIP", inputs);
}

// QF-002 live perf leg: REALM_LIVE_PERF=1 plus Podman 5.x, else a named skip.
export function perfSkipReason(inputs: HarnessGateInputs): string | false {
  return liveSkipReason(LIVE_PERF_VARIABLE, "perf", "REALM_LIVE_PERF_SKIP", inputs);
}
