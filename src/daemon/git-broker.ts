// The host-side git credential broker, as the legacy front of the generic broker (broker-core.ts). It answers one request
// from a session's own sandbox: the git credential helper baked into the image (sandbox/git-credential-realm.cjs) asks for
// a credential for a host and a repository path, and the daemon decides here, on the host, whether to resolve one.
//
// The policy key gitCredentials stays supported exactly as Phase 106 shipped it. It is normalised into the registry's one
// git capability (capabilityOfGitCredentials, src/core/broker-registry.ts, id "git") and decided by the same core: the rate
// window, the shape of the request, the admission audit line, the enabled flag, the session being active, the host and
// repository allowlists, then the host resolver. Each refusal is a catalogue code with no text, and a credential never
// reaches a log, an audit line, an error or a file.
//
// The egress contract of the session's current confinement phase (Realm 20, E10) is checked after the allowlists when one
// applies (host:443); a host outside it is refused EGRESS_DENIED before any resolution.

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
  // The monotonic clock (ms) the rate windows are measured on. Absent, performance.now(); a test passes its own.
  readonly monotonicMs?: () => number;
  // The egress admission of the session's current confinement phase (Realm 20, E10): called with the https destination
  // (host, 443) after the host and repository allowlists. It throws EGRESS_DENIED when the phase's contract does not
  // name that connection class. Absent, no phase contract applies.
  readonly admitEgress?: (host: string, port: number) => void;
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
    ...(options.monotonicMs === undefined ? {} : { monotonicMs: options.monotonicMs }),
    ...(options.admitEgress === undefined ? {} : { admitEgress: options.admitEgress }),
    ...(options.fenceGate === undefined ? {} : { fenceGate: options.fenceGate }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  });
  return { request: (raw) => broker.request(raw) };
}
