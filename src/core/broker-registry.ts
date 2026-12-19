// The brokered capability registry (Realm 20, E9, "Brokered everything"). Everything secret-bearing a sandbox needs from the
// host, a git credential, a package registry token such as npm's, a generic HTTPS API token, is obtained through one
// broker (src/daemon/broker-core.ts) that decides each request against a typed registry. This module is that registry: the
// pure compile from the policy and the pure rules a request is matched with. It reads no file, no environment and no clock.
//
// Two policy keys feed it:
//   brokers          an array of declared capabilities (id, kind, hosts, paths, ttl, rate window, source);
//   gitCredentials   the Phase 106 key. It stays supported and is normalised here into the capability "git", so the legacy
//                    key and an equal `brokers` entry decide every request the same way.
// An invalid declaration, a duplicate id, or the reserved id "git" in `brokers` is SCHEMA_INVALID at policy load, never a
// silently narrowed registry. A request for a capability, host or path that is not declared matches nothing and is refused.

import type {
  BrokerCapabilityKind,
  BrokerCapabilityPolicy,
  GitCredentialsPolicy,
  Policy,
} from "../contract/validate.js";
import { makeRealmError } from "./errors.js";

// The id the legacy gitCredentials key is normalised to. It is also the capability a request that names none addresses, so a
// helper that predates the capability member keeps working. A `brokers` entry may not use it.
export const LEGACY_GIT_CAPABILITY_ID = "git";

// The defaults applied where the policy leaves a member out. The git rate is the Phase 106 window: a push or fetch asks about
// twice, so 20 a minute is generous for honest use and a looping process cannot turn the host into a token oracle.
const DEFAULT_TTL_SECONDS = 300;
const DEFAULT_RATE_REQUESTS = 20;
const DEFAULT_RATE_WINDOW_SECONDS = 60;
const DEFAULT_FILE_TOKEN_USERNAME = "token";

const MIN_TTL_SECONDS = 30;
const MAX_TTL_SECONDS = 300;
const MAX_RATE_REQUESTS = 1000;
const MAX_RATE_WINDOW_SECONDS = 3600;
const MAX_HOSTS = 8;
const MAX_PATHS = 64;
const MAX_CAPABILITIES = 16;
const MAX_REQUEST_PATH_CHARS = 200;
const MAX_TOKEN_FILE_CHARS = 4096;

