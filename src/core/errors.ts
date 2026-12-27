// Typed error catalogue (D-10, spec n6). Exactly these 48 codes; no others.
// The 20 spec n6 codes plus PODMAN_UNSUPPORTED_VERSION (plan 01-06, explicit override), AUDIT_WRITE_FAILED,
// and three codes from the 2026-10-22 closure: AGENTOS_NOT_CONFIGURED, AGENTOS_STOP_FAILED, OPENSHELL_LABEL_AMBIGUOUS.
// MCP_INPUT_FAILED and CLEANUP_FAILED are catalogued after the closure codes, then DAEMON_START_TIMEOUT and SANDBOX_NAME_IN_USE,
// then AUDIT_OUTCOME_UNKNOWN (phase 14, D-1403), then OPENSHELL_GATEWAY_LOST (phase 17, D5),
// then ROLLBACK_REFUSED and ROLLBACK_STORE_FAILED (rollback replay, n2-4 SPE-45731),
// then DAEMON_CONFINED (2026-12-10 live incident: a daemon launched under an inherited seccomp
// USER_NOTIF filter loses every file-mutation syscall to ENOSYS when the external supervisor exits),
// then REALM_SANDBOX_OFF (an Omp session the operator switched to sandbox-off with /realm-off or REALM_OMP_SANDBOX=off),
// then BUDGET_EXCEEDED (Realm 20, E15: a per-sandbox resource budget declared by the policy key `budgets` reached its hard limit).
// then LEASE_HELD, LEASE_STALE_TOKEN, SESSION_FENCED and LEASE_STORE_FAILED (Realm 20 E5, SPE-51389: one live driver per sandbox under a fenced lease).
// then the four Great-Reset codes (Realm 20 E18): RESET_INVENTORY_DIRTY, RESET_REFUSED, RESET_ROLLED_BACK and RESET_ROLLBACK_FAILED.
// then the three loop-crew codes (Realm 20 E13): CREW_REFUSED, CREW_HANDOFF_ROLLED_BACK and CREW_ROLLBACK_FAILED.
// then INTERNAL_ERROR: a failure inside Realm that no other code describes, so it is not reported as a caller's malformed request.
// then PODMAN_REQUEST_FAILED (a reachable Podman engine answered a request with a server error).
// then CAPABILITY_SESSION_STALE, the cause code of a POLICY_DENIED whose token verified but is no longer a current session token.
// Only this file defines retryable values or reasons. Every code surfaces to
// MCP and ACP hosts, so renaming one is a costly change.

export const ERROR_CODES = Object.freeze([
  "REALM_UNBOUND",
  "REALM_NOT_ACTIVE",
  "REALM_STOPPING",
  "REALM_INVALID_TRANSITION",
  "STARTUP_BUDGET_EXCEEDED",
  "DAEMON_START_TIMEOUT",
  "TOOL_TIMEOUT",
  "PODMAN_MISSING",
  "PODMAN_MACHINE_DOWN",
  "PODMAN_UNSUPPORTED_VERSION",
  "OPENSHELL_START_FAILED",
  "OPENSHELL_LABEL_AMBIGUOUS",
  "AGENTOS_CRASH_LOOP",
  "AGENTOS_NOT_CONFIGURED",
  "AGENTOS_STOP_FAILED",
  "POLICY_DENIED",
  "PATH_ESCAPE",
  "CREDENTIAL_PATH_DENIED",
  "LOCK_CONFLICT",
  "SANDBOX_NAME_IN_USE",
  "WRITE_NOT_ATOMIC",
  "EGRESS_DENIED",
  "SHELL_NOT_ALLOWED",
  "SCHEMA_INVALID",
  "AUDIT_WRITE_FAILED",
  "MCP_INPUT_FAILED",
  "CLEANUP_FAILED",
  "AUDIT_OUTCOME_UNKNOWN",
  "OPENSHELL_GATEWAY_LOST",
  "ROLLBACK_REFUSED",
  "ROLLBACK_STORE_FAILED",
  "DAEMON_CONFINED",
  "REALM_SANDBOX_OFF",
  "BUDGET_EXCEEDED",
  "LEASE_HELD",
  "LEASE_STALE_TOKEN",
  "SESSION_FENCED",
  "LEASE_STORE_FAILED",
  "RESET_INVENTORY_DIRTY",
  "RESET_REFUSED",
  "RESET_ROLLED_BACK",
  "RESET_ROLLBACK_FAILED",
  "CREW_REFUSED",
  "CREW_HANDOFF_ROLLED_BACK",
  "CREW_ROLLBACK_FAILED",
  "INTERNAL_ERROR",
  "PODMAN_REQUEST_FAILED",
  "CAPABILITY_SESSION_STALE",
] as const);

