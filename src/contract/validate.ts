// Named-schema validation wrapper (D-12, spec n2). This is the only module that
// imports the JSON Schema validator (ajv). It returns either a typed value or a
// SchemaInvalidError (a RealmError with code SCHEMA_INVALID).
//
// Privacy rule: a failure names the offending key or JSON pointer and the rule it
// broke. It never includes the offending value, because the value may be a
// credential. Messages are built from the keyword and pointer only, never from
// ajv's message text.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// ajv 8 is CommonJS. Its /2020 entry exports the draft 2020-12 class as a named
// export, which NodeNext types correctly and Node's CJS lexer detects. The default
// import is typed as the module namespace under NodeNext, so it is not used.
import { Ajv2020, type ErrorObject, type SchemaObject, type ValidateFunction } from "ajv/dist/2020.js";
import { RealmError } from "../core/errors.js";
import { STATES, type State } from "../core/states.js";

// ---- Typed values -----------------------------------------------------------

export type PolicyMode = "advisory" | "fail-closed";

// One allowed network destination: a host and a port.
export interface EgressRule {
  readonly host: string;
  readonly port: number;
}

// Whether the daemon mints and checks capability tokens: enforce is the default (D34-1); off is the opt-out and changes nothing.
export type CapabilityTokenMode = "off" | "enforce";

// The token wire format (rcap2 program): rcap1 is the HMAC token of CAPT-01..08 and stays the default; rcap2 is the
// Ed25519 UCAN-class token with did:key principals and delegation chains (src/capability/token-v2.ts). The format is
// a daemon-wide choice: a token of the other format is refused at the gate.
export type CapabilityTokenFormat = "rcap1" | "rcap2";

// How an attach proves its host label (rcap2 program): label is the CAPT-06 behaviour (the client names its host and
// the audit line is the detection trail); siws requires the host to sign a Sign-In With Solana challenge with the
// Ed25519 host key pinned for that host before any token is minted.
export type CapabilityAttachAuth = "label" | "siws";

// The capabilityTokens policy key (CAPT-04): whether the daemon mints and checks capability tokens, in which wire
// format and under which attach proof, how long one lives, and which capabilities each host's token carries. A host
// with no entry in profiles gets all nine.
export interface CapabilityTokenPolicy {
  readonly mode: CapabilityTokenMode;
  readonly format: CapabilityTokenFormat;
  readonly auth: CapabilityAttachAuth;
  readonly ttlSeconds: number;
  readonly profiles: Readonly<Record<string, readonly string[]>>;
  // Set only by the confinement overlay merge (src/core/confinement-derive.ts), never read from the policy file: the
  // capabilities the overlay keeps. profileFor intersects every host's profile with it, so it can only narrow.
  readonly ceiling?: readonly string[];
}

// Where the host-side git credential broker resolves a credential from: the host's own `git credential fill` chain
// (whatever helper the operator configured, for example a repo-scoped fine-grained token), or `gh auth token`.
export type GitCredentialSource = "git-helper" | "gh";

// The gitCredentials policy key: the opt-in host-side git credential broker. Off by default. When enabled, a request from
// the session's own sandbox is answered only for a host in hosts and a repository (owner/name) in repos, only while the
// session is active; both lists are lowercase and empty lists allow nothing. ttlSeconds is the lifetime a grant is
// advertised to git (password_expiry_utc); it does not shorten the host credential's own lifetime.
export interface GitCredentialsPolicy {
  readonly enabled: boolean;
  readonly source: GitCredentialSource;
  readonly hosts: readonly string[];
  readonly repos: readonly string[];
  readonly ttlSeconds: number;
}

// The kinds of brokered capability (policy key brokers): a git credential resolved from the host's own git helper chain or
// gh, or a token read from a 0600 host file (a package registry token such as npm's, or a generic HTTPS API token).
export type BrokerCapabilityKind = "git-credential" | "file-token";

