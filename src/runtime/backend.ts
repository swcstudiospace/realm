// Runtime backend selection seam (v19.0, FAB-12). The policy key runtime.backend chooses
// today's rootless Podman/OpenShell path (podman, the default) or the Nomad/Kata guest path
// (nomad-kata). This module carries only the name mapping and the status fragment a status
// reply names; the execution implementations live beside it.

import type { Policy, RuntimeBackend } from "../contract/validate.js";

// The runtime part of a status reply. Every backend names itself; the nomad-kata backend
// also names the active guest allocation id, null when it has none.
export interface RuntimeStatus {
  readonly backend: RuntimeBackend;
  readonly guestAllocId?: string | null;
}

// The backend a policy selects. An absent runtime key means podman, today's path.
export function runtimeBackendOf(policy: Pick<Policy, "runtime">): RuntimeBackend {
  return policy.runtime?.backend ?? "podman";
}

// The status fragment of one runtime backend. The nomad-kata backend always carries the
// guest allocation id field (null when no guest allocation exists); podman carries no such
// field because it has no guest allocation.
export function runtimeStatusOf(backend: RuntimeBackend, guestAllocId?: string | null): RuntimeStatus {
  return backend === "nomad-kata" ? { backend, guestAllocId: guestAllocId ?? null } : { backend };
}
