// Closed libpod client over a Unix socket (D-54, RT-03, RT-09). The public surface is the methods below and
// nothing else. No method takes a path, a route name, or a raw request body from the caller: create takes a
// typed ContainerSpec, and its body is built here. The route table is libpod-routes.ts (provisional, D-48).
//
// Every request owns its socket. A timer races each request, and when it fires the
// request's socket is destroyed. withTimeout only rejects and cannot cancel, so it is not
// used here (F-P3-05). A transport failure or a timeout gives PODMAN_MACHINE_DOWN, the
// code D-53 gives a socket timeout. The bound is requestTimeoutMs (5 s), except for info, which has
// infoTimeoutMs (30 s), and container start, which has startTimeoutMs (30 s). Podman's start request performs
// the scratch-volume copy-up and launches conmon before it replies; on the live host that work measured 8 to
// 11 s under load, so the 5 s request bound aborted healthy starts and the lifecycle then removed the
// just-started container.
// An unexpected 5xx status gives PODMAN_REQUEST_FAILED. A malformed body or any other unexpected status gives
// SCHEMA_INVALID, and the response body is never echoed into an error.
//
// The client reads no environment and takes its socket path as an argument. The socket
// grants full engine access as the user (podman.md Q4), so it is never mounted into a
// session container. The client starts no process: the sandbox runtime is the container's main process, named in the create body.