// The rate window of one capability: at most requests decisions in windowSeconds. Defaults (20 per 60 seconds) are applied
// where the registry is compiled (src/core/broker-registry.ts), not by the schema.
export interface BrokerRatePolicy {
  readonly requests?: number;
  readonly windowSeconds?: number;
}

// One declared capability of the brokers policy key. hosts and paths are allowlists and empty lists allow nothing. For a
// git-credential capability paths are lowercase owner/name entries and source is git-helper (the default) or gh; for a
// file-token capability paths are request paths (an entry ending in "/" is a prefix), tokenFile is the absolute host path
// of a 0600 or 0400 token file, and username is the user name handed back beside the token (default "token"). ttlSeconds
// (30 to 300, default 300) is the lifetime a grant is advertised for; it does not shorten the host credential's own.
export interface BrokerCapabilityPolicy {
  readonly id: string;
  readonly kind: BrokerCapabilityKind;
  readonly source?: GitCredentialSource;
  readonly tokenFile?: string;
  readonly username?: string;
  readonly hosts: readonly string[];
  readonly paths: readonly string[];
  readonly ttlSeconds?: number;
  readonly rate?: BrokerRatePolicy;
}

// The budgets policy key (Realm 20, E15): per-sandbox resource budgets. Every dimension is optional and an absent one
// has no budget; the key itself is absent unless the policy names it, and a policy without it behaves exactly as before.
// cpu (cores), memoryMb and pids tighten the container limits at create; diskMb bounds the session's workspace plus
// checkpoint footprint; execWallMs bounds one exec call's wall clock; writeBytesPerMin bounds the bytes written
// through the workspace write handler in a rolling minute. softRatio is the fraction of a hard limit at which a soft
// breach is reported (an event only); reaching the hard limit refuses with BUDGET_EXCEEDED.
export interface BudgetsPolicy {
  readonly cpu?: number;
  readonly memoryMb?: number;
  readonly pids?: number;
  readonly diskMb?: number;
  readonly execWallMs?: number;
  readonly writeBytesPerMin?: number;
  readonly softRatio: number;
}

// One phase's egress contract, as the confinement overlay carries it (Realm 20, E10), and its scopes for the other dimensions
// (FF-C-5): a member that is present limits the phase to exactly those workspace paths (absolute directories), host capabilities or
// brokered capability ids; an absent one leaves the session-wide list in force. Each can only narrow what the overlay and policy grant.
export interface ConfinementPhaseContract {
  readonly id: string;
  readonly justification: string;
  readonly egress: readonly EgressRule[];
  readonly paths?: readonly string[];
  readonly tools?: readonly string[];
  readonly brokers?: readonly string[];
}

