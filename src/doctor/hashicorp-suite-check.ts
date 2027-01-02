// The HashiCorp suite doctor item (Phase 125, FAB-20): Nomad, Consul and Vault reachability and
// token validity for the supported deployment suite under deploy/hashicorp/. The item fails closed:
// a service that cannot be reached, a token that does not verify, an unexpected answer and a probe
// that throws or returns no usable reading all return status fail. Only three "ok" readings pass.
// No warning state exists, so an unreachable suite never reads as healthy.
//
// Details and fixes name the services and their state only. They never carry a token, an address,
// an HTTP status, an error message or a response body: the probe may receive secrets from the
// environment handed in at the entry edge, and none of them may reach doctor output. The default
// probe tests only the loopback endpoints the deployment binds (deploy/hashicorp/config/), reads
// TLS CA and client certificate paths from options.env (never the process environment), and never
// disables certificate verification. Tests inject a probe so no socket needs to open. Doctor
// installs, repairs and rotates nothing: the fix is an operator step. This module imports nothing
// from checks.ts or src/cli.

import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { EnvironmentLike } from "../session/paths.js";

const ID = "hashicorp-suite" as const;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

type HashicorpSuiteService = "nomad" | "consul" | "vault";

// The outcome of one service probe. "ok" means the agent answered and the token verified;
// "token-invalid" means it answered a fixed lookup request with 400, 401 or 403. "unhealthy"
// means it answered with another status. "unreachable" covers a refused, timed-out or broken
// connection.
export type HashicorpSuiteReading = "ok" | "unreachable" | "token-invalid" | "unhealthy";

export interface HashicorpSuiteStatus {
  readonly nomad: HashicorpSuiteReading;
  readonly consul: HashicorpSuiteReading;
  readonly vault: HashicorpSuiteReading;
}

// Test seam: resolves one reading per suite service. The default probe performs the loopback
// HTTP requests below. The probe receives no arguments; everything it needs is closed over by
// the caller or read from the environment handed in at the entry edge.
export type HashicorpSuiteProbe = () => Promise<HashicorpSuiteStatus>;

export interface HashicorpSuiteCheckOptions {
  // The host environment handed in at the entry edge (addresses, tokens and optional TLS file
  // paths: NOMAD_CACERT/NOMAD_CLIENT_CERT/NOMAD_CLIENT_KEY, CONSUL_CACERT/CONSUL_CLIENT_CERT/
  // CONSUL_CLIENT_KEY, VAULT_CACERT/VAULT_CLIENT_CERT/VAULT_CLIENT_KEY). Undefined reads no
  // variables, so the default probe uses loopback addresses with no token and fails closed.
  readonly env?: EnvironmentLike;
  // Test seam: inject a probe so no connection opens.
  readonly probe?: HashicorpSuiteProbe;
  // The bound on each HTTP request of the default probe, in milliseconds. Defaults to 5000.
  readonly timeoutMs?: number;
}

export interface HashicorpSuiteCheckResult {
  readonly id: "hashicorp-suite";
  readonly status: "pass" | "fail";
  readonly detail: string;
  readonly fix: string | null;
}

const SERVICE_ORDER: readonly HashicorpSuiteService[] = ["nomad", "consul", "vault"];
const SERVICE_LABEL: Readonly<Record<HashicorpSuiteService, string>> = {
  nomad: "Nomad",
  consul: "Consul",
  vault: "Vault",
};
const FAILURE_TEXT: Readonly<Record<Exclude<HashicorpSuiteReading, "ok">, string>> = {
  unreachable: "is unreachable",
  "token-invalid": "token did not verify",
  unhealthy: "answered unhealthy",
};
const FIX_SUITE =
  "Repair the named HashiCorp service or its token on the private management network using the checked-in deployment assets, then rerun doctor. Doctor never prints, stores or repairs a token.";

interface ServiceTarget {
  readonly baseUrl: string;
  readonly path: string;
  readonly header: string;
  readonly token: string | undefined;
  readonly caPath: string | undefined;
  readonly certPath: string | undefined;
  readonly keyPath: string | undefined;
}