// A capability id: lower-case letter first, then lower-case letters, digits and hyphens, at most 63 characters.
export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
// A lower-case DNS host name: letters, digits, dots and hyphens, starting and ending with a letter or digit.
export const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
// The path git sends with credential.useHttpPath: owner/name with an optional .git suffix and slashes at the ends.
const REPO_PATH_PATTERN = /^\/?([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;
const REPO_ENTRY_PATTERN = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
// A path made of safe segments: no percent escape, no query, no empty segment. Dot segments are refused apart.
const SEGMENT_CHARS = "[A-Za-z0-9._~@+-]+";
const REQUEST_PATH_PATTERN = new RegExp(`^/?(?:${SEGMENT_CHARS}(?:/${SEGMENT_CHARS})*/?)?$`);
const FILE_PATH_PATTERN = new RegExp(`^/(?:${SEGMENT_CHARS}(?:/${SEGMENT_CHARS})*/?)?$`);

// Where a capability's credential comes from. git-helper and gh are the Phase 106 sources of the git credential source
// (src/daemon/git-credential-source.ts); file-token reads a host file (src/daemon/file-token-source.ts).
export type BrokerSource =
  | { readonly type: "git-helper" | "gh" }
  | { readonly type: "file-token"; readonly tokenFile: string; readonly username: string };

// One declared capability, compiled: every default applied.
export interface BrokeredCapability {
  readonly id: string;
  readonly kind: BrokerCapabilityKind;
  readonly hosts: readonly string[];
  readonly paths: readonly string[];
  readonly ttlSeconds: number;
  readonly rate: { readonly requests: number; readonly windowMs: number };
  readonly source: BrokerSource;
}

function invalid(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function hasDotSegment(path: string): boolean {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

// The shape every request path must have before its capability is looked up: safe characters, no dot segment, bounded. The
// per-kind form (normalizeRequestPath) is checked once the capability is known.
export function isGenericRequestPath(path: string): boolean {
  return (
    path.length > 0 && path.length <= MAX_REQUEST_PATH_CHARS && REQUEST_PATH_PATTERN.test(path) && !hasDotSegment(path)
  );
}

// The path of a request in the form its capability's allowlist is matched in, or undefined when the path is not that kind's
// shape. git-credential: the lowercase owner/name of a repository (leading slash, trailing slash and .git removed).
// file-token: an absolute path with a single trailing slash removed, the root excepted.
export function normalizeRequestPath(kind: BrokerCapabilityKind, path: string): string | undefined {
  if (!isGenericRequestPath(path)) {
    return undefined;
  }
  if (kind === "git-credential") {
    const match = REPO_PATH_PATTERN.exec(path);
    if (match === null) {
      return undefined;
    }
    return `${match[1] ?? ""}/${match[2] ?? ""}`.toLowerCase();
  }
  if (!FILE_PATH_PATTERN.test(path)) {
    return undefined;
  }
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

// True when a normalised path is allowed by a capability's paths. git-credential: exact owner/name. file-token: an exact
// path, or, for an entry ending in "/", that directory itself or anything under it ("/" allows every path).
export function pathAllowed(capability: BrokeredCapability, path: string): boolean {
  if (capability.kind === "git-credential") {
    return capability.paths.includes(path);
  }
  return capability.paths.some((entry) => {
    if (!entry.endsWith("/")) {
      return entry === path;
    }
    return path === entry.slice(0, -1) || path.startsWith(entry);
  });
}

function checkHosts(hosts: readonly string[]): readonly string[] {
  if (hosts.length > MAX_HOSTS || !hosts.every((host) => HOST_PATTERN.test(host))) {
    return invalid();
  }
  return [...hosts];
}

function checkPaths(kind: BrokerCapabilityKind, paths: readonly string[]): readonly string[] {
  if (paths.length > MAX_PATHS) {
    return invalid();
  }
  for (const entry of paths) {
    const wellFormed =
      kind === "git-credential"
        ? REPO_ENTRY_PATTERN.test(entry)
        : entry.length <= MAX_REQUEST_PATH_CHARS && FILE_PATH_PATTERN.test(entry) && !hasDotSegment(entry);
    if (!wellFormed) {
      return invalid();
    }
  }
  return [...paths];
}

function checkedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    return invalid();
  }
  return value;
}

function sourceOf(spec: BrokerCapabilityPolicy): BrokerSource {
  if (spec.kind === "git-credential") {
    if (spec.tokenFile !== undefined || spec.username !== undefined) {
      return invalid();
    }
    return { type: spec.source ?? "git-helper" };
  }
  const { tokenFile, username } = spec;
  if (spec.source !== undefined || tokenFile === undefined) {
    return invalid();
  }
  if (
    !tokenFile.startsWith("/") ||
    tokenFile.length > MAX_TOKEN_FILE_CHARS ||
    tokenFile.includes("\0") ||
    tokenFile.split("/").includes("..") ||
    (username !== undefined && !USERNAME_PATTERN.test(username))
  ) {
    return invalid();
  }
  return { type: "file-token", tokenFile, username: username ?? DEFAULT_FILE_TOKEN_USERNAME };
}

function compileOne(spec: BrokerCapabilityPolicy): BrokeredCapability {
  if (!CAPABILITY_ID_PATTERN.test(spec.id) || spec.id === LEGACY_GIT_CAPABILITY_ID) {
    return invalid();
  }
  const requests = checkedInteger(spec.rate?.requests, DEFAULT_RATE_REQUESTS, 1, MAX_RATE_REQUESTS);
  const windowSeconds = checkedInteger(spec.rate?.windowSeconds, DEFAULT_RATE_WINDOW_SECONDS, 1, MAX_RATE_WINDOW_SECONDS);
  return {
    id: spec.id,
    kind: spec.kind,
    hosts: checkHosts(spec.hosts),
    paths: checkPaths(spec.kind, spec.paths),
    ttlSeconds: checkedInteger(spec.ttlSeconds, DEFAULT_TTL_SECONDS, MIN_TTL_SECONDS, MAX_TTL_SECONDS),
    rate: { requests, windowMs: windowSeconds * 1000 },
    source: sourceOf(spec),
  };
}

// The legacy gitCredentials key as the capability "git", or undefined when the key is off. The window is the Phase 106 one
// (20 requests a minute) and the ttl is the key's own.
export function capabilityOfGitCredentials(policy: GitCredentialsPolicy): BrokeredCapability | undefined {
  if (!policy.enabled) {
    return undefined;
  }
  return {
    id: LEGACY_GIT_CAPABILITY_ID,
    kind: "git-credential",
    hosts: [...policy.hosts],
    paths: [...policy.repos],
    ttlSeconds: policy.ttlSeconds,
    rate: { requests: DEFAULT_RATE_REQUESTS, windowMs: DEFAULT_RATE_WINDOW_SECONDS * 1000 },
    source: { type: policy.source },
  };
}

// The registry of a policy: the legacy git capability first (when enabled), then every declared one in order. Throws
// SCHEMA_INVALID on an invalid declaration, a duplicate id, or more than MAX_CAPABILITIES entries. Pure: the policy loader
// calls it so a bad registry fails at load, and the composition root calls it to build the broker.
export function compileBrokerRegistry(policy: Pick<Policy, "gitCredentials" | "brokers">): readonly BrokeredCapability[] {
  const declared = policy.brokers ?? [];
  if (declared.length > MAX_CAPABILITIES) {
    return invalid();
  }
  const registry: BrokeredCapability[] = [];
  const legacy = policy.gitCredentials === undefined ? undefined : capabilityOfGitCredentials(policy.gitCredentials);
  if (legacy !== undefined) {
    registry.push(legacy);
  }
  const seen = new Set<string>();
  for (const spec of declared) {
    if (seen.has(spec.id)) {
      return invalid();
    }
    seen.add(spec.id);
    registry.push(compileOne(spec));
  }
  return registry;
}