// One of the catalogue codes listed in ERROR_CODES.
export type ErrorCode = (typeof ERROR_CODES)[number];

// The reason text shown for a catalogue code, and whether the caller may retry the failed operation.
export interface CatalogueEntry {
  readonly reason: string;
  readonly retryable: boolean;
}

// Object.freeze is shallow. Freezing the record alone would leave each entry
// editable in place, so every entry is frozen as well.
function freezeCatalogue(
  table: Record<ErrorCode, CatalogueEntry>,
): Readonly<Record<ErrorCode, CatalogueEntry>> {
  for (const entry of Object.values(table)) {
    Object.freeze(entry);
  }
  return Object.freeze(table);
}

// The single code-to-retryable lookup. Typed as a full Record over ErrorCode,
// so a missing or extra key fails compilation.
export const ERROR_CATALOGUE: Readonly<Record<ErrorCode, CatalogueEntry>> =
  freezeCatalogue({
    REALM_UNBOUND: {
      reason: "No workspace is bound to this realm session; bind a workspace root first.",
      retryable: false,
    },
    REALM_NOT_ACTIVE: {
      reason: "The realm is not active; the request can run once the session reaches active.",
      retryable: true,
    },
    REALM_STOPPING: {
      reason: "The realm is stopping and refuses new requests.",
      retryable: false,
    },
    REALM_INVALID_TRANSITION: {
      reason: "The requested state transition is not allowed by the state table.",
      retryable: false,
    },
    STARTUP_BUDGET_EXCEEDED: {
      reason: "Realm startup did not finish within the configured startup budget.",
      retryable: true,
    },
    DAEMON_START_TIMEOUT: {
      reason: "The daemon did not answer on its control socket within the daemon start timeout after it was spawned.",
      retryable: true,
    },
    TOOL_TIMEOUT: {
      reason: "A tool call did not finish within its queue timeout.",
      retryable: true,
    },
    PODMAN_MISSING: {
      reason: "The podman binary was not found on this host.",
      retryable: false,
    },
    PODMAN_MACHINE_DOWN: {
      reason: "The podman machine is not running, so containers cannot start.",
      retryable: true,
    },
    PODMAN_UNSUPPORTED_VERSION: {
      reason: "Podman version is below the 5.x that OpenShell requires.",
      retryable: false,
    },
    OPENSHELL_START_FAILED: {
      reason: "OpenShell failed to start inside the session container.",
      retryable: true,
    },
    OPENSHELL_LABEL_AMBIGUOUS: {
      reason:
        "More than one container matches this session label, so the sandbox cannot be identified. No container was chosen.",
      retryable: false,
    },
    AGENTOS_CRASH_LOOP: {
      reason: "AgentOS is restarting repeatedly and has been held.",
      retryable: true,
    },
    AGENTOS_NOT_CONFIGURED: {
      reason:
        "AgentOS is not configured, so no sandbox session can start. Bind an AgentOS driver before starting a realm.",
      retryable: false,
    },
    AGENTOS_STOP_FAILED: {
      reason:
        "AgentOS did not stop cleanly: its sandbox delete may still be pending, so no success was reported. Its sandbox container is stopped regardless, and the stop can be retried.",
      retryable: true,
    },
    POLICY_DENIED: {
      reason: "The active policy denies this operation, or the caller holds no valid capability token (capability tokens are enforced by default; run realm doctor).",
      retryable: false,
    },
    PATH_ESCAPE: {
      reason: "The path resolves outside the workspace root.",
      retryable: false,
    },
    CREDENTIAL_PATH_DENIED: {
      reason: "The path is credential-shaped and is not on the credential allowlist.",
      retryable: false,
    },
    LOCK_CONFLICT: {
      reason: "Another writer holds the advisory lock on this file.",
      retryable: true,
    },
    SANDBOX_NAME_IN_USE: {
      reason: "A container with this sandbox name already exists.",
      retryable: false,
    },
    WRITE_NOT_ATOMIC: {
      reason: "The write could not complete atomically and was not applied.",
      retryable: true,
    },
    EGRESS_DENIED: {
      reason: "The outbound destination is not in the egress allowlist.",
      retryable: false,
    },
    SHELL_NOT_ALLOWED: {
      reason: "Shell execution is disabled by policy; set shellEnabled to true in the policy, or pass the argv form [\"sh\", \"-c\", script].",
      retryable: false,
    },
    SCHEMA_INVALID: {
      reason: "The input does not match its published schema.",
      retryable: false,
    },
    AUDIT_WRITE_FAILED: {
      reason: "audit log could not be written; the tool call did not run",
      retryable: true,
    },
    MCP_INPUT_FAILED: {
      reason: "the MCP input stream failed",
      retryable: false,
    },
    CLEANUP_FAILED: {
      reason: "A temporary file or descriptor could not be released after a failed operation; the original failure is the error thrown.",
      retryable: false,
    },
    AUDIT_OUTCOME_UNKNOWN: {
      reason: "The process ended before this call's result was recorded; whether the call took effect is unknown.",
      retryable: false,
    },
    OPENSHELL_GATEWAY_LOST: {
      reason:
        "The OpenShell gateway, or the compute driver behind it, did not answer, so the sandbox cannot be reached; restore the gateway, then retry.",
      retryable: true,
    },
    ROLLBACK_REFUSED: {
      reason: "The rollback plan was refused: the chain is broken, a step in range is unrestorable, or the confirmation does not match the plan.",
      retryable: false,
    },
    ROLLBACK_STORE_FAILED: {
      reason: "The rollback pre-image store could not be read or written; the file call itself was not affected.",
      retryable: false,
    },
    DAEMON_CONFINED: {
      reason:
        "The daemon process runs under seccomp confinement, so its file writes cannot be guaranteed; launch the daemon from an unconfined context (a plain shell or a service unit without a syscall filter), not from inside a supervised agent exec.",
      retryable: false,
    },
    REALM_SANDBOX_OFF: {
      reason: "The sandbox is switched off for this session, so no Realm tool ran and nothing was written; run /realm-on to use the realm, or work with the host's native tools.",
      retryable: false,
    },
    BUDGET_EXCEEDED: {
      reason:
        "A per-sandbox resource budget (policy key budgets) reached its hard limit, so the call was refused and nothing ran or was written; wait for the budget window to pass or reduce the work, then retry. The breach is in the audit log and the events spool.",
      retryable: false,
    },
    LEASE_HELD: {
      reason: "Another driver holds the lease of this session, so nothing ran; the lease frees when its holder releases it or stops heartbeating, then the request can be retried.",
      retryable: true,
    },
    LEASE_STALE_TOKEN: {
      reason: "The fencing token presented is not the current one for this session, so the call was rejected and nothing was written; acquire the lease again to obtain a current token.",
      retryable: false,
    },
    SESSION_FENCED: {
      reason: "The session was fenced because its driver stopped heartbeating and its runner stopped answering, so the call was rejected and nothing was written; the session is reaped, and a new session needs a new up.",
      retryable: false,
    },
    LEASE_STORE_FAILED: {
      reason: "The lease store could not be read or written, so the call was refused to keep the session fenced; run realm doctor to inspect the lease store.",
      retryable: false,
    },
    RESET_INVENTORY_DIRTY: {
      reason:
        "The preservation inventory is not clean (the checkpoint lineage or the audit chain does not verify, or a fact that must survive cannot be read), so nothing was reset; repair the finding, then plan again.",
      retryable: false,
    },
    RESET_REFUSED: {
      reason:
        "The reset was refused before anything was destroyed: the target is not exactly one session, the confirmation does not match the current inventory, or another reset of the session is unfinished.",
      retryable: false,
    },
    RESET_ROLLED_BACK: {
      reason:
        "A step of the reset failed after the sandbox was stopped; the sandbox and workspace were rolled back to the state before the reset, and the journal records the failed step.",
      retryable: false,
    },
    RESET_ROLLBACK_FAILED: {
      reason:
        "A step of the reset failed and the rollback to the pre-reset snapshot also failed; the journal and the pre-reset snapshot are kept, so the operator can run realm reset rollback again.",
      retryable: false,
    },
    CREW_REFUSED: {
      reason:
        "The crew request was refused before anything changed: the crews policy is off, the member set is not allowed (too many members, a member in another active crew, or two members that would share a host path), the crew is unknown or dissolved, or the holder has no next member.",
      retryable: false,
    },
    CREW_HANDOFF_ROLLED_BACK: {
      reason:
        "A step of the handoff failed; everything it had done was undone, the previous holder still holds its lease and the next member's workspace is as it was, so the handoff can be requested again.",
      retryable: false,
    },
    CREW_ROLLBACK_FAILED: {
      reason:
        "A step of the handoff failed and undoing one of its steps also failed; the crew record and the lease of the previous holder are unchanged, but the next member's workspace or lease may need attention (realm crew status, realm lease status, then realm crew dissolve if it cannot be repaired).",
      retryable: false,
    },
    INTERNAL_ERROR: {
      reason: "Realm failed internally; the request itself was not refused. The daemon log names where it failed.",
      retryable: false,
    },
    PODMAN_REQUEST_FAILED: {
      reason: "The Podman engine answered but failed the request with a server error.",
      retryable: true,
    },
    CAPABILITY_SESSION_STALE: {
      reason: "The capability token is no longer a current token of this session, so nothing ran; a fresh capability attach obtains a current one.",
      retryable: true,
    },
  });

