// The environment a detached daemon may inherit (ONB-07, D-1505). Both start paths (the CLI spawn and
// startDetachedDaemon, both in src/daemon/launch.ts) pass this and nothing else. A name that is not on the allowlist, including a stale
// REALM_DRIVER_*_ROOT variable, does not reach the child. The gateway endpoint and its CA are kept: realm
// doctor runs inside the daemon and probes that endpoint with the CA. The allowlist holds paths, digests and the log
// level, and no credential but the one substrate token named below. REALM_LOG_LEVEL is kept so the entry can set the request log level.
// REALM_SKILL_DIRS is kept so the daemon entry resolves the knowledge tools' skill directories
// the operator configured for the CLI that spawned it (Phase 96). REALM_SUBSTRATE_MCP_URL and
// REALM_SUBSTRATE_TOKEN are kept for the substrate bridge the daemon entry resolves (Phase 97):
// the token is the one credential exception — a loopback bearer the daemon-side client sends
// only to that loopback URL and never logs or audits. REALM_ANCHOR_KEY_FILE (a path) and REALM_ANCHOR_RPC_URL are kept so an
// auto-started daemon publishes anchors as the operator configured them; the URL is never logged. SWARM_REALM_KEY_<REALM>, with REALM_SWARM_REALM and
// REALM_SWARM_ROOT, lets the daemon sign its calls to the swarm. REALM_SUBSTRATE_DATAPLANE turns on the gates of that bridge,
// and REALM_SUBSTRATE_RECEIPTS its tool receipts.

import type { EnvironmentLike } from "../session/paths.js";

const ALLOWED_EXACT: Readonly<Record<string, true>> = {
  PATH: true,
  HOME: true,
  XDG_RUNTIME_DIR: true,
  XDG_CONFIG_HOME: true,
  REALM_ALLOW_ROOTFUL_PODMAN: true,
  REALM_PODMAN_SOCKET: true,
  REALM_DRIVER_GATEWAY_ENDPOINT: true,
  REALM_DRIVER_SOCKET: true,
  REALM_DRIVER_GATEWAY_CA: true,
  REALM_DRIVER_SUPERVISOR_BINARY: true,
  REALM_DRIVER_SUPERVISOR_SHA256: true,
  REALM_LOG_LEVEL: true,
  REALM_SKILL_DIRS: true,
  REALM_SUBSTRATE_MCP_URL: true,
  REALM_SUBSTRATE_TOKEN: true,
  REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: true,
  REALM_ANCHOR_KEY_FILE: true,
  REALM_ANCHOR_RPC_URL: true,
  REALM_SUBSTRATE_DATAPLANE: true,
  REALM_SUBSTRATE_RECEIPTS: true,
  REALM_SWARM_REALM: true,
  REALM_SWARM_ROOT: true,
};

const HOST_PIN_PREFIX = "REALM_HOST_PIN_";
// The per-realm HMAC key of the swarm receiver (src/daemon/swarm-receiver.ts).
const SWARM_KEY_PREFIX = "SWARM_REALM_KEY_";

export function daemonSpawnEnv(source: EnvironmentLike): Readonly<Record<string, string>> {
  const selected: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) {
      continue;
    }
    if (Object.hasOwn(ALLOWED_EXACT, name) || name.startsWith(HOST_PIN_PREFIX) || name.startsWith(SWARM_KEY_PREFIX)) {
      selected[name] = value;
    }
  }
  return selected;
}