import { request as httpRequest } from "node:http";
import { basename, isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { makeRealmError } from "../core/errors.js";
import {
  CHANNEL_MOUNT_OPTIONS,
  encodeResources,
  HARDENING_PROFILE,
  profileResources,
  RESOURCES_LABEL_KEY,
  resourcesWithinProfile,
  RUNTIME_ARGV,
  scratchVolumeNameOf,
  tmpfsOptionsOf,
  type ContainerResources,
} from "./hardening.js";
import { SECCOMP_PROFILE_FILE_NAME } from "./driver/seccomp-profile.js";
import type { SandboxGrantMount } from "./driver/sandbox-binding.js";
import {
  isRealmSandboxName,
  sessionOfRealmSandbox,
  OPENSHELL_ISOLATION_ROLE_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_VALUE,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
  OPENSHELL_SANDBOX_ROLE_VALUE,
} from "./openshell.js";
import {
  API_VERSION_PATTERN,
  CONTAINER_ID_PATTERN,
  checkRouteId,
  LIBPOD_API_VERSION_HEADER,
  LIBPOD_INFO_ROOTLESS_PATH,
  LIBPOD_INFO_VERSION_PATH,
  LIBPOD_LIST_ID_FIELD,
  LIBPOD_ROUTES,
  PING_PATH,
  routeTarget,
  VOLUME_NAME_PATTERN,
  type LibpodRoute,
} from "./libpod-routes.js";

// Evidence (Podman 5.7.1 rootless, measured six times): GET /libpod/info takes 4.4 to 5.9 s because the service runs dpkg
// lookups on its helper binaries, which is slow on hosts with a large package database. A container list takes 1 to 23 ms.
// A 5 s bound therefore cut info off about half the time, so info has its own, longer bound.
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
export const DEFAULT_INFO_TIMEOUT_MS = 30000;
// Container start has the info bound, not the request bound: the engine does the scratch-volume copy-up and
// conmon launch inside the start request, and that work can legitimately outlast the 5 s request bound.
export const DEFAULT_START_TIMEOUT_MS = 30000;
// How long a successful info reply is reused. Every create asks for it, and on the target host it takes 4 to 6 s, so a burst of
// creates shares one request. The value is the engine's rootless flag and version, which change only when Podman is reinstalled.
export const DEFAULT_INFO_TTL_MS = 60000;
// Seconds a force removal waits for a running container to exit before Podman kills it (the `timeout` query of the
// remove route). Realm containers are disposable sandboxes, so a force removal does not wait for a graceful exit. Podman's
// default is 10 s, which is longer than the request bound (crash recovery, RT-08).
export const FORCE_REMOVE_STOP_GRACE_SECONDS = 2;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const LABEL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// The user-namespace mapping of every sandbox: the realm account is mapped to the workload uid and gid (keep-id).
const WORKLOAD_USERNS = `uid=${String(HARDENING_PROFILE.workloadUid)},gid=${String(HARDENING_PROFILE.workloadGid)}`;

export interface LibpodClientOptions {
  // Absolute path of the seccomp profile file the driver wrote. Its name must be SECCOMP_PROFILE_FILE_NAME. A create names it
  // in the body, and a client built without it refuses every create, so no sandbox starts without the profile.
  readonly seccompProfilePath?: string;
  // Bound for one request, in addition to any grace period the request itself asks for.
  readonly requestTimeoutMs?: number;
  // Bound for the info request alone. Every route other than info and container start keeps requestTimeoutMs.
  readonly infoTimeoutMs?: number;
  // Bound for the container-start request alone, whose engine-side work includes the scratch-volume copy-up.
  readonly startTimeoutMs?: number;
  // How long a successful info reply is reused, in milliseconds. A failure is never reused, and concurrent calls share one request.
  readonly infoTtlMs?: number;
  // Explicit operator opt-in to accept a rootful Podman (REALM_ALLOW_ROOTFUL_PODMAN="1"). When set, creates omit the keep-id
  // user-namespace option and the engine's rootful default applies. Absent, every create carries keep-id.
  readonly allowRootfulPodman?: boolean;
  // The clock the info cache reads, in milliseconds. The default is performance.now(); a test passes a manual clock.
  readonly now?: () => number;
}

export interface LibpodInfo {
  readonly rootless: boolean;
  readonly version: string;
}

export interface LibpodContainerSummary {
  readonly id: string;
  // The container's labels as libpod reports them. Absent from a listing that carried none.
  readonly labels?: Readonly<Record<string, string>>;
}

// The raw inspect object. The hardening verifier (D-51) checks its fields and fails
// closed on any that are missing.
export type LibpodInspect = Readonly<Record<string, unknown>>;

// The typed spec a create takes. The create body is built from it and HARDENING_PROFILE, so a caller cannot add
// or change a field. The sandbox name is the container name and the sandbox-name label.
export interface ContainerSpec {
  // Container name and sandbox-name label: a container-name-safe string.
  readonly sandboxName: string;
  // A digest-pinned image reference: name, optional tag, then @sha256:<64 hex>.
  readonly image: string;
  // Absolute host path, bound read-write at the workspace destination.
  readonly workspaceDir: string;
  // Absolute host path, bound read-only at the state destination.
  readonly stateDir: string;
  // Absolute host path, bound read-write at the channel destination. It holds the runtime's bootstrap, TLS files and socket.
  readonly channelDir: string;
  // The tightened pids, memory and cpu limits of this sandbox (policy key budgets, E15). Absent, the profile's limits apply. Each
  // value must be a positive integer at or under the profile's, or the spec is refused (the budget can only tighten).
  readonly resources?: ContainerResources;
  // The sandbox's granted directories (Realm for AI Surfaces): one bind each, from the
  // session's grant binding (src/runtime/driver/sandbox-binding.ts). A read-write grant
  // binds with the workspace options, a read-only grant with the state options — the one
  // scope field of the grant record, enforced here as mount options. Absent, no grant binds.
  readonly grantMounts?: readonly SandboxGrantMount[];
}

interface Transport {
  readonly socketPath: string;
  readonly timeoutMs: number;
  readonly infoTimeoutMs: number;
  readonly startTimeoutMs: number;
}

interface HttpReply {
  readonly status: number;
  readonly text: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

interface RouteCall {
  // The value of the route's {id} segment: a container id, or a volume name.
  readonly id?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly graceMs?: number;
  // Replaces the transport's request bound for this call only.
  readonly timeoutMs?: number;
  // A JSON request body, built by this module from a typed spec. Absent for bodyless routes.
  readonly body?: string;
}

// The info reply this client holds. The value is fresh until expiresAt on this clock; a pending request is shared by concurrent
// callers.
interface InfoCache {
  readonly now: () => number;
  value: LibpodInfo | undefined;
  expiresAt: number;
  pending: Promise<LibpodInfo> | undefined;
}

export class LibpodClient {
  private readonly transport: Transport;
  private readonly seccompProfilePath: string | undefined;
  private readonly infoTtlMs: number;
  private readonly infoCache: InfoCache;
  private readonly allowRootfulPodman: boolean;

  constructor(socketPath: string, options: LibpodClientOptions = {}) {
    if (!isAbsolute(socketPath)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const infoTimeoutMs = options.infoTimeoutMs ?? DEFAULT_INFO_TIMEOUT_MS;
    if (!Number.isInteger(infoTimeoutMs) || infoTimeoutMs <= 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    if (!Number.isInteger(startTimeoutMs) || startTimeoutMs <= 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const infoTtlMs = options.infoTtlMs ?? DEFAULT_INFO_TTL_MS;
    if (!Number.isInteger(infoTtlMs) || infoTtlMs <= 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const seccompProfilePath = options.seccompProfilePath;
    if (
      seccompProfilePath !== undefined &&
      (!isAbsolute(seccompProfilePath) ||
        seccompProfilePath.includes("\0") ||
        basename(seccompProfilePath) !== SECCOMP_PROFILE_FILE_NAME)
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.seccompProfilePath = seccompProfilePath;
    this.allowRootfulPodman = options.allowRootfulPodman === true;
    this.infoTtlMs = infoTtlMs;
    this.infoCache = { now: options.now ?? (() => performance.now()), value: undefined, expiresAt: 0, pending: undefined };
    this.transport = Object.freeze({ socketPath, timeoutMs, infoTimeoutMs, startTimeoutMs });
  }

  // The engine's rootless flag and version. A fresh reply is reused for the info TTL, and concurrent calls share one request. A
  // failed request is never kept, so the next call asks again.
  async info(): Promise<LibpodInfo> {
    return readCachedInfo(this.infoCache, this.infoTtlMs, () => readInfo(this.transport));
  }

  // Containers, stopped ones included, whose label key has exactly the given value.
  async listContainersByLabel(key: string, value: string): Promise<LibpodContainerSummary[]> {
    if (!LABEL_KEY_PATTERN.test(key)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const filters = JSON.stringify({ label: [`${key}=${value}`] });
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.listContainers, {
      query: { all: "true", filters },
    });
    expectStatus(reply, [200]);
    const body = parseJson(reply.text);
    if (!Array.isArray(body)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return body.map((entry: unknown): LibpodContainerSummary => {
      const id = readPath(entry, [LIBPOD_LIST_ID_FIELD]);
      if (typeof id !== "string" || id === "") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const raw = readPath(entry, ["Labels"]);
      const labels: Record<string, string> = {};
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof value === "string") {
            labels[key] = value;
          }
        }
      }
      return { id, labels };
    });
  }

  // The raw inspect object, or null when the container does not exist.
  async inspectContainer(id: string): Promise<LibpodInspect | null> {
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.inspectContainer, { id });
    if (isAbsent(reply, "no such container")) {
      return null;
    }
    expectStatus(reply, [200]);
    const body = parseJson(reply.text);
    if (!isRecord(body)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return body;
  }

  // Asks the container to stop and gives it timeoutMs to do so. Success is a stop or an
  // already-stopped container. Any other status is an error, so a wrong route cannot
  // report a stop that did not happen.
  async stopContainer(id: string, timeoutMs: number): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const graceSeconds = Math.ceil(timeoutMs / 1000);
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.stopContainer, {
      id,
      query: { timeout: String(graceSeconds) },
      graceMs: timeoutMs,
    });
    expectStatus(reply, [204, 304]);
  }

  // Removes the container. A container that is already gone counts as removed, so a
  // repeated sweep is a no-op. The down sweep verifies zero orphans afterwards (D-68).
  async removeContainer(id: string, options: { readonly force: boolean }): Promise<void> {
    // A force removal of a running container makes Podman stop it first. Without a timeout query Podman waits its default
    // 10 s (SIGTERM, then SIGKILL), so the request outlived the 5 s bound while the removal went on in the background.
    // The query carries the short grace, and the request bound is extended by it the way stopContainer extends its own.
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.removeContainer, {
      id,
      query: options.force
        ? { force: "true", timeout: String(FORCE_REMOVE_STOP_GRACE_SECONDS) }
        : { force: "false" },
      graceMs: options.force ? FORCE_REMOVE_STOP_GRACE_SECONDS * 1000 : 0,
    });
    if (isAbsent(reply, "no such container")) {
      return;
    }
    // Podman 5.7.1 answers 200 with the removed id in a list. 204 is also accepted. The reply body is not read.
    expectStatus(reply, [200, 204]);
  }

  // Creates the container from the typed spec and returns its id. Podman answers 201 with the id. The body is
  // built here from the spec and the hardening profile; a caller cannot add a field.
  async createContainer(spec: ContainerSpec): Promise<string> {
    validateContainerSpec(spec);
    if (this.seccompProfilePath === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const body = JSON.stringify(containerCreateBody(spec, this.seccompProfilePath, this.allowRootfulPodman));
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.createContainer, { body });
    if (reply.status === 409) {
      throw makeRealmError("SANDBOX_NAME_IN_USE");
    }
    // An engine refusal of the create (a non-2xx reply, other than 409, whose body is Podman's error envelope) is the start failure. It
    // carries no catalogue code of its own: the client maps no code to it. Every other unexpected reply is SCHEMA_INVALID below.
    if (isEngineRefusal(reply)) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    expectStatus(reply, [201]);
    const id = readPath(parseJson(reply.text), [LIBPOD_LIST_ID_FIELD]);
    if (typeof id !== "string" || !CONTAINER_ID_PATTERN.test(id)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return id;
  }

  // Starts a created container. Podman answers 304 when it is already running; that counts as started, as
  // stopContainer counts an already-stopped container. The lifecycle reads the state afterwards.
  async startContainer(id: string): Promise<void> {
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.startContainer, {
      id,
      timeoutMs: this.transport.startTimeoutMs,
    });
    expectStatus(reply, [204, 304]);
  }

  // Creates a named volume with the given labels. Podman answers 201. A volume of that name already present is a 409, which is the
  // sandbox name in use: the caller refuses, and removes nothing. Any other status is an unexpected reply (see expectStatus).
  async createVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    const labelsValid = Object.keys(labels).every((key) => LABEL_KEY_PATTERN.test(key));
    if (!VOLUME_NAME_PATTERN.test(name) || !labelsValid) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const body = JSON.stringify({ Name: name, Labels: { ...labels } });
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.createVolume, { body });
    if (reply.status === 409) {
      throw makeRealmError("SANDBOX_NAME_IN_USE");
    }
    expectStatus(reply, [201]);
  }

  // The volume's name when Podman reports the volume, or null when no such volume exists. A 200 must name the volume asked for.
  async inspectVolume(name: string): Promise<{ readonly name: string } | null> {
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.inspectVolume, { id: name });
    if (isAbsent(reply, "no such volume")) {
      return null;
    }
    expectStatus(reply, [200]);
    const body = parseJson(reply.text);
    if (!isRecord(body) || body["Name"] !== name) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { name };
  }

  // The names of the volumes whose label key has exactly the given value. An empty list means none.
  async listVolumesByLabel(key: string, value: string): Promise<string[]> {
    if (!LABEL_KEY_PATTERN.test(key)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const filters = JSON.stringify({ label: [`${key}=${value}`] });
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.listVolumes, { query: { filters } });
    expectStatus(reply, [200]);
    const body = parseJson(reply.text);
    if (!Array.isArray(body)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return body.map((entry: unknown): string => {
      const name = readPath(entry, ["Name"]);
      if (typeof name !== "string" || !VOLUME_NAME_PATTERN.test(name)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return name;
    });
  }

  // Removes the named volume. A volume already gone counts as removed. Podman refuses a volume a container still uses with a 409;
  // that is an unexpected status here, so it is SCHEMA_INVALID and is never reported as removed.
  async removeVolume(name: string): Promise<void> {
    const reply = await exchangeRoute(this.transport, LIBPOD_ROUTES.removeVolume, { id: name });
    if (isAbsent(reply, "no such volume")) {
      return;
    }
    expectStatus(reply, [200, 204]);
  }
}

async function readInfo(transport: Transport): Promise<LibpodInfo> {
  const reply = await exchangeRoute(transport, LIBPOD_ROUTES.info, { timeoutMs: transport.infoTimeoutMs });
  expectStatus(reply, [200]);
  const body = parseJson(reply.text);
  const rootless = readPath(body, LIBPOD_INFO_ROOTLESS_PATH);
  const version = readPath(body, LIBPOD_INFO_VERSION_PATH);
  if (typeof rootless !== "boolean" || typeof version !== "string") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { rootless, version };
}

async function readCachedInfo(cache: InfoCache, ttlMs: number, load: () => Promise<LibpodInfo>): Promise<LibpodInfo> {
  if (cache.value !== undefined && cache.now() < cache.expiresAt) {
    return cache.value;
  }
  cache.pending ??= settleInfo(cache, ttlMs, load);
  return cache.pending;
}

// Runs the one shared request. A reply is kept for ttlMs, counted from the moment it arrived. A failure keeps nothing, and the
// pending marker is cleared either way, so the next call after it makes a new request.
async function settleInfo(cache: InfoCache, ttlMs: number, load: () => Promise<LibpodInfo>): Promise<LibpodInfo> {
  try {
    const info = await load();
    cache.value = info;
    cache.expiresAt = cache.now() + ttlMs;
    return info;
  } finally {
    cache.pending = undefined;
  }
}

async function exchangeRoute(transport: Transport, route: LibpodRoute, call: RouteCall): Promise<HttpReply> {
  checkRouteId(route, call.id);
  const apiVersion = await apiVersionOf(transport);
  const target = routeTarget(route, call.id, apiVersion, call.query);
  return exchange(transport.socketPath, route.method, target, (call.timeoutMs ?? transport.timeoutMs) + (call.graceMs ?? 0), call.body);
}

function exchange(socketPath: string, method: string, target: string, timeoutMs: number, body = ""): Promise<HttpReply> {
  return new Promise<HttpReply>((resolve, reject) => {
    let settled = false;
    const settle = (outcome: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const fail = (): void => {
      settle(() => {
        reject(makeRealmError("PODMAN_MACHINE_DOWN"));
      });
    };
    // agent: false gives each request its own socket, closed when the reply ends.
    const req = httpRequest(
      { socketPath, method, path: target, agent: false, headers: requestHeaders(body) },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            settle(() => {
              reject(makeRealmError("SCHEMA_INVALID"));
            });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          settle(() => {
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers });
          });
        });
        res.on("error", fail);
      },
    );
    req.on("error", fail);
    const timer = setTimeout(() => {
      fail();
      req.destroy();
    }, timeoutMs);
    req.end(body);
  });
}

