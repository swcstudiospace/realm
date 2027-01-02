// Nomad/Kata project runtime backend (v19.0, FAB-12..14). One Nomad job is registered per
// project folder, on the Kata runtime, with the project folder as the guest's only workspace
// mount, no bridge networking, and the existing CPU, memory and PID limits from the policy
// resources. Its controller lifecycle maps onto the Nomad HTTP API:
//
//   create   register (or update) the project's job and return its job id as the container id
//   start    require the running allocation (restarting a stopped job first)
//   probe    healthy only while a running allocation exists
//   stop     stop the job's allocation without purging the job
//   destroy  stop each allocation and purge the job
//   status   backend name and the active guest allocation id
//   reap     startup reap: purge every realm-managed job and its allocations
//
// TLS (CA, client certificate, client key) and the ACL token come from the state directory
// through nomad-config, never from the process environment. A missing configuration refuses
// with SCHEMA_INVALID; an unreachable or refused connection refuses with OPENSHELL_GATEWAY_LOST;
// a non-2xx Nomad answer refuses with OPENSHELL_START_FAILED (create, start, probe, status,
// reap list) or AGENTOS_STOP_FAILED (stop, destroy). Nothing falls back to Podman.

import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import type { Policy } from "../contract/validate.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import type { CreateRequest, ExecutionService, ProbeResult } from "../core/ports.js";
import { sleep } from "../core/timeout.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "../session/paths.js";
import { runtimeBackendOf, runtimeStatusOf, type RuntimeStatus } from "./backend.js";
import { containerResourcesOf } from "./budget-resources.js";
import type { RuntimeConfig } from "./config.js";
import { profileResources, type ContainerResources } from "./hardening.js";
import { loadNomadConfig, type NomadConnection } from "./nomad-config.js";
import { clearNomadGuestRecords, removeNomadGuestRecord, writeNomadGuestRecord } from "./nomad-guest-record.js";

const JOB_ID_PREFIX = "realm-";
const JOB_ID_PATTERN = /^realm-[0-9a-f]{24}$/;
const WORKSPACE_MOUNT_DESTINATION = "/workspace";
const NANO_CPUS_PER_MILLI = 1_000_000;
const BYTES_PER_MIB = 1024 * 1024;
const NOMAD_TASK_DRIVER = "docker";
const KATA_RUNTIME_NAME = "kata-runtime";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SANDBOX_NAME_PREFIX = "realm-";
const MANAGED_META_KEY = "realm.managed";
const SESSION_META_KEY = "realm.session_id";
const WORKSPACE_META_KEY = "realm.workspace_root";
const TERMINAL_ALLOCATION_STATES: Readonly<Record<string, true>> = {
  complete: true,
  failed: true,
  lost: true,
};

export interface NomadHttpRequest {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly body?: string;
  readonly token: string;
  readonly timeoutMs: number;
}

export interface NomadHttpResponse {
  readonly status: number;
  readonly body: string;
}

// The HTTP seam: production uses node:https with the state directory's CA and mTLS client
// certificate; tests can inject a transport or run a fake HTTPS Nomad server.
export type NomadTransport = (connection: NomadConnection, request: NomadHttpRequest) => Promise<NomadHttpResponse>;

export interface NomadKataBackendOptions {
  // Runtime config (image digest and state directory) and the validated policy (budgets).
  readonly config: Pick<RuntimeConfig, "image" | "stateDir">;
  readonly policy: Policy;
  readonly transport?: NomadTransport;
  readonly requestTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly uid?: number;
}

export interface NomadReapResult {
  readonly jobsRemoved: readonly string[];
  readonly allocationsRemoved: readonly string[];
}

interface NomadAllocation {
  readonly id: string;
  readonly clientStatus: string;
  readonly desiredStatus: string;
  readonly index: number;
}

interface JobSpecInput {
  readonly jobId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly image: string;
  readonly resources: ContainerResources;
}

interface HttpResponse {
  readonly status: number;
  readonly body: string;
}