// What the confinement overlay merge resolved: the phase the session starts in, the per-phase egress contracts, and the
// order of phases (the only switches the daemon admits). Never read from the policy file.
export interface ResolvedConfinement {
  readonly initial: string;
  readonly phases: readonly ConfinementPhaseContract[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}

// The confinement policy key (Realm 20, E4): an optional absolute path of the overlay file derived from a confinement
// graph. The overlay is merged at load and can only narrow the policy. `resolved` is filled by that merge and is not
// part of the schema, so a policy file that names it is refused.
export interface ConfinementPolicy {
  readonly overlayPath?: string;
  // The absolute path of the confinement graph the overlay was derived from. When set, the loader refuses an overlay whose
  // graphDigest is not the digest of that graph (FF-C-5).
  readonly graphPath?: string;
  // The absolute path of the environment-parity inventory (src/core/confinement-parity.ts). When set, the merge also holds every
  // grant left in force to it, and refuses (POLICY_DENIED) one the inventory does not admit.
  readonly parityPath?: string;
  // When true, a confinement phase switch (the egress-phase control method with a phase) must present a binding receipt that
  // verifies at the seam (signed by the daemon's key, this project and session, inside its window, naming the live binding
  // instance), on top of the lease fence and the capability token (FF-C-3). Absent or false: the switch needs only those.
  readonly requireBindingReceipt?: boolean;
  readonly resolved?: ResolvedConfinement;
}

// Whether the session fencing service runs (Realm 20 E5, SPE-51389): enforce is the default, and a session with no lease
// is unaffected by it; off is the opt-out and disables lease checks, the lease control method and the wedge detector.
export type LeaseMode = "off" | "enforce";

// The leases policy key: one live driver per sandbox under a heartbeated lease. ttlMs is how long a lease lives without a
// heartbeat, heartbeatMs the cadence a driver is told to renew at, and wedgeAfterMs how long a heartbeat may be overdue
// before the wedge detector probes the runner. The loader requires heartbeatMs < ttlMs <= wedgeAfterMs.
export interface LeasePolicy {
  readonly mode: LeaseMode;
  readonly ttlMs: number;
  readonly heartbeatMs: number;
  readonly wedgeAfterMs: number;
  // The longest a lease may live from its acquire, however often it is renewed (FF-L-5: no host acquires a lease by itself, so a
  // holder that heartbeats forever would otherwise lock every other driver out). Optional: absent means the contract default
  // (leaseMaxLifeMs, src/core/lease-contract.ts).
  readonly maxLifeMs?: number;
  // Opt-in (FF-L-5): when true, a host that attaches to a session (the stdio hosts and the Omp plugin) takes the session's lease
  // after its up, heartbeats it, presents its fencing token on mutating calls and releases it when it ends. Absent or false, no host
  // acquires a lease, as before. A host that finds the lease held by another driver stays attached read-only: its mutating calls
  // are refused LEASE_HELD (retryable) until the lease frees.
  readonly hostAcquire?: boolean;
}

// The SLO targets of the health policy key (Realm 20 E12). Each target is judged over the rolling window: statusP95Ms is the
// status latency a 95th percentile reply must not exceed, the two ratios are the least fraction of good exec calls and
// good runner liveness probes, and maxRecoveries is the most revive, reconcile and refresh recoveries one session may need.
// startP95Ms is the time a 95th percentile start (an up that takes a session to active) may take, maxWedges the most wedge
// fences (a session whose driver stopped heartbeating and whose runner stopped answering) one session may suffer, and
// brokerSuccessRatio the least fraction of brokered credential requests that reach a granted answer once policy admitted them.
export interface HealthTargets {
  readonly statusP95Ms: number;
  readonly execSuccessRatio: number;
  readonly probeSuccessRatio: number;
  readonly maxRecoveries: number;
  readonly startP95Ms: number;
  readonly maxWedges: number;
  readonly brokerSuccessRatio: number;
}

// The self-healing bounds of the health policy key: whether a sustained burn may run the existing bounded heal loop, how many
// consecutive burning evaluations count as sustained, the most attempts per window and the quiet time after each attempt.
export interface HealthHealPolicy {
  readonly enabled: boolean;
  readonly sustainedEvaluations: number;
  readonly maxAttemptsPerWindow: number;
  readonly cooldownMs: number;
}

// The health policy key (Realm 20 E12): the rolling window the SLIs are judged over, the burn rate at which a missed target
// becomes a burning verdict, the targets, and the heal bounds. Read it through healthPolicyOf (src/health/slo.ts), which applies
// the schema defaults to a hand-built Policy that carries none.
export interface HealthPolicy {
  readonly windowMs: number;
  readonly burnThreshold: number;
  readonly targets: HealthTargets;
  readonly heal: HealthHealPolicy;
}

// The warmPool policy key (Realm 20, E7): how many cap-counted warm sandbox slots the daemon keeps ready, and how long a
// slot's readiness evidence stays valid. size 0 (the default) is off. The slots live inside the daemon's one session cap
// (MAX_CONCURRENT_SESSIONS); this key can lower the pool, never raise the cap.
export interface WarmPoolPolicy {
  readonly size: number;
  readonly maxAgeMs: number;
}

// The breakGlass policy key (Realm 20, E20): the time-boxed, audited widening of the effective confinement. Absent, the
// feature is off. Present, `enabled` still defaults to false, `maxTtlSeconds` is the hard maximum lifetime of any grant,
// and `ceiling` lists the only things that may ever be granted: host:port egress destinations and absolute paths (a
// requested path must lie inside one). The base policy file is never edited by a grant (src/core/break-glass.ts).
export interface BreakGlassPolicy {
  readonly enabled: boolean;
  readonly maxTtlSeconds: number;
  readonly ceiling: readonly string[];
}

// The directoryGrantCeiling policy key (Realm for AI Surfaces): the bound every owner-granted
// additional directory must fit inside. Absent, the design defaults apply (at most four grants
// per session, standing grants off, a TTL of at most one day), read through
// directoryGrantCeilingOf (src/core/directory-grants.ts). The never-grantable set is not here
// and no policy value widens it: it is the protected lattice the confinement rules refuse.
export interface DirectoryGrantCeilingPolicy {
  readonly maxGrantsPerSession: number;
  readonly standingAllowed: boolean;
  readonly maxTtlSeconds: number;
}

// The scope of one directory grant: the one field all three enforcements read (the Landlock
// ruleset of a confined session, the sandbox mount options and policy document, and the
// daemon tool router).
export type DirectoryGrantScope = "read-only" | "read-write";

// How long a grant lives: with its session (ended by `down`, and never past expiresAt, which is
// at most the ceiling's maxTtlSeconds after the grant), until revoked (standing), or until its TTL
// instant. Instants are epoch milliseconds, the store's clock shape. A stored session grant
// without an expiresAt is expired.
export type DirectoryGrantLifetime =
  | { readonly kind: "session"; readonly expiresAt?: number }
  | { readonly kind: "standing" }
  | { readonly kind: "ttl"; readonly expiresAt: number };

// One owner-granted additional directory for one session. The session id is the hash of the
// canonical workspace root, so keying by sessionId is keying by workspace, and a standing
// grant re-attaches to any later session of the same workspace. The directory's identity is
// pinned (dev, ino) at grant time and re-verified at every use. A grant is a subtree grant:
// everything under path, at scope, nothing finer. The stored state is what the last recorded
// transition said; grantStatusAt (src/core/directory-grants.ts) derives the state that holds
// now, so an expired grant never applies.
export interface DirectoryGrant {
  readonly id: string;
  readonly sessionId: string;
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly scope: DirectoryGrantScope;
  readonly lifetime: DirectoryGrantLifetime;
  readonly grantorUid: number;
  readonly reason: string;
  readonly createdAt: number;
  readonly state: "active" | "revoked" | "expired";
  readonly revokedAt?: number;
  readonly revokedByUid?: number;
}

// The crews policy key (Realm 20, E13): whether loop crews may be created and handed off, and the most members one crew may
// have. A crew's member sandboxes count against the daemon's one session cap (MAX_CONCURRENT_SESSIONS), so maxMembers can lower
// a crew, never raise the cap.
export interface CrewsPolicy {
  readonly enabled: boolean;
  readonly maxMembers: number;
}

// The isolation tier of a session (v19.0, FAB-01..03): workspace is today's pinned-root confinement (the default);
// standard admits the configured standard roots (workspaceRoots when standardRoots is empty) and keeps public egress
// deny-all, with only the operator-configured loopback Substrate MCP bridge as a door.
export type IsolationTier = "workspace" | "standard";
// The policy's isolation section: the tier in force and the extra roots the standard tier admits.
export interface IsolationPolicy {
  readonly tier: IsolationTier;
  readonly standardRoots: readonly string[];
}

// The delta-thread mode (v19.0, FAB-04): exclusive is today's one-live-sandbox-per-pinned-root posture (the default);
// shared admits several worktree-bound sessions against one project Realm.
export type ThreadsMode = "exclusive" | "shared";
// The policy's delta-thread section: exclusive or shared thread mode.
export interface ThreadsPolicy {
  readonly mode: ThreadsMode;
}

// The sandbox runtime backend (v19.0, FAB-12): podman is today's OpenShell path (the default); nomad-kata runs one
// Kata guest scheduled by Nomad per project folder.
export type RuntimeBackend = "podman" | "nomad-kata";
// The policy's sandbox runtime section.
export interface RuntimePolicy {
  readonly backend: RuntimeBackend;
}

// Output of validating the policy schema: defaults are already applied.
export interface Policy {
  readonly mode: PolicyMode;
  // Present only when the policy names it. True accepts a muse-ssh session on a kernel whose Landlock cannot
  // restrict unix-socket connect; absent or false, ssh-session refuses it.
  readonly allowUnrestrictedUnixSockets?: boolean;
  readonly workspaceRoots: readonly string[];
  readonly credentialAllow: readonly string[];
  readonly egressAllow: readonly EgressRule[];
  readonly shellEnabled: boolean;
  readonly startupBudgetMs: number;
  // Always present on a validated policy (the schema fills the default, off). Optional in the type only so
  // hand-built Policy literals keep compiling.
  readonly sessionRefresh?: "off" | "on";
  readonly toolQueueMs: number;
  // Always present on a validated policy (the schema fills the default, mode enforce). Optional in the type only so
  // hand-built Policy literals keep compiling. Read it through capabilityPolicyOf (src/capability/admit.ts), which
  // applies the same default (DEFAULT_CAPABILITY_POLICY).
  readonly capabilityTokens?: CapabilityTokenPolicy;
  // Always present on a validated policy (the schema fills the default, enabled false). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means off.
  readonly gitCredentials?: GitCredentialsPolicy;
  // The generic broker's declared capabilities (absent: none declared). gitCredentials stays supported and is normalised
  // into the same registry as the capability "git" (src/core/broker-registry.ts).
  readonly brokers?: readonly BrokerCapabilityPolicy[];
  // Present only when the policy names it (no schema default), and then with softRatio filled in. Absent means no
  // budgets at all: every seam behaves as it did before the key existed.
  readonly budgets?: BudgetsPolicy;
  // Optional: absent when the policy names no overlay and no overlay was merged.
  readonly confinement?: ConfinementPolicy;
  // Always present on a validated policy (the schema fills the default, mode enforce). Optional in the type only so
  // hand-built Policy literals keep compiling; read it through leasePolicyOf (src/core/lease-contract.ts).
  readonly leases?: LeasePolicy;
  // Always present on a validated policy (the schema fills the default, self-healing off). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means the defaults.
  readonly health?: HealthPolicy;
  // Always present on a validated policy (the schema fills the default, size 0 = off). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means off.
  readonly warmPool?: WarmPoolPolicy;
  // Optional: absent means break-glass is off and every request is refused.
  readonly breakGlass?: BreakGlassPolicy;
  // Optional: absent means the design defaults bound directory grants (read through
  // directoryGrantCeilingOf in src/core/directory-grants.ts).
  readonly directoryGrantCeiling?: DirectoryGrantCeilingPolicy;
  // Present only when the policy names it (no schema default), and then with its members filled in. Absent means crews are off.
  readonly crews?: CrewsPolicy;
  // Always present on a validated policy (the schema fills the default, tier workspace). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means the workspace tier.
  readonly isolation?: IsolationPolicy;
  // Always present on a validated policy (the schema fills the default, mode exclusive). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means exclusive.
  readonly threads?: ThreadsPolicy;
  // Always present on a validated policy (the schema fills the default, backend podman). Optional in the type only so
  // hand-built Policy literals keep compiling; an absent value means podman.
  readonly runtime?: RuntimePolicy;
}

// The arguments of an exec call: an argv, or a shell script.
export type ExecParams =
  | { readonly argv: readonly string[] }
  | { readonly shell: true; readonly script: string };

// The languages the in-image run-code launcher accepts.
export type RunCodeLanguage = "typescript" | "python" | "rust" | "elixir" | "php" | "csharp";

// The arguments of a run_code call: a language, exactly one of an inline snippet or a workspace-relative file, and
// optional program arguments.
export interface RunCodeParams {
  readonly language: RunCodeLanguage;
  readonly code?: string;
  readonly path?: string;
  readonly args?: readonly string[];
}

// The arguments of a read call: a path and the most bytes to return.
export interface ReadParams {
  readonly path: string;
  readonly maxBytes: number;
}

// The arguments of a write call: a path, its content, and optionally the SHA-256 it must still have.
export interface WriteParams {
  readonly path: string;
  readonly content: string;
  readonly ifMatchSha256?: string;
}

// The arguments of a list call: a path and how many levels to descend.
export interface ListParams {
  readonly path: string;
  readonly depth: number;
}

// The arguments of an edit call: a capped read, a single-occurrence anchored replace, then the write path.
export interface EditParams {
  readonly path: string;
  readonly find: string;
  readonly replace: string;
  readonly ifMatchSha256?: string;
}

// The arguments of a checkpoint create or restore call: the checkpoint id to reserve or to restore.
export interface CheckpointIdParams {
  readonly id: string;
}

// The arguments of a rollback call: exactly one of seq or correlationId (enforced by the dispatcher), and dryRun for plan-only.
export interface RollbackParams {
  readonly seq?: number;
  readonly correlationId?: string;
  readonly dryRun?: boolean;
}

// The arguments of a heal call (Phase 94): dryRun plans the typed repairs and mutates nothing.
export interface HealParams {
  readonly dryRun?: boolean;
}

// The arguments of a skills_list call: an optional literal filter over name and description.
export interface SkillsListParams {
  readonly query?: string;
}

// The arguments of a skills_read or lessons_read call: one basename-safe name.
export interface KnowledgeNameParams {
  readonly name: string;
}

// The arguments of a kb_search call: one literal query.
export interface KnowledgeSearchParams {
  readonly query: string;
}

// The arguments of a lessons_search call: one literal query, plus the source it
// searches (Phase 97). Absent is "local", the host-local lessons; "substrate" runs
// the same search against the daemon-side substrate bridge (src/knowledge/substrate.ts).
export interface LessonsSearchParams {
  readonly query: string;
  readonly source?: "local" | "substrate";
}

// The operations of the git tool (P-SPE-26, ruling B): the minimum set that unblocks real
// work in a bound workspace. Local reads, local writes, and network ops against origin only.
export type GitOp =
  | "status"
  | "diff"
  | "log"
  | "branch_list"
  | "branch_create"
  | "checkout"
  | "add"
  | "commit"
  | "fetch"
  | "pull"
  | "push";

// The arguments of a git call: one op and exactly that op's fields (the handler enforces the
// per-op field set, the rollback exactly-one precedent). name/from are branch or ref names,
// paths are workspace-relative, message is the whole commit message as one string.
export interface GitParams {
  readonly op: GitOp;
  readonly name?: string;
  readonly from?: string;
  readonly message?: string;
  readonly paths?: readonly string[];
  readonly path?: string;
  readonly staged?: boolean;
  readonly limit?: number;
}

// The arguments of a call that takes none.
export type NoParams = Readonly<Record<string, never>>;

// The arguments of each tool, keyed by tool name.
export interface ToolParams {
  readonly exec: ExecParams;
  readonly run_code: RunCodeParams;
  readonly read: ReadParams;
  readonly write: WriteParams;
  readonly edit: EditParams;
  readonly list: ListParams;
  readonly status: NoParams;
  readonly retry: NoParams;
  readonly checkpoint_create: CheckpointIdParams;
  readonly checkpoint_restore: CheckpointIdParams;
  readonly checkpoint_list: NoParams;
  readonly rollback: RollbackParams;
  readonly heal: HealParams;
  readonly skills_list: SkillsListParams;
  readonly skills_read: KnowledgeNameParams;
  readonly lessons_search: LessonsSearchParams;
  readonly lessons_read: KnowledgeNameParams;
  readonly kb_search: KnowledgeSearchParams;
  readonly git: GitParams;
}

// The name of a tool, one of the keys of ToolParams.
export type ToolName = keyof ToolParams;

// A tool call: an object with exactly one key, the tool name (D-13 map shape).
export type ToolCall = {
  [K in ToolName]: { readonly [P in K]: ToolParams[P] };
}[ToolName];

// The tenancy kind (R3): which caller family a session serves.
export type TenancyKind = "swarm-lane" | "gsd-phase" | "autonogrammer-machine" | "human" | "other";

// The work identity a tenancy names (R3): exactly one of a claim, a plan phase, or a machine.
export type TenancyWork =
  | { readonly claimId: string; readonly correlation?: string }
  | { readonly planPhase: string; readonly planStep?: string }
  | { readonly machineId: string };

// The host-supplied tenancy of a session (R3): kind plus work identity.
export interface Tenancy {
  readonly kind: TenancyKind;
  readonly work: TenancyWork;
}

// A persisted session record. Its workspaceRoot is the directory the session is bound to.
// graphId, when present, is the host-supplied graph binding (R1); absent means unbound.
// tenancy, when present, is the host-supplied tenancy (R3); absent means unbound.
// generation, when present, is the count of successful session refreshes; absent means 0 (never refreshed).
export interface SessionRecord {
  readonly realmId: string;
  readonly sessionId: string;
  readonly graphId?: string;
  readonly tenancy?: Tenancy;
  readonly workspaceRoot: string;
  readonly state: State;
  readonly controlSocketPath: string;
  readonly containerId?: string | null;
  readonly generation?: number;
  // The isolation tier of the session (v19.0, FAB-01..03): workspace (default) or standard. Absent on older records.
  readonly isolationTier?: IsolationTier;
}

// The typed value each named schema validates to.
export interface SchemaValues {
  readonly policy: Policy;
  readonly tools: ToolCall;
  readonly sessionRecord: SessionRecord;
}

// The name of a schema, one of the keys of SchemaValues.
export type SchemaName = keyof SchemaValues;

// ---- Results and errors -----------------------------------------------------

// Returned by validate() inside a failed ValidationResult, never thrown.
export class SchemaInvalidError extends RealmError {
  // The offending key or JSON pointer and the rule it broke. Never the value.
  readonly detail: string;