// A bodyless request keeps the zero Content-Length it always sent. A request with a body is JSON.
function requestHeaders(body: string): Readonly<Record<string, string>> {
  if (body === "") {
    return { "Content-Length": "0" };
  }
  return { "Content-Length": String(Buffer.byteLength(body)), "Content-Type": "application/json" };
}

// A server error is the engine failing a well-formed request, so it is retryable. Any other unexpected status is a reply the
// client does not understand.
function expectStatus(reply: HttpReply, allowed: readonly number[]): void {
  if (!allowed.includes(reply.status)) {
    throw makeRealmError(reply.status >= 500 ? "PODMAN_REQUEST_FAILED" : "SCHEMA_INVALID");
  }
}

// True when a reply is a non-2xx answer whose JSON body is Podman's error envelope, which carries a string message. A non-JSON body
// fails in parseJson, as any other malformed reply does.
function isEngineRefusal(reply: HttpReply): boolean {
  if (reply.status >= 200 && reply.status < 300) {
    return false;
  }
  return typeof readPath(parseJson(reply.text), ["message"]) === "string";
}

// Podman answers an absent resource with a 404 whose JSON cause names its kind ("no such container", "no such volume"). Any other
// 404 is a wrong route or an unexpected reply, so it is never read as absence. A non-JSON 404 fails in parseJson.
function isAbsent(reply: HttpReply, cause: string): boolean {
  if (reply.status !== 404) {
    return false;
  }
  const body = parseJson(reply.text);
  return isRecord(body) && body["cause"] === cause;
}