// The Nomad job id for one project folder, derived from its canonical path so the folder has
// exactly one job and one allocation regardless of aliases or repeated creates.
function jobIdOfWorkspace(canonicalWorkspaceRoot: string): string {
  const digest = createHash("sha256").update(canonicalWorkspaceRoot, "utf8").digest("hex");
  return `${JOB_ID_PREFIX}${digest.slice(0, 24)}`;
}

function requireJobId(containerId: string): string {
  if (!JOB_ID_PATTERN.test(containerId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return containerId;
}

function requireSandboxName(sandbox: string): void {
  if (!sandbox.startsWith(SANDBOX_NAME_PREFIX) || !isSessionId(sandbox.slice(SANDBOX_NAME_PREFIX.length))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function positiveMs(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!(resolved > 0) || !Number.isFinite(resolved)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return resolved;
}

function buildJobSpec(input: JobSpecInput): Record<string, unknown> {
  const cpuMhz = Math.round(input.resources.nanoCpus / NANO_CPUS_PER_MILLI);
  const memoryMb = Math.floor(input.resources.memoryBytes / BYTES_PER_MIB);
  return {
    ID: input.jobId,
    Name: input.jobId,
    Type: "service",
    Datacenters: ["dc1"],
    Namespace: "default",
    Meta: {
      [MANAGED_META_KEY]: "true",
      [SESSION_META_KEY]: input.sessionId,
      [WORKSPACE_META_KEY]: input.workspaceRoot,
    },
    TaskGroups: [
      {
        Name: "realm-guest",
        Count: 1,
        // No bridge networking: no group network block is sent and the Docker task driver runs
        // with network_mode "none" (no network interfaces). Nomad 1.9.4's network hook panics on
        // a task group Networks block with mode "none" combined with the Docker driver, so the
        // Docker-native none network mode carries the same isolation.
        Tasks: [
          {
            Name: "guest",
            Driver: NOMAD_TASK_DRIVER,
            Config: {
              image: input.image,
              runtime: KATA_RUNTIME_NAME,
              network_mode: "none",
              // The project folder is the guest's only workspace mount.
              volumes: [`${input.workspaceRoot}:${WORKSPACE_MOUNT_DESTINATION}`],
              pids_limit: input.resources.pidsLimit,
            },
            Resources: {
              CPU: cpuMhz,
              MemoryMB: memoryMb,
              MemoryMaxMB: memoryMb,
            },
          },
        ],
      },
    ],
  };
}

function jsonOf(body: string, code: ErrorCode): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw makeRealmError(code);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAllocations(value: unknown, code: ErrorCode): readonly NomadAllocation[] {
  if (!Array.isArray(value)) {
    throw makeRealmError(code);
  }
  const allocations: NomadAllocation[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = entry["ID"];
    if (typeof id !== "string" || id === "") {
      continue;
    }
    const clientStatus = entry["ClientStatus"];
    const desiredStatus = entry["DesiredStatus"];
    const modifyIndex = entry["ModifyIndex"];
    const createIndex = entry["CreateIndex"];
    const index = Math.max(
      typeof modifyIndex === "number" ? modifyIndex : 0,
      typeof createIndex === "number" ? createIndex : 0,
    );
    allocations.push({
      id,
      clientStatus: typeof clientStatus === "string" ? clientStatus : "",
      desiredStatus: typeof desiredStatus === "string" ? desiredStatus : "",
      index,
    });
  }
  return allocations;
}

function highestIndex(allocations: readonly NomadAllocation[]): NomadAllocation | undefined {
  let best: NomadAllocation | undefined;
  for (const allocation of allocations) {
    if (best === undefined || allocation.index > best.index) {
      best = allocation;
    }
  }
  return best;
}

function runningAllocation(allocations: readonly NomadAllocation[]): NomadAllocation | undefined {
  return highestIndex(
    allocations.filter((allocation) => allocation.clientStatus === "running" && allocation.desiredStatus !== "stop"),
  );
}

function activeAllocation(allocations: readonly NomadAllocation[]): NomadAllocation | undefined {
  const running = runningAllocation(allocations);
  if (running !== undefined) {
    return running;
  }
  return highestIndex(
    allocations.filter(
      (allocation) =>
        allocation.desiredStatus !== "stop" &&
        TERMINAL_ALLOCATION_STATES[allocation.clientStatus] !== true &&
        allocation.clientStatus !== "",
    ),
  );
}

// The production transport: a fresh TLS connection per request, verified against the state
// directory's CA with the state directory's client certificate, never following redirects
// and bounded in time and response size. Any failure is raised as a plain Error, which the
// caller maps to OPENSHELL_GATEWAY_LOST without carrying raw text.
// The Promise executor form is used because tsconfig's ES2023 lib has no Promise.withResolvers.
const httpsNomadTransport: NomadTransport = (connection, request) =>
  new Promise<NomadHttpResponse>((resolve, reject) => {
    const base = new URL(connection.address);
    const target = new URL(request.path, `${connection.address}/`);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Nomad-Token": request.token,
    };
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(request.body, "utf8"));
    }
    const options = {
      hostname: base.hostname,
      port: base.port === "" ? 443 : Number(base.port),
      path: `${target.pathname}${target.search}`,
      method: request.method,
      headers,
      ca: connection.caCert,
      cert: connection.clientCert,
      key: connection.clientKey,
      rejectUnauthorized: true,
      agent: false,
      ...(isIP(base.hostname) === 0 ? { servername: base.hostname } : {}),
    };
    const req = httpsRequest(options, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          res.destroy();
          reject(new Error("nomad response exceeded the bound"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", () => {
        reject(new Error("nomad response failed"));
      });
    });
    req.setTimeout(request.timeoutMs, () => {
      req.destroy(new Error("nomad request timed out"));
    });
    req.on("error", () => {
      reject(new Error("nomad request failed"));
    });
    if (request.body !== undefined) {
      req.write(request.body);
    }
    req.end();
  });