  constructor(detail: string) {
    super("SCHEMA_INVALID");
    this.detail = detail;
    this.message = `${this.reason} ${detail}`;
  }
}

// A successful validation, carrying the typed value.
export interface ValidationOk<T> {
  readonly ok: true;
  readonly value: T;
}

// A failed validation, carrying the SchemaInvalidError that names the offending key.
export interface ValidationFailure {
  readonly ok: false;
  readonly error: SchemaInvalidError;
}

// The outcome of validating one value: ok with its value, or a failure.
export type ValidationResult<T> = ValidationOk<T> | ValidationFailure;

// ---- Schema loading ---------------------------------------------------------

const SCHEMA_FILES: Readonly<Record<SchemaName, readonly string[]>> = {
  policy: ["src", "core", "policy.schema.json"],
  tools: ["src", "contract", "tools.schema.json"],
  sessionRecord: ["src", "contract", "session-record.schema.json"],
};

// The JSON schemas live in src/, and tsc does not copy them into dist/. Walking
// up to the package root works from both the source and the compiled layout.
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error("package.json not found above the validation module");
    }
    dir = parent;
  }
}

// strictRequired is off because the exec if/then/else names keys declared in its
// parent object. Every other strict check stays on.
const ajv = new Ajv2020({
  strict: true,
  strictRequired: false,
  allErrors: false,
  useDefaults: true,
});
const compiled = new Map<SchemaName, ValidateFunction>();

