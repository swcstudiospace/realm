// The host-side git credential broker. It answers one request from a session's own sandbox: the git credential helper
// baked into the image (sandbox/git-credential-realm.cjs) asks for a credential for a host and a repository path, and the
// daemon decides here, on the host, whether to resolve one.
//
// The broker is off unless the policy's gitCredentials.enabled is true, and it is not a tool: no MCP, ACP or Omp surface
// lists it and no capability token reaches it. Its only caller is the per-session relay (git-broker-relay.ts) that
// carries the helper's requests over the pipes of an `openshell sandbox exec` child.
//
// Every request is decided in this order, and each refusal is a catalogue code with no text:
//   1. rate limit (a sliding window, so a looping process cannot turn the host helper into a token oracle);
//   2. the shape of the request: https host and an owner/name path, nothing else;
//   3. one admission audit line (host and repository only), so a failed audit write refuses before any resolution;
//   4. gitCredentials.enabled, the session being active, the host allowlist, the repository allowlist;
//   5. the host resolver, which returns a credential this module hands back and keeps nowhere.
// The result audit line carries the outcome only. A credential never reaches a log, an audit line, an error or a file:
// the broker holds it in a local variable between the resolver and the caller.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import type { GitCredentialsPolicy } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { State } from "../core/states.js";
import { newCorrelationId } from "../observe/ids.js";

// The host label of the audit chain's tool name for a broker request.
const AUDIT_TOOL = "git.credential";

// Requests allowed per window. A push or fetch asks about twice, so this is generous for honest use.
const RATE_LIMIT_REQUESTS = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
// The path git sends with credential.useHttpPath: owner/name with an optional .git suffix and slashes at the ends.
const REPO_PATH_PATTERN = /^\/?([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;

// What the host resolver returns, and what a grant carries.
export interface GitCredential {
  readonly username: string;
  readonly password: string;
}

// A grant: the credential and the wall-clock instant (ms since the epoch) after which git must discard it.
export interface GitCredentialGrant extends GitCredential {
  readonly expiresAtMs: number;
}

// Resolves a credential on the host for one allowlisted host and repository. It rejects when none is available.
export type GitCredentialResolver = (host: string, repo: string) => Promise<GitCredential>;

export interface GitBrokerOptions {
  readonly sessionId: string;
  readonly stateDir: string;
  readonly policy: GitCredentialsPolicy;
  readonly readState: () => State;
  readonly resolve: GitCredentialResolver;
  readonly nowMs: () => number;
  // The audit writer. Production uses appendAudit; a test passes a recording or failing function.
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
}

export interface GitBroker {
  // Resolves a grant for one raw request, exactly { host, path } as git reports them (credential.useHttpPath), or rejects
  // with a RealmError whose code is the refusal.
  request(raw: unknown): Promise<GitCredentialGrant>;
}

// The request as an object with exactly host and path as strings, or undefined.
function requestOf(raw: unknown): { host: string; path: string } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes("host") || !keys.includes("path")) {
    return undefined;
  }
  const host: unknown = Reflect.getOwnPropertyDescriptor(raw, "host")?.value;
  const path: unknown = Reflect.getOwnPropertyDescriptor(raw, "path")?.value;
  if (typeof host !== "string" || typeof path !== "string") {
    return undefined;
  }
  return { host, path };
}

// The lowercase owner/name of a path, or undefined when the path is not a repository path.
function repoOf(path: string): string | undefined {
  const match = REPO_PATH_PATTERN.exec(path);
  if (match === null) {
    return undefined;
  }
  return `${match[1] ?? ""}/${match[2] ?? ""}`.toLowerCase();
}

function refusalCode(error: unknown): ErrorCode {
  if (error instanceof RealmError) {
    return error.code;
  }
  return "POLICY_DENIED";
}

export function createGitBroker(options: GitBrokerOptions): GitBroker {
  const { sessionId, stateDir, policy, readState, resolve, nowMs } = options;
  const audit = options.audit ?? appendAudit;
  const recent: number[] = [];

  const withinRate = (): boolean => {
    const at = nowMs();
    while (recent.length > 0 && at - (recent[0] ?? at) >= RATE_LIMIT_WINDOW_MS) {
      recent.shift();
    }
    if (recent.length >= RATE_LIMIT_REQUESTS) {
      return false;
    }
    recent.push(at);
    return true;
  };

  const write = (input: AuditEntryInput): void => {
    try {
      audit(stateDir, input);
    } catch (error: unknown) {
      throw error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    }
  };

  // The policy checks, after the admission line. Pure over the policy, the state and the request.
  const check = (host: string, repo: string): void => {
    if (!policy.enabled) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (readState() !== "active") {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    if (!policy.hosts.includes(host) || !policy.repos.includes(repo)) {
      throw makeRealmError("POLICY_DENIED");
    }
  };

  return {
    async request(raw: unknown): Promise<GitCredentialGrant> {
      if (!withinRate()) {
        throw makeRealmError("POLICY_DENIED");
      }
      const parsed = requestOf(raw);
      const host = parsed?.host.toLowerCase();
      const repo = parsed === undefined ? undefined : repoOf(parsed.path);
      if (host === undefined || repo === undefined || !HOST_PATTERN.test(host)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const correlationId = newCorrelationId();
      const base = { sessionId, tool: AUDIT_TOOL, path: `${host}/${repo}`, correlationId } as const;
      write({ ...base, phase: "admission", outcome: "ok" });
      let grant: GitCredentialGrant;
      try {
        check(host, repo);
        const credential = await resolve(host, repo);
        grant = { ...credential, expiresAtMs: nowMs() + policy.ttlSeconds * 1000 };
      } catch (error: unknown) {
        const code = refusalCode(error);
        write({ ...base, phase: "result", outcome: code });
        throw error instanceof RealmError ? error : makeRealmError(code);
      }
      write({ ...base, phase: "result", outcome: "ok" });
      return grant;
    },
  };
}