export class NomadKataBackend implements ExecutionService {
  readonly backend = "nomad-kata" as const;
  private readonly image: string;
  private readonly stateDir: string;
  private readonly resources: ContainerResources;
  private readonly transport: NomadTransport;
  private readonly requestTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly uid: number | undefined;

  constructor(options: NomadKataBackendOptions) {
    if (options.config.image === "" || !isAbsolute(options.config.stateDir)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.image = options.config.image;
    this.stateDir = options.config.stateDir;
    this.resources = containerResourcesOf(options.policy.budgets) ?? profileResources();
    this.transport = options.transport ?? httpsNomadTransport;
    this.requestTimeoutMs = positiveMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.startTimeoutMs = positiveMs(options.startTimeoutMs, DEFAULT_START_TIMEOUT_MS);
    this.pollIntervalMs = positiveMs(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    this.now = options.now ?? (() => Date.now());
    this.wait = options.wait ?? sleep;
    this.uid = options.uid;
  }

  // Registers (or updates) the project folder's job and returns its job id as the container id.
  async create(req: CreateRequest): Promise<{ readonly containerId: string }> {
    if (!isSessionId(req.idempotencyKey)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const pinned = bindRoot(req.workspaceRoot);
    const connection = this.loadConnection();
    const jobId = jobIdOfWorkspace(pinned.realPath);
    const spec = buildJobSpec({
      jobId,
      sessionId: req.idempotencyKey,
      workspaceRoot: pinned.realPath,
      image: this.image,
      resources: this.resources,
    });
    const response = await this.send(connection, "POST", "/v1/jobs", { Job: spec });
    if (response.status < 200 || response.status >= 300) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    return { containerId: jobId };
  }

  // Requires a running allocation of the job, restarting a stopped job first. A job that
  // does not exist is a failed start; a create must run first.
  async start(containerId: string, sandbox: string): Promise<void> {
    const jobId = requireJobId(containerId);
    requireSandboxName(sandbox);
    const connection = this.loadConnection();
    const response = await this.send(connection, "GET", `/v1/job/${encodeURIComponent(jobId)}`);
    if (response.status === 404) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    if (response.status < 200 || response.status >= 300) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    const job = jsonOf(response.body, "OPENSHELL_START_FAILED");
    if (!isRecord(job)) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    if (job["Stop"] === true) {
      const restart = await this.send(connection, "POST", "/v1/jobs", { Job: { ...job, Stop: false } });
      if (restart.status < 200 || restart.status >= 300) {
        throw makeRealmError("OPENSHELL_START_FAILED");
      }
    }
    const running = await this.waitForRunningAllocation(connection, jobId);
    writeNomadGuestRecord(this.stateDir, sandbox.slice(SANDBOX_NAME_PREFIX.length), jobId, running.id);
  }

  // Healthy only while a running allocation exists.
  async probe(containerId: string, sandbox: string): Promise<ProbeResult> {
    const jobId = requireJobId(containerId);
    requireSandboxName(sandbox);
    const connection = this.loadConnection();
    const allocations = await this.fetchAllocations(connection, jobId, "OPENSHELL_START_FAILED");
    if (allocations === null || runningAllocation(allocations) === undefined) {
      return "unhealthy";
    }
    return "healthy";
  }

  // Stops the job's allocation without purging the job, so a later start can run it again.
  async stop(containerId: string, sandbox: string): Promise<void> {
    const jobId = requireJobId(containerId);
    requireSandboxName(sandbox);
    const connection = this.loadConnection();
    const response = await this.send(connection, "POST", `/v1/job/${encodeURIComponent(jobId)}/stop`, {
      JobID: jobId,
      Purge: false,
    });
    if (response.status === 404) {
      removeNomadGuestRecord(this.stateDir, sandbox.slice(SANDBOX_NAME_PREFIX.length));
      return;
    }
    if (response.status < 200 || response.status >= 300) {
      throw makeRealmError("AGENTOS_STOP_FAILED");
    }
    removeNomadGuestRecord(this.stateDir, sandbox.slice(SANDBOX_NAME_PREFIX.length));
  }

  // Stops each allocation and purges the job, removing both the guest job and its allocation.
  async destroy(containerId: string, sandbox: string): Promise<void> {
    const jobId = requireJobId(containerId);
    requireSandboxName(sandbox);
    const connection = this.loadConnection();
    await this.removeJob(connection, jobId);
    removeNomadGuestRecord(this.stateDir, sandbox.slice(SANDBOX_NAME_PREFIX.length));
  }

  // The backend name and the active guest allocation id, or null when the job has none.
  // A missing job is reported as no allocation; any other Nomad failure refuses.
  async status(containerId: string): Promise<RuntimeStatus> {
    const jobId = requireJobId(containerId);
    const connection = this.loadConnection();
    const allocations = await this.fetchAllocations(connection, jobId, "OPENSHELL_START_FAILED");
    if (allocations === null) {
      return runtimeStatusOf(this.backend, null);
    }
    const active = activeAllocation(allocations);
    return runtimeStatusOf(this.backend, active?.id ?? null);
  }

  // Startup reap: purge every realm-managed job and its allocations. Jobs outside the
  // realm's own id shape are never touched.
  async reapGuests(): Promise<NomadReapResult> {
    const connection = this.loadConnection();
    const response = await this.send(connection, "GET", `/v1/jobs?prefix=${encodeURIComponent(JOB_ID_PREFIX)}`);
    if (response.status < 200 || response.status >= 300) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    const listed = jsonOf(response.body, "OPENSHELL_START_FAILED");
    if (!Array.isArray(listed)) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    const jobIds = new Set<string>();
    for (const entry of listed) {
      if (!isRecord(entry)) {
        continue;
      }
      const id = entry["ID"];
      if (typeof id === "string" && JOB_ID_PATTERN.test(id)) {
        jobIds.add(id);
      }
    }
    const jobsRemoved: string[] = [];
    const allocationsRemoved: string[] = [];
    for (const jobId of jobIds) {
      const removed = await this.removeJob(connection, jobId);
      jobsRemoved.push(jobId);
      allocationsRemoved.push(...removed);
    }
    clearNomadGuestRecords(this.stateDir);
    return { jobsRemoved, allocationsRemoved };
  }

  private loadConnection(): NomadConnection {
    return this.uid === undefined ? loadNomadConfig(this.stateDir) : loadNomadConfig(this.stateDir, { uid: this.uid });
  }

  private async send(
    connection: NomadConnection,
    method: NomadHttpRequest["method"],
    path: string,
    body?: unknown,
  ): Promise<HttpResponse> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request: NomadHttpRequest = {
      method,
      path,
      ...(payload === undefined ? {} : { body: payload }),
      token: connection.token,
      timeoutMs: this.requestTimeoutMs,
    };
    try {
      const response = await this.transport(connection, request);
      return { status: response.status, body: response.body };
    } catch {
      throw makeRealmError("OPENSHELL_GATEWAY_LOST");
    }
  }

  // The job's allocations, or null when the job does not exist (404). Any other non-2xx
  // answer refuses with the operation's catalogue code; a transport failure is already
  // OPENSHELL_GATEWAY_LOST from send.
  private async fetchAllocations(
    connection: NomadConnection,
    jobId: string,
    failureCode: ErrorCode,
  ): Promise<readonly NomadAllocation[] | null> {
    const response = await this.send(connection, "GET", `/v1/job/${encodeURIComponent(jobId)}/allocations`);
    if (response.status === 404) {
      return null;
    }
    if (response.status < 200 || response.status >= 300) {
      throw makeRealmError(failureCode);
    }
    return parseAllocations(jsonOf(response.body, failureCode), failureCode);
  }

  private async waitForRunningAllocation(connection: NomadConnection, jobId: string): Promise<NomadAllocation> {
    const deadline = this.now() + this.startTimeoutMs;
    for (;;) {
      const allocations = await this.fetchAllocations(connection, jobId, "OPENSHELL_START_FAILED");
      if (allocations === null) {
        throw makeRealmError("OPENSHELL_START_FAILED");
      }
      const running = runningAllocation(allocations);
      if (running !== undefined) {
        return running;
      }
      if (this.now() >= deadline) {
        throw makeRealmError("OPENSHELL_START_FAILED");
      }
      await this.wait(this.pollIntervalMs);
    }
  }

  // Stops every allocation the job has, then purges the job. Returns the allocation ids seen.
  private async removeJob(connection: NomadConnection, jobId: string): Promise<readonly string[]> {
    const allocations = await this.fetchAllocations(connection, jobId, "AGENTOS_STOP_FAILED");
    const allocationIds = allocations === null ? [] : allocations.map((allocation) => allocation.id);
    for (const allocationId of allocationIds) {
      const stopped = await this.send(
        connection,
        "POST",
        `/v1/allocation/${encodeURIComponent(allocationId)}/stop`,
        { AllocID: allocationId },
      );
      if (stopped.status === 404) {
        continue;
      }
      if (stopped.status < 200 || stopped.status >= 300) {
        throw makeRealmError("AGENTOS_STOP_FAILED");
      }
    }
    const purged = await this.send(connection, "DELETE", `/v1/job/${encodeURIComponent(jobId)}?purge=true`);
    if (purged.status !== 404 && (purged.status < 200 || purged.status >= 300)) {
      throw makeRealmError("AGENTOS_STOP_FAILED");
    }
    return allocationIds;
  }
}

// Builds the nomad-kata execution backend for a policy that selects it. A policy selecting
// podman is refused rather than silently building either backend.
export function createNomadKataBackend(options: NomadKataBackendOptions): NomadKataBackend {
  if (runtimeBackendOf(options.policy) !== "nomad-kata") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return new NomadKataBackend(options);
}