// The session-record state enum comes from the STATES constant, not from the JSON
// file, so the file cannot carry a second copy that drifts from it.
function withStateEnum(schema: SchemaObject): SchemaObject {
  const properties = schema.properties as SchemaObject;
  const state = properties.state as SchemaObject;
  return { ...schema, properties: { ...properties, state: { ...state, enum: [...STATES] } } };
}

// The schema object handed to ajv for a named schema.
function schemaObject(name: SchemaName): SchemaObject {
  const path = join(packageRoot(), ...SCHEMA_FILES[name]);
  const raw = JSON.parse(readFileSync(path, "utf8")) as SchemaObject;
  return name === "sessionRecord" ? withStateEnum(raw) : raw;
}

// The state enum the session-record validator enforces, exactly as ajv receives it.
// Exported so a test can compare it with STATES in both directions.
export function sessionRecordStateEnum(): readonly string[] {
  const properties = schemaObject("sessionRecord").properties as SchemaObject;
  return (properties.state as SchemaObject).enum as readonly string[];
}

function compiledSchema(name: SchemaName): ValidateFunction {
  const cached = compiled.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const validator = ajv.compile(schemaObject(name));
  compiled.set(name, validator);
  return validator;
}

// ---- Failure description (keyword and pointer only) --------------------------

function escapePointerSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

// The key named by an additionalProperties or required failure, if any.
function keyNameOf(error: ErrorObject): string | undefined {
  if (error.keyword === "additionalProperties") {
    const raw: unknown = error.params["additionalProperty"];
    return typeof raw === "string" ? raw : undefined;
  }
  if (error.keyword === "required") {
    const raw: unknown = error.params["missingProperty"];
    return typeof raw === "string" ? raw : undefined;
  }
  return undefined;
}

function pointerOf(error: ErrorObject): string {
  const name = keyNameOf(error);
  const pointer =
    name === undefined
      ? error.instancePath
      : `${error.instancePath}/${escapePointerSegment(name)}`;
  return pointer === "" ? "(root)" : pointer;
}

// Fixed phrases per keyword. Any keyword not listed gets a generic phrase, so no
// schema or input text is echoed.
function ruleOf(error: ErrorObject): string {
  switch (error.keyword) {
    case "additionalProperties":
      return "unknown key";
    case "required":
      return "required key is missing";
    case "type":
      return "wrong type";
    case "enum":
      return "not one of the allowed values";
    case "const":
      return "not the required constant";
    case "pattern":
      return "does not match the required pattern";
    case "not":
      return "matches a forbidden form";
    case "minLength":
      return "too short";
    case "minItems":
      return "too few items";
    case "minimum":
      return "below the minimum";
    case "maximum":
      return "above the maximum";
    case "minProperties":
      return "too few keys";
    case "maxProperties":
      return "too many keys";
    default:
      return `violates the ${error.keyword} rule`;
  }
}

function describeFailure(errors: readonly ErrorObject[] | null | undefined): string {
  const first = errors?.[0];
  if (first === undefined) {
    return "(root): input does not match the schema";
  }
  return `${pointerOf(first)}: ${ruleOf(first)}`;
}

// ---- Public API -------------------------------------------------------------

// Validates input against a named frozen schema. Defaults are filled in on a
// copy, so the caller's object is never mutated. Input that JSON cannot carry
// (a function, a symbol) is a SCHEMA_INVALID failure, not a thrown error.
export function validate<N extends SchemaName>(
  schema: N,
  input: unknown,
): ValidationResult<SchemaValues[N]> {
  let working: unknown;
  try {
    working = structuredClone(input);
  } catch {
    // structuredClone throws DataCloneError for values JSON cannot carry. The
    // thrown error is not used: V8 builds its message from the value itself,
    // which may be a credential.
    return {
      ok: false,
      error: new SchemaInvalidError("input holds a value that is not JSON-compatible"),
    };
  }
  const validator = compiledSchema(schema);
  if (validator(working)) {
    return { ok: true, value: working as SchemaValues[N] };
  }
  return {
    ok: false,
    error: new SchemaInvalidError(describeFailure(validator.errors)),
  };
}