function envValue(env: EnvironmentLike | undefined, key: string): string | undefined {
  const value = env?.[key]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function baseUrlOf(env: EnvironmentLike | undefined, keys: readonly string[], fallback: string): string {
  let raw: string | undefined;
  for (const key of keys) {
    raw = envValue(env, key);
    if (raw !== undefined) {
      break;
    }
  }
  const value = (raw ?? fallback).trim();
  const withScheme = value.includes("://") ? value : `http://${value}`;
  return withScheme.replace(/\/+$/u, "");
}

function targetsOf(env: EnvironmentLike | undefined): Readonly<Record<HashicorpSuiteService, ServiceTarget>> {
  return {
    nomad: {
      baseUrl: baseUrlOf(env, ["NOMAD_ADDR"], "http://127.0.0.1:4646"),
      path: "/v1/agent/self",
      header: "X-Nomad-Token",
      token: envValue(env, "NOMAD_TOKEN"),
      caPath: envValue(env, "NOMAD_CACERT"),
      certPath: envValue(env, "NOMAD_CLIENT_CERT"),
      keyPath: envValue(env, "NOMAD_CLIENT_KEY"),
    },
    consul: {
      baseUrl: baseUrlOf(env, ["CONSUL_HTTP_ADDR"], "http://127.0.0.1:8500"),
      path: "/v1/agent/self",
      header: "X-Consul-Token",
      token: envValue(env, "CONSUL_HTTP_TOKEN") ?? envValue(env, "CONSUL_TOKEN"),
      caPath: envValue(env, "CONSUL_CACERT"),
      certPath: envValue(env, "CONSUL_CLIENT_CERT"),
      keyPath: envValue(env, "CONSUL_CLIENT_KEY"),
    },
    vault: {
      baseUrl: baseUrlOf(env, ["VAULT_ADDR"], "http://127.0.0.1:8200"),
      path: "/v1/auth/token/lookup-self",
      header: "X-Vault-Token",
      token: envValue(env, "VAULT_TOKEN"),
      caPath: envValue(env, "VAULT_CACERT"),
      certPath: envValue(env, "VAULT_CLIENT_CERT"),
      keyPath: envValue(env, "VAULT_CLIENT_KEY"),
    },
  };
}

interface TlsFiles {
  readonly ca?: Buffer;
  readonly cert?: Buffer;
  readonly key?: Buffer;
}

function readTlsFiles(target: ServiceTarget): TlsFiles {
  const files: { ca?: Buffer; cert?: Buffer; key?: Buffer } = {};
  if (target.caPath !== undefined) {
    files.ca = readFileSync(target.caPath);
  }
  if (target.certPath !== undefined) {
    files.cert = readFileSync(target.certPath);
  }
  if (target.keyPath !== undefined) {
    files.key = readFileSync(target.keyPath);
  }
  return files;
}

// One fixed-read request over node:http or node:https. TLS verification stays enabled and CA and
// client certificate material come only from the env paths handed in at the entry edge. The
// response body is drained unread: no content is needed, and no content or error text is kept.
// Any failure of the request is "unreachable"; the caller never sees the raw error, so a token, a
// path or an address cannot leak through it.
async function probeService(target: ServiceTarget, timeoutMs: number): Promise<HashicorpSuiteReading> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.token !== undefined) {
    headers[target.header] = target.token;
  }
  let url: URL;
  try {
    url = new URL(`${target.baseUrl}${target.path}`);
  } catch {
    return "unreachable";
  }
  const isHttps = url.protocol === "https:";
  if (url.protocol !== "http:" && !isHttps) {
    return "unreachable";
  }
  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  const port = url.port === "" ? (isHttps ? 443 : 80) : Number(url.port);
  const path = `${url.pathname}${url.search}`;
  return new Promise<HashicorpSuiteReading>((resolve) => {
    let settled = false;
    const finish = (reading: HashicorpSuiteReading): void => {
      if (!settled) {
        settled = true;
        resolve(reading);
      }
    };
    try {
      const onResponse = (response: IncomingMessage): void => {
        const status = response.statusCode ?? 0;
        response.resume();
        response.on("error", () => {
          finish("unreachable");
        });
        if (status >= 200 && status < 300) {
          finish("ok");
        } else if (status === 400 || status === 401 || status === 403) {
          finish("token-invalid");
        } else {
          finish("unhealthy");
        }
      };
      const common = {
        method: "GET",
        hostname,
        port,
        path,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      } as const;
      const request = isHttps
        ? httpsRequest({ ...common, ...readTlsFiles(target) }, onResponse)
        : httpRequest(common, onResponse);
      request.on("error", () => {
        finish("unreachable");
      });
      request.end();
    } catch {
      finish("unreachable");
    }
  });
}

async function defaultProbeStatus(env: EnvironmentLike | undefined, timeoutMs: number): Promise<HashicorpSuiteStatus> {
  const targets = targetsOf(env);
  const [nomad, consul, vault] = await Promise.all([
    probeService(targets.nomad, timeoutMs),
    probeService(targets.consul, timeoutMs),
    probeService(targets.vault, timeoutMs),
  ]);
  return { nomad, consul, vault };
}

function isReading(value: unknown): value is HashicorpSuiteReading {
  return value === "ok" || value === "unreachable" || value === "token-invalid" || value === "unhealthy";
}

function isStatus(value: unknown): value is HashicorpSuiteStatus {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  return isReading(record["nomad"]) && isReading(record["consul"]) && isReading(record["vault"]);
}

function failureOf(service: HashicorpSuiteService, reading: HashicorpSuiteReading): string | null {
  return reading === "ok" ? null : `${SERVICE_LABEL[service]} ${FAILURE_TEXT[reading]}`;
}

function failed(detail: string): HashicorpSuiteCheckResult {
  return { id: ID, status: "fail", detail, fix: FIX_SUITE };
}

export async function hashicorpSuiteCheck(options: HashicorpSuiteCheckOptions = {}): Promise<HashicorpSuiteCheckResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probe =
    options.probe ??
    ((): Promise<HashicorpSuiteStatus> => defaultProbeStatus(options.env, timeoutMs));
  let reading: unknown;
  try {
    reading = await probe();
  } catch {
    return failed("HashiCorp suite health is unknown (fail closed): the suite probe failed before it could answer");
  }
  if (!isStatus(reading)) {
    return failed("HashiCorp suite health is unknown (fail closed): the suite probe returned no usable reading");
  }
  const failures = SERVICE_ORDER.flatMap((service) => {
    const failure = failureOf(service, reading[service]);
    return failure === null ? [] : [failure];
  });
  if (failures.length === 0) {
    return {
      id: ID,
      status: "pass",
      detail: "Nomad, Consul and Vault are reachable and their tokens verify",
      fix: null,
    };
  }
  return failed(`HashiCorp suite health failed: ${failures.join("; ")}`);
}