// A typed error. Its reason and retryable values come only from the catalogue,
// so every instance carries a catalogue code and, when one is given, a catalogue
// cause code. Nothing else enters an error.
export class RealmError extends Error {
  readonly code: ErrorCode;
  readonly reason: string;
  readonly retryable: boolean;
  // Present only when a cause was given. `declare` emits no class field, so an
  // absent cause leaves no own property behind (ES2023 class fields would define it as undefined).
  declare readonly causeCode?: ErrorCode;

  constructor(code: ErrorCode, causeCode?: ErrorCode) {
    const entry = ERROR_CATALOGUE[code];
    super(entry.reason);
    this.name = "RealmError";
    this.code = code;
    this.reason = entry.reason;
    this.retryable = entry.retryable;
    if (causeCode !== undefined) {
      this.causeCode = causeCode;
    }
  }
}

// The optional cause is a catalogue code, so no raw runtime text can enter an error.
// It never changes the reason, which always comes from the primary code.
export function makeRealmError(code: ErrorCode, causeCode?: ErrorCode): RealmError {
  return new RealmError(code, causeCode);
}

const MAX_STACK_FRAMES = 12;

// The stack frames of an unexpected error, for a log line: function names, file names and positions only. The message is
// left out, and so are the directories of each file.
export function stackFramesOf(error: unknown): string[] {
  if (!(error instanceof Error) || error.stack === undefined) {
    return [];
  }
  const afterMessage = error.message === "" ? -1 : error.stack.indexOf(error.message);
  const trace = afterMessage < 0 ? error.stack : error.stack.slice(afterMessage + error.message.length);
  return trace
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^at .*:\d+:\d+\)?$/.test(line))
    .slice(0, MAX_STACK_FRAMES)
    // A location starts after "(" or "at [async ]"; everything up to its last "/" goes, spaces and parentheses included.
    .map((line) => line.replace(/(^at (?:async )?|\()(?:file:\/\/)?\/.*\//, "$1"));
}
