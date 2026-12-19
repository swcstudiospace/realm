// The host-side git credential broker, as the legacy front of the generic broker (broker-core.ts). It answers one request
// from a session's own sandbox: the git credential helper baked into the image (sandbox/git-credential-realm.cjs) asks for
// a credential for a host and a repository path, and the daemon decides here, on the host, whether to resolve one.
//
// The policy key gitCredentials stays supported exactly as Phase 106 shipped it. It is normalised into the registry's one
// git capability (capabilityOfGitCredentials, src/core/broker-registry.ts, id "git") and decided by the same core: the rate
// window, the shape of the request, the admission audit line, the enabled flag, the session being active, the host and
// repository allowlists, then the host resolver. Each refusal is a catalogue code with no text, and a credential never
// reaches a log, an audit line, an error or a file.

import type { AuditEntryInput } from "../audit/log.js";
import type { GitCredentialsPolicy } from "../contract/validate.js";
import { capabilityOfGitCredentials } from "../core/broker-registry.js";
import type { State } from "../core/states.js";
import { createBroker, type BrokerCredential, type BrokerGrant } from "./broker-core.js";

// What the host resolver returns, and what a grant carries.
export type GitCredential = BrokerCredential;

// A grant: the credential and the wall-clock instant (ms since the epoch) after which git must discard it.
export type GitCredentialGrant = BrokerGrant;

// Resolves a credential on the host for one allowlisted host and repository. It rejects when none is available.
export type GitCredentialResolver = (host: string, repo: string) => Promise<GitCredential>;

export interface GitBrokerOptions {
  readonly sessionId: string;
  readonly stateDir: string;
  readonly policy: GitCredentialsPolicy;
  readonly readState: () => State;
  readonly resolve: GitCredentialResolver;
  readonly nowMs: () => number;
  // Refuses (throws) while the session is fenced (E5): a wedge-fenced session answers no credential. Absent, nothing is checked.
  readonly fenceGate?: () => void;
  // The audit writer. Production uses appendAudit; a test passes a recording or failing function.
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
}

interface GitBroker {
  // Resolves a grant for one raw request, exactly { host, path } as git reports them (credential.useHttpPath), or rejects
  // with a RealmError whose code is the refusal.
  request(raw: unknown): Promise<GitCredentialGrant>;
}

export function createGitBroker(options: GitBrokerOptions): GitBroker {
  const capability = capabilityOfGitCredentials(options.policy);
  const broker = createBroker({
    sessionId: options.sessionId,
    stateDir: options.stateDir,
    capabilities: capability === undefined ? [] : [capability],
    readState: options.readState,
    resolve: (_capability, host, repo) => options.resolve(host, repo),
    nowMs: options.nowMs,
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  });
  return { request: (raw) => broker.request(raw) };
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
    options.fenceGate?.();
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