// The API version each transport reported on /_ping. A failed probe is dropped, so the next call asks again.
const apiVersions = new WeakMap<Transport, Promise<string>>();

function apiVersionOf(transport: Transport): Promise<string> {
  const known = apiVersions.get(transport);
  if (known !== undefined) {
    return known;
  }
  const pending = pingApiVersion(transport).catch((error: unknown) => {
    apiVersions.delete(transport);
    throw error;
  });
  apiVersions.set(transport, pending);
  return pending;
}

async function pingApiVersion(transport: Transport): Promise<string> {
  const reply = await exchange(transport.socketPath, "GET", PING_PATH, transport.timeoutMs);
  expectStatus(reply, [200]);
  const version = reply.headers[LIBPOD_API_VERSION_HEADER];
  if (typeof version !== "string" || !API_VERSION_PATTERN.test(version)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return version;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

// The digest-pinned image reference the create body accepts: name, optional tag, then @sha256:<64 hex>.
const DIGEST_PINNED_IMAGE = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_.-]+)?@sha256:[a-f0-9]{64}$/;
// The CFS period in microseconds. NanoCpus is quota / period, so quota = nanoCpus * period / 1e9.
const CPU_PERIOD_MICROS = 100000;
const WORKSPACE_OPTIONS: readonly string[] = Object.freeze(["rw", "noexec", "nosuid", "nodev"]);
const STATE_OPTIONS: readonly string[] = Object.freeze(["ro", "noexec", "nosuid", "nodev"]);
// The scopes a grant mount may carry, as a runtime set: a spec is a value a caller
// assembled, so the validator's check is a real one even though the field is typed.
const GRANT_MOUNT_SCOPES: ReadonlySet<string> = new Set(["read-only", "read-write"]);

// Validates a spec before any engine request. It is pure: it reads no environment and sends nothing. It fails closed
// on a spec the body must not carry: a sandbox name without the realm prefix, without a session id, or outside the container-id pattern, an
// image outside the digest-pinned form, a host path that is relative or holds a NUL byte, or a host path that names a
// container-engine socket.
export function validateContainerSpec(spec: ContainerSpec): void {
  const socketNames = HARDENING_PROFILE.socketNames;
  const hostPaths = [spec.workspaceDir, spec.stateDir, spec.channelDir];
  // A granted directory's source is a host path under the same rules as the three binding
  // paths, and its destination must be the /grants/ shape grantDestinationOf derives.
  const grantMountsValid = (spec.grantMounts ?? []).every(
    (mount) =>
      isAbsolute(mount.source) &&
      !mount.source.includes("\0") &&
      !mount.source.split("/").some((segment) => socketNames.includes(segment)) &&
      mount.destination.startsWith("/grants/") &&
      GRANT_MOUNT_SCOPES.has(mount.scope),
  );
  // Two grants at one destination would collide in the create body: destinations are
  // unique across the spec's grant mounts (grantDestinationOf already keeps two grants
  // of one session apart; this refuses a spec assembled any other way).
  const grantDestinations = (spec.grantMounts ?? []).map((mount) => mount.destination);
  const grantDestinationsUnique = new Set(grantDestinations).size === grantDestinations.length;
  const valid =
    isRealmSandboxName(spec.sandboxName) &&
    sessionOfRealmSandbox(spec.sandboxName) !== undefined &&
    CONTAINER_ID_PATTERN.test(spec.sandboxName) &&
    DIGEST_PINNED_IMAGE.test(spec.image) &&
    (spec.resources === undefined || resourcesWithinProfile(spec.resources)) &&
    grantMountsValid &&
    grantDestinationsUnique &&
    hostPaths.every(
      (path) =>
        isAbsolute(path) && !path.includes("\0") && !path.split("/").some((segment) => socketNames.includes(segment)),
    );
  if (!valid) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Podman's REST API takes an rlimit type without the RLIMIT_ prefix and adds the prefix itself. Measured live on Podman 5.7.1 with
// runc: a body that names RLIMIT_NOFILE is created as RLIMIT_RLIMIT_NOFILE and the start fails with "wrong rlimit value". The
// profile keeps the OCI names, because those are the names the inspect reports and the verifier compares.
function restRlimitType(type: string): string {
  return type.replace(/^RLIMIT_/, "");
}

// The scratch volume a sandbox mounts, named for the session its sandbox name carries. A valid spec always carries one, since
// validateContainerSpec admits no other sandbox name.
function scratchVolumeOfSandbox(sandboxName: string): string {
  const sessionId = sessionOfRealmSandbox(sandboxName);
  if (sessionId === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return scratchVolumeNameOf(sessionId);
}

// The create body. Every field comes from the spec, from HARDENING_PROFILE, or, for seccomp_profile_path, from the profile file
// the client was built with, so the verifier and the create request read the same values. Nothing else is added.
function containerCreateBody(
  spec: ContainerSpec,
  seccompProfilePath: string,
  allowRootfulPodman: boolean,
): Readonly<Record<string, unknown>> {
  const profile = HARDENING_PROFILE;
  const resources = spec.resources ?? profileResources();
  // The sandbox container carries the profile's scratch paths and the runtime's CA directory.
  const scratch = [...profile.tmpfs, profile.supervisorCaDestination];
  return {
    name: spec.sandboxName,
    image: spec.image,
    entrypoint: [...RUNTIME_ARGV],
    user: profile.workloadUser,
    ...(allowRootfulPodman ? {} : { userns: { nsmode: "keep-id", value: WORKLOAD_USERNS } }),
    labels: {
      [OPENSHELL_MANAGED_LABEL_KEY]: OPENSHELL_MANAGED_LABEL_VALUE,
      [OPENSHELL_SANDBOX_NAME_LABEL_KEY]: spec.sandboxName,
      [OPENSHELL_ISOLATION_ROLE_LABEL_KEY]: OPENSHELL_SANDBOX_ROLE_VALUE,
      // Recorded only for a tightened sandbox, so the verifier knows what this container was created with (hardening.ts).
      ...(spec.resources === undefined ? {} : { [RESOURCES_LABEL_KEY]: encodeResources(spec.resources) }),
    },
    privileged: profile.privileged,
    cap_drop: ["ALL"],
    cap_add: [...profile.capAdd],
    no_new_privileges: profile.securityOpt.includes("no-new-privileges"),
    seccomp_profile_path: seccompProfilePath,
    read_only_filesystem: profile.readonlyRootfs,
    resource_limits: {
      pids: { limit: resources.pidsLimit },
      memory: { limit: resources.memoryBytes, swap: resources.memoryBytes },
      cpu: { quota: (resources.nanoCpus * CPU_PERIOD_MICROS) / 1_000_000_000, period: CPU_PERIOD_MICROS },
    },
    r_limits: profile.rlimits.map(({ type, limit }) => ({ type: restRlimitType(type), hard: limit, soft: limit })),
    netns: { nsmode: profile.networkMode },
    sysctl: { ...profile.sysctls },
    use_image_resolve_conf: true,
    tty: false,
    // The session's scratch volume, a named volume mounted read-write at the scratch destination (R2). Podman's named-volume field
    // carries it beside the bind and tmpfs mounts. The U option chowns the volume to the container user when the container is created:
    // the image's /scratch is root-owned and the volume-create UID and GID fields are ignored by the supported Podman (5.4.2), so
    // without U the workload cannot write under /scratch.
    volumes: [{ name: scratchVolumeOfSandbox(spec.sandboxName), dest: profile.scratchDestination, options: ["rw", "noexec", "nosuid", "nodev", "U"] }],
    mounts: [
      ...scratch.map((destination) => ({ type: "tmpfs", destination, options: [...tmpfsOptionsOf(destination)] })),
      { type: "bind", source: spec.workspaceDir, destination: profile.workspaceDestination, options: WORKSPACE_OPTIONS },
      { type: "bind", source: spec.stateDir, destination: profile.stateDestination, options: STATE_OPTIONS },
      { type: "bind", source: spec.channelDir, destination: profile.channelDestination, options: ["rw", ...CHANNEL_MOUNT_OPTIONS] },
      // One bind per granted directory, at the destination the binding derives, with the
      // options of its scope: read-write as the workspace binds, read-only as the state binds.
      ...(spec.grantMounts ?? []).map((mount) => ({
        type: "bind",
        source: mount.source,
        destination: mount.destination,
        options: mount.scope === "read-write" ? WORKSPACE_OPTIONS : STATE_OPTIONS,
      })),
    ],
  };
}
