# Realm policy reference

Source of truth: `src/core/policy.schema.json` (frozen schema) and
`src/core/policy.ts` (loader, mode decision, exec gate).
Defaults are declared in the schema and applied by ajv (`useDefaults: true`,
the `ajv` instance in `src/contract/validate.ts`) on a clone inside `validate()`
(`validate`, `src/contract/validate.ts`); the typed result is `Policy`
(the `Policy` interface in `src/contract/validate.ts`).

The schema object is closed: `"additionalProperties": false` at the top level
of `src/core/policy.schema.json`. Unknown keys fail validation with
`SCHEMA_INVALID`; the failure message names the key and rule only, never the
value (`describeFailure`, `src/contract/validate.ts`). The nested egress rule object is
likewise closed (`$defs/egressRule` in `src/core/policy.schema.json`).

Loading rules (`loadPolicyFile`, `src/core/policy.ts`):

- The policy path is explicit and caller-supplied. A missing file (`ENOENT`)
  yields validated defaults via `validate("policy", {})` — `fail-closed` mode, no
  roots, shell disabled, capability tokens enforce (D34-1). Any other read failure throws `POLICY_DENIED`
  (`readPolicyText`, `src/core/policy.ts`).
- Every `workspaceRoots` entry must be absolute; otherwise
  `SchemaInvalidError("/workspaceRoots/<index> must be an absolute path")`
  (`assertAbsoluteRoots`, `src/core/policy.ts`).
- The policy file itself must not resolve inside any of its own workspace
  roots (both sides canonicalized with `realpathSync`, segment comparison so
  `/ws-other` is not inside `/ws`, equality counts as inside); violation, or a
  root that cannot be canonicalized, throws `POLICY_DENIED`
  (`assertPolicyOutsideRoots`, with `canonical` in `src/core/policy.ts` and
  `isPathInside` in `src/core/confinement-graph.ts`).
- The brokered capability registry (`compileBrokerRegistry`, `src/core/broker-registry.ts`) is compiled
  from `gitCredentials` and `brokers` at load; an invalid declaration, a duplicate id or the reserved
  id `git` throws `SCHEMA_INVALID` (see `brokers`).
- A policy that names `confinement.overlayPath` is bound to that overlay's digests, held to `confinement.parityPath`
  when it names one, and merged with the overlay at load
  (`loadPolicyFile` and `loadPolicyFileDetailed`; see `confinement`). `loadBasePolicyFile` returns the
  policy exactly as the file states it, and is what `realm confinement derive` and the `confinement`
  doctor item compare against.
- Conventional on-disk location beside the state directory is
  `<stateDir>/policy.json` (`defaultPolicyPath`, `src/runtime/host-paths.ts`,
  passed by the daemon entry in `src/daemon/main.ts`); the daemon loads it
  with `loadPolicyFile` (`buildDaemonHandle`, `src/daemon/daemon.ts`).

## `mode`

- **Type:** `"advisory" | "fail-closed"` (the `mode` property of
  `src/core/policy.schema.json`; `PolicyMode` and `Policy.mode` in
  `src/contract/validate.ts`).
- **Default:** `"fail-closed"` (the `mode` property of `src/core/policy.schema.json`).
  A policy file with no `mode` key, and a missing policy file, both load as
  `fail-closed`. Decision D4 (2026-10-29) made this the default; earlier
  releases loaded those inputs as `advisory`.
- **Effect:** `fail-closed` is the default; `advisory` is the explicit opt-in
  (select it by writing `"mode": "advisory"` in the policy file; it is never
  applied without that value). The value changes the mutation decision for
  non-`active` states. `active` allows a mutation in both modes
  (`decideMutation`, `src/core/policy.ts`):
  - `fail-closed` + non-`active` → `deny` with code from
    `denyCodeFor` (`src/core/policy.ts`): `unbound` →
    `REALM_UNBOUND`, `stopping` → `REALM_STOPPING`, `connecting`/
    `error` → `REALM_NOT_ACTIVE`.
  - `advisory` + non-`active` → `allow-with-warning` with message
    `` `realm is ${state}; the write proceeds under advisory policy` ``.
  - `active` → `allow`, in both modes.
- **Enforced by:**
  - `decideMutation` (`src/core/policy.ts`).
  - `gateMutation` thin wrapper mapping allow/allow-with-warning/deny to
    proceed/proceed-with-warning/refused (`src/lifecycle/mutation-gate.ts`);
    `runGatedMutation` runs the write only when not refused and propagates
    the warning (`src/lifecycle/mutation-gate.ts`).
  - `writeWorkspaceFile` asks `deps.mutationGate()`, throws the deny code on
    `refused`, and returns the warning on `proceed-with-warning`
    (`src/tools/workspace.ts`).
  - `exec` is stricter: it runs only while `active` **in both modes**
    (`ToolDispatcher.#exec`, `src/tools/dispatch.ts`); only `connecting` waits (see
    `toolQueueMs`), all other non-`active` states throw
    `execRefusalCode(state)` at once (`execRefusalCode`, `src/tools/dispatch.ts`).
    `read`, `list`, `status`, `retry` are not mutation-gated
    (stage list in the header comment of `src/tools/dispatch.ts`); `retry` has its own state refusal
    (`refuseRetryIn`, `src/tools/dispatch.ts`).

Advisory is the opt-in for a deployment that prefers to keep working while the realm is down; it is not containment. While the realm is not active and the daemon is reachable, advisory lets host `edit` and Realm `write` through with a warning; with the daemon unreachable, Realm `write` and host `edit` refuse with the code of the failed status read (`REALM_NOT_ACTIVE` for an absent daemon). When the status cannot be read, advisory refuses host `edit` and Realm `write` with no file written; fail-closed refuses `edit` and lets the Realm `write` reach the daemon, which decides it. The default `fail-closed` refuses host `edit` and Realm `write` calls while the realm is not active; while the realm is active, it asks Omp to remove the built-in tools outside the Realm allowlist at attach, and Realm `write` replaces the built-in `write`. That is a guard, not containment: the spike recorded a `write` transport that survived removal of the built-in write, and the live check is pending (`docs/integration/omp.md`). The posture and its limits are set out in `docs/integration/hardening-plan.md`.

`realm doctor` reports the mode in its `policy-file` check, says whether the file set it or the default applies, and warns for an explicit `advisory`. `realm status` and `realm up` print the mode in effect.

Supersession. The product spec (`docs/specs/realm-spec.xml`, read-only) still carries its line on the default mode from before decision D4, which names the old value. Decision D4 supersedes that line; this document and the schema are authoritative for the default.

### Upgrading

A policy that has no `mode` key, or no policy file at all, used to load as `advisory`. It now loads as `fail-closed`. While the realm is not active (not yet started, connecting, stopping or in error), host writes that used to proceed with a warning are refused: the Omp guard blocks `write` and `edit` with `REALM_NOT_ACTIVE` (or `REALM_UNBOUND` or `REALM_STOPPING` for those states), and `write` through the tool dispatcher is denied the same way. Start the realm (`realm up`, or `/realm-retry` in Omp) to proceed. To keep the earlier behaviour, add `"mode": "advisory"` to `<stateDir>/policy.json` and restart the daemon; to take the new default, change nothing. `exec` is unchanged: it was already refused outside `active` in both modes. `realm doctor` names the mode and its source in its `policy-file` check, warns for an explicit `advisory`, and exits 0 whatever its checks report.

## `workspaceRoots`

- **Type:** `string[]`, each entry must be absolute (see loader rules above)
  (the `workspaceRoots` property of `src/core/policy.schema.json`;
  `Policy.workspaceRoots` in `src/contract/validate.ts`).
- **Default:** `[]` (the `workspaceRoots` property of `src/core/policy.schema.json`).
- **Effect:** the allowlist of host directories a session workspace may bind
  to. With the default (`[]`) the bind is refused with `POLICY_DENIED`, so no
  session is created: `bindWorkspaceUnderPolicy` (`src/fs/root.ts`) binds each
  policy entry with `bindRoot` (a policy root that does not
  resolve, is not a directory, or is not absolute throws `POLICY_DENIED`,
  `bindRoot`, `src/fs/root.ts`) and returns the configured workspace root only if it lies
  inside at least one policy root; otherwise it throws `POLICY_DENIED`.
  `createRealmHandle` (`src/realm/compose.ts`) runs this bind once, at
  construction. A `create` naming a different
  workspace than the pinned one, or than the recorded one while a container
  is recorded or the session is live, also throws
  `POLICY_DENIED` (`LifecycleController.create`, `src/lifecycle/controller.ts`,
  through `verifyPinnedAt`, `src/fs/root.ts`).
  A session create is also refused with `POLICY_DENIED`, before any libpod,
  OpenShell or policy-file call, unless the driver's pinned root
  (`workspaceRoot` in `config.json`, the root the sandbox mounts at `/workspace`)
  and the policy-approved workspace are the same directory once both are
  resolved with `realpath` (`src/runtime/session-execution.ts`). A symbolic
  link to the same directory is the same directory. A pinned root that is a
  parent of the approved workspace is refused, because the sandbox would reach
  sibling directories the policy never approved: pin the project directory,
  not its parent. A path that cannot be resolved is refused the same way.
- **Bind-mounted aliases:** when a path the `realm` CLI is given (`--workspace`
  or its working directory) lies under a second mount of `config.json`'s
  `workspaceRoot`, the CLI spells it through `workspaceRoot` before it does
  anything else (`spellThroughAnchor`, `src/fs/root.ts`): the same directory by
  device and inode is one workspace with one session. This renames a path and
  widens nothing; `realm ssh-session`, `checkpoint` and `reset`, and the Omp
  extension, still take the path as given.
- **Breadth (residual R7):** the loader accepts any absolute directory, including the filesystem root `/`. A root of `/` places every host path inside a policy root, so the bind check no longer narrows the workspace. Keep each root as narrow as the project needs. No breadth refusal is implemented; the Phase 7 security review records R7 as an open residual (`.planning/milestones/v1.0-phases/07-policy-reference-and-security-review/07-SECURITY-REVIEW.md`, section 6).
- **Enforced by:**
  - Startup bind: `createRealmHandle` (`src/realm/compose.ts`) calls
    `bindWorkspaceUnderPolicy` before the controller exists. In
    `LifecycleController.create` the pinned-root check (`verifyPinnedAt`) runs
    before any record/port work, inside the startup budget.
  - `bindRoot` absolute + resolvable-directory check
    (`bindRoot`, `src/fs/root.ts`); containment via segment comparison
    `isInsideRoot` (`src/fs/root.ts`).
  - Every file operation then stays under the pinned root: `canonicalize`
    throws `PATH_ESCAPE` for a target escaping the root
    (`canonicalize`, `src/fs/canonicalize.ts`), which callers run before the
    credential check so escapes always report `PATH_ESCAPE`
    (header comment of `src/fs/credentials.ts`).

## `credentialAllow`

- **Type:** `string[]` of glob patterns (the `credentialAllow` property of
  `src/core/policy.schema.json`; `Policy.credentialAllow` in `src/contract/validate.ts`).
- **Default:** `[]` — deny everything matching the frozen denial list, allow
  nothing extra (the `credentialAllow` property of `src/core/policy.schema.json`).
- **Effect:** exceptions to the frozen credential-denial list
  (`CREDENTIAL_PATTERNS`, `src/fs/credentials.ts`: `.env` shapes,
  `**/.ssh/**`, private-key names, `**/*.pem`, `**/*.key`, `**/.npmrc`,
  `**/.pypirc`, `**/.aws/credentials`, `**/.aws/config`,
  `**/.config/gcloud/**`, `**/.azure/**`, `**/.kube/config`,
  `**/.docker/config.json`, `**/.netrc`, `**/.git-credentials`,
  `**/.gnupg/**`). `credentialAllow` can permit a specific path that one of
  these patterns would deny. Matching is on the canonical relative path (forward
  slashes) after symlink resolution (`relPathOf`,
  `src/fs/credentials.ts`), so a symlink into `~/.ssh` is still denied
  and the raw input is never matched. A denied shape with no matching
  `credentialAllow` glob throws `CREDENTIAL_PATH_DENIED`
  (`assertCredentialAccess`, `src/fs/credentials.ts`); `isCredentialDenied` /
  `isCredentialAllowed` are the two halves (`src/fs/credentials.ts`).
- **Enforced by:**
  - The `ToolDispatcher` constructor threads `deps.policy.credentialAllow` into the
    workspace deps (`src/tools/dispatch.ts`).
  - `read` (`readWorkspaceFile`, `src/tools/workspace.ts` → `readFileCapped`, `src/fs/read.ts`),
    `list` (`listWorkspaceDir`, `src/tools/workspace.ts` → `listDir`, `src/fs/list.ts`, with
    `ListOptions.credentialAllow`), and `write`
    (`writeWorkspaceFile`, `src/tools/workspace.ts` → `lockedWrite`, `src/fs/write.ts`, plus the
    pre-lock `writeTargetOf` check in `src/tools/workspace.ts`).

## File tool limits

These are constants, not policy keys.

- `write` and `edit` refuse a target that is, or is below, a `.git` entry (`POLICY_DENIED`, after symlink resolution), so
  file tools cannot change the repository metadata that the host-side `git` tool reads.
- `read`, `edit` and `write` refuse a file over 64 MiB (`POLICY_DENIED`).
- `list` descends to the requested `depth` (0 and 1 both list the directory itself). Nested entries are named by their
  path below the listed directory. Symlinks are not followed and credential directories are not descended. At most 1000
  entries are returned, shallower levels first; `truncated` is `true` when the listing is incomplete.

## `egressAllow`

- **Type:** `{ host: string; port: number }[]`
  (the `egressAllow` property of `src/core/policy.schema.json`; `EgressRule` and
  `Policy.egressAllow` in `src/contract/validate.ts`).
  Rule shape: `host` non-empty string, `port` integer 1–65535
  (`$defs/egressRule` in `src/core/policy.schema.json`).
- **Default:** `[]` — deny-all egress (the `egressAllow` property of `src/core/policy.schema.json`).
- **Effect:** the exact destinations the sandbox may reach, rendered into the
  OpenShell `network_policies` document. Validation (`validateEgressAllow`,
  `src/runtime/egress.ts`) admits only an exact DNS hostname of at
  least two labels or an IPv4 literal, and refuses wildcards, IPv6 literals,
  `localhost`/`.localhost`, and these IPv4 literal ranges: `0.0.0.0/8`,
  `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
  `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15` (the
  sandbox resolver hands out synthetic answers in this range), `224.0.0.0/4`
  and `240.0.0.0/4` (which includes `255.255.255.255`)
  (`isAllowedHost`, `src/runtime/egress.ts`); refusal throws `SCHEMA_INVALID` naming no
  value (`reject`, `src/runtime/egress.ts`). Any host whose last label is
  decimal digits, or `0x` plus hex digits, is refused unless the whole host is a
  canonical dotted quad outside the refused ranges, so hex, octal-looking and
  short notations such as `0x7f.0.0.0x1` and `127.1` are refused. The check is
  lexical: a hostname that resolves to a private address is not refused at
  validation time, and the supervisor resolves hostnames. Rendering
  (`renderNetworkPolicies`, `src/runtime/egress.ts`) sorts by host then
  port (`compareRules`, `src/runtime/egress.ts`), emits one `egress_<n>` entry per
  rule named `<host>:<port>` bound to the absolute workload binary
  (non-absolute binary is `SCHEMA_INVALID`, `renderNetworkPolicies`),
  and renders an empty allowlist as `{}` (deny-all, S-20,
  `renderNetworkPolicies`).
- **Enforced by:**
  - Daemon passes `policy.egressAllow` into the execution service
    (`defaultExec`, `src/daemon/seams.ts`).
  - `buildPolicyDocument` embeds the D-78 rendering alongside the fixed
    filesystem/landlock/process stanza (`src/runtime/openshell.ts`).
  - `writePolicyDocument` renders before creating the runtime directory, so a
    refused allowlist or workload binary writes nothing, then writes
    `<stateDir>/runtime/<sessionId>.policy.json` atomically at 0600
    (`src/runtime/openshell.ts`).

## `shellEnabled`

- **Type:** `boolean` (the `shellEnabled` property of `src/core/policy.schema.json`;
  `Policy.shellEnabled` in `src/contract/validate.ts`).
- **Default:** `false` (the `shellEnabled` property of `src/core/policy.schema.json`).
  The schema default is unchanged, so a policy file that omits the key, and a
  missing policy file, refuse the shell form. The policy template that
  `realm init` writes sets `"shellEnabled": true` (`src/cli/init.ts`), so a
  freshly initialised install permits it; set `false` there to turn it off.
- **Effect:** `false` refuses the shell form of `exec`; `true` permits it.
  The argv form always passes this gate. The check decides only and never
  spawns a process; it runs on input that already passed `validate("tools",
  ...)` (`checkExecPolicy`, `src/core/policy.ts`).
- **Enforced by:** `checkExecPolicy` throwing `SHELL_NOT_ALLOWED` when the
  params carry `shell`/`script` and the flag is off
  (`checkExecPolicy`, `src/core/policy.ts`), called at the top of the dispatcher exec
  path before any state check, admission line, or runner invocation
  (`ToolDispatcher.#exec`, `src/tools/dispatch.ts`; stage order in the
  header comment of `src/tools/dispatch.ts`). The shell form then runs as
  `["/bin/sh", "-c", script]` (`ToolDispatcher.#exec`).
- **Not a containment boundary:** the argv form `["sh", "-c", script]` is
  equivalent and always passes this gate, so the flag only decides which form
  of `exec` is accepted. The `SHELL_NOT_ALLOWED` reason says to set
  `shellEnabled` to `true` or to pass that argv form. Containment comes from
  the sandbox, not from this gate.

## `allowUnrestrictedUnixSockets`

- **Type:** `boolean`; no default (`src/core/policy.schema.json`, `Policy.allowUnrestrictedUnixSockets`).
- **Effect:** `realm ssh-session` (muse-ssh) refuses with `POLICY_DENIED` on a kernel whose Landlock cannot
  restrict unix-socket connect (ABI below 9, every kernel before Linux 7.1), because the confined agent could
  then dial any unix socket the user can, the daemon control socket and container engine sockets included.
  `true` accepts that reduced profile. **Such a session is not a host boundary:** the agent can run code
  outside the confinement through those sockets (`systemd-run --user`, for example). The admission audit line
  records `landlockConnect: false` and `hostBoundary: false`. While it is `true`, `realm grant-dir add` is refused
  (see [`directoryGrantCeiling`](#directorygrantceiling)).

## `startupBudgetMs`

- **Type:** `integer`, minimum 1, maximum 200000 (the `startupBudgetMs` property of
  `src/core/policy.schema.json`; `Policy.startupBudgetMs` in `src/contract/validate.ts`).
  A value above 200000 is refused at policy load with `SCHEMA_INVALID`, so the
  daemon does not start; lowering is allowed down to 1.
- **Default:** `200000` ms (the `startupBudgetMs` property of `src/core/policy.schema.json`). The default covers the AgentOS start timeout of 180 s with margin.
- **Effect:** one deadline covering the whole startup path. In
  `LifecycleController.create` the deadline is armed before the pinned-root
  check (`verifyPinnedAt`)
  and covers that check, record loads/writes, and port create and start;
  each synchronous step is followed by a deadline check and each
  port call is raced against the time left
  (`LifecycleController.create`, `src/lifecycle/controller.ts`). Expiry
  throws/maps to `STARTUP_BUDGET_EXCEEDED` (create: `checkDeadline`,
  `src/lifecycle/controller.ts`, and the `withTimeout` races in
  `LifecycleController.create`; probe races the same
  budget, `LifecycleController.probe`). A create that gives up at
  the budget destroys the container its port call later produces
  (`LifecycleController.create` and `failCreate`, `src/lifecycle/controller.ts`). The Omp plugin
  does not read this key: the policy is daemon-owned, so the plugin arms its
  own detached attach timer from `BOOT_BOUNDS.startupBudgetMs` (`src/host/boot.ts`), a
  constant equal to this key's schema default (`200000`, held equal by `test/host/boot.test.ts`), through `armTimer` in
  the `attach` function of `createRealmPlugin` (`src/omp/plugin.ts`). A project that sets another
  `startupBudgetMs` therefore does not change the plugin's timer. Expiry paints the
  disconnected display with the existing `STARTUP_BUDGET_EXCEEDED` code while
  the session continues, and settle clears the timer (`disarmTimer`,
  `src/omp/plugin.ts`). Catalogue entry:
  `STARTUP_BUDGET_EXCEEDED` is retryable
  (`ERROR_CATALOGUE` in `src/core/errors.ts`).
  The control channel's `up` request waits 230 s (the 200000 ms maximum of
  this key plus a 30 s reply margin; `CONTROL_TIMEOUT_MS`,
  `src/daemon/channel.ts`) before the caller reports `TOOL_TIMEOUT`, while
  `status`, `down`, `doctor` and `tool` keep their own limits. Because the
  key's maximum equals the `up` request's startup allowance, the `up` wait
  always outlasts any accepted budget. The plugin's own timer
  (`BOOT_BOUNDS.startupBudgetMs`, 200000) equals the maximum and the default, and a
  lower configured budget does not change it. The daemon's runtime guard in
  `src/daemon/daemon.ts` remains as defence in depth for a waiter whose
  remaining client wait is shorter than the budget.
- **Also see:** the single teardown bound `TEARDOWN_TIMEOUT_MS` (70000 ms) is a separate
  constant, not this key (`TEARDOWN_TIMEOUT_MS`, `src/lifecycle/bounds.ts`). It is derived
  from the stage bounds of one session end in `src/runtime/teardown-stages.ts`.

## `toolQueueMs`

- **Type:** `integer`, minimum 1 (the `toolQueueMs` property of
  `src/core/policy.schema.json`; `Policy.toolQueueMs` in `src/contract/validate.ts`).
- **Default:** `2000` (the `toolQueueMs` property of `src/core/policy.schema.json`).
- **Effect:** how long a tool call in `connecting` waits for the state to
  leave `connecting` before proceeding to its normal decision. Applies to
  `write` (`ToolDispatcher.#write`, `src/tools/dispatch.ts`) and `exec`
  (`ToolDispatcher.#exec`); exec outside `active` after the wait is
  still refused in both modes (`ToolDispatcher.#exec`). `status` is
  not gated and never waits (`ToolDispatcher.#status`).
- **Enforced by:** `waitLeavingConnecting`, which resolves when the event bus
  reports a transition from `connecting` or when the `toolQueueMs` timer
  fires, whichever comes first, clearing the timer and unsubscribing in
  either case (`waitLeavingConnecting`, `src/tools/dispatch.ts`, timer at `setTimeout(finish,
  toolQueueMs)`).

## `capabilityTokens`

- **Type:** `object` with the members `mode`, `format`, `auth`, `ttlSeconds` and
  `profiles`, and no other key (the `capabilityTokens` property of `src/core/policy.schema.json`;
  `CapabilityTokenPolicy` and the optional `Policy.capabilityTokens` in
  `src/contract/validate.ts`). A loaded policy always has it, because the schema
  fills the default; the member is optional in the type only so that hand-built
  `Policy` literals keep compiling, and `capabilityPolicyOf`
  (`src/capability/admit.ts`) is the one reader that applies the default for
  them, from `DEFAULT_CAPABILITY_POLICY` (same file), a constant that a test
  pins equal to the schema default so the two cannot drift.
  - `mode`: `"off" | "enforce"`.
  - `format`: `"rcap1" | "rcap2"`, the token wire format. `rcap1` is the HMAC
    token of the first generation; `rcap2` is the Ed25519 UCAN-class token with
    `did:key` principals and attenuation-only delegation chains
    (`src/capability/token-v2.ts`). The format is a daemon-wide choice: a token
    of the other format is refused at the gate.
  - `auth`: `"label" | "siws"`, how an attach proves its host label. `label` is
    the first-generation behaviour: the client names its host and is minted a
    token at once. `siws` requires the host to sign a Sign-In With Solana
    challenge with the Ed25519 host key pinned for that host (first use pins,
    a changed key refuses; `src/capability/identity-registry.ts`) before any
    token is minted; the minted token's audience is the host's `did:key`, and
    the verified `did` rides the audit attribution beside the host and the key
    id. A host's key file lives at the default host-identity path
    (`src/capability/host-identity.ts`), created on first use.
  - `ttlSeconds`: `integer`, minimum 60, maximum 86400.
  - `profiles`: an object whose keys are host ids and whose values are arrays of
    unique capability names. The host ids are exactly the 24 entries of
    `HOST_IDS` (`src/host/types.ts`). The capability names are exactly the six of
    the `mcp-config` ceiling (`integrationCeiling`, `src/host/capabilities.ts`):
    `daemon.attach`, `fs.read`, `fs.write`, `fs.list`, `exec.argv` and
    `exec.shell`. An unknown host id, an unknown capability (`net.egress` and
    `credential.read` included), a duplicate or a non-array value fails with
    `SCHEMA_INVALID`, and the failure names the pointer, never the value. A test
    pins both lists to the host layer, so the schema, the token and the host
    layer cannot drift.
- **Default:** `{ "mode": "enforce", "format": "rcap1", "auth": "label", "ttlSeconds": 3600, "profiles": {} }` (the
  `capabilityTokens` property of `src/core/policy.schema.json`; decision D34-1,
  2026-11-18). A policy file with no `capabilityTokens` key, a missing policy
  file, an object with no `mode` and an object with only some members (only
  `ttlSeconds`, or only `profiles`) all load with the defaults of the members
  they leave out, so they all enforce. `"capabilityTokens": { "mode": "off" }`
  is the documented opt-out; `realm doctor` warns for it.
- **Effect:** `enforce`, the default, turns capability tokens on for every host
  and every session of the daemon; the policy is one document per daemon, so
  there is no per-workspace opt-in. The daemon creates the keyring when it
  starts. A client that holds no valid token (a `realm mcp` or `realm acp` binary
  from before capability tokens, or one launched without `--host ID`) is refused
  `POLICY_DENIED`. `off` is the 0.4.x behaviour: no token is minted, none is
  checked, and a caller that reaches the control socket is admitted without one.
  A token names a session, a host and the capabilities that host's
  profile grants, and it lives `ttlSeconds` seconds. A host with no entry in
  `profiles` gets all six capabilities. A host whose entry is the empty array
  gets a token that can only call `status`. The profile function is
  `profileFor` (`src/capability/admit.ts`), and the mapping from a tool call to
  the capability it needs is `requiredCapability` (same file):

  | Tool call | Capability needed |
  | --- | --- |
  | `read` | `fs.read` |
  | `list` | `fs.list` |
  | `write` | `fs.write` |
  | `exec`, argv form | `exec.argv` |
  | `exec`, shell form (`shell` is `true`) | `exec.shell` |
  | `retry` | `daemon.attach` |
  | `status` | none (a valid token for the session is enough) |

  A token never widens what the other policy keys grant. A call is admitted only
  if the token grants its capability and then the dispatcher's own gates still
  pass: a token that carries `exec.shell` under `shellEnabled: false` still gets
  `SHELL_NOT_ALLOWED` for a shell-form `exec`, and a token without `fs.write` is
  refused `write` under a policy that allows it.
- **Enforced by:**
  - The schema and `validate` (`src/contract/validate.ts`) for the shape, the
    bounds and the defaults.
  - Token minting and verification (`mintToken` and `verifyToken`,
    `src/capability/token.ts`; under `rcap2`, `mintRootToken`, `delegateToken`
    and `verifyUcanToken`, `src/capability/token-v2.ts`), key storage and rotation (`src/capability/keyring.ts`),
    and the mapping and profile functions (`src/capability/admit.ts`). Under
    `siws`, the challenge itself (`src/capability/siws.ts`), the host key files
    (`src/capability/host-identity.ts`) and the pin registry
    (`src/capability/identity-registry.ts`).
  - The daemon capability gate (`src/capability/gate.ts`, called from the
    daemon's `tool` and `capability-attach` cases) and the client
    (`src/daemon/client.ts`). With `enforce`, the daemon mints a per-session,
    per-host token at `capability-attach`, the host process keeps it in memory,
    and the daemon verifies it on every `tool` request before the dispatcher
    runs. A missing, expired, malformed, forged or mismatched token, or one
    that lacks the capability the call needs, is refused `POLICY_DENIED` and
    never reaches the dispatcher.
- **Sessions of several clients:** every client instance (each daemon client
  in a host process names a random id at attach) holds its own verified
  session record, so two agents of one host do not supersede each other. A
  re-attach by the same client supersedes its previous token. A session keeps
  at most 16 records per host, and the least recently attached one is dropped
  beyond that. Attaches that name no client id share one record. A token that
  verifies but has no current record (superseded, dropped, closed, or issued
  before a daemon restart) is refused `POLICY_DENIED` with the cause code
  `CAPABILITY_SESSION_STALE`; the daemon client then attaches again and sends
  the call once more (nothing had run). Under `auth: "siws"` a session holds
  one record per host instead: a signed attach supersedes every client's
  earlier token, so re-attaching revokes a token that leaked.
- **A leaked token under label auth:** a re-attach by another client leaves it valid until it expires (`ttlSeconds`,
  an hour by default). `realm host token rotate --revoke-previous` revokes every token at once; restart running hosts
  afterwards.
- **Renewal:** the client renews 120 seconds before expiry and keeps using the
  held token, for as long as it is valid, if the renewal fails.
- **Audit bound:** attach lines and refusal lines are bounded separately per
  session and host (a burst of 60, one more per second). An attach over its
  bound is refused; a refusal over its bound is still refused and only its
  line is dropped and counted.
- **What it does not do:** it gives no defence against a process of the same
  user that can read the token or the key file: any such process can reach the
  control socket, attach as any host, or mint a token from the key. It is not
  an authentication of the host: the daemon cannot tell the real host from a
  process that says it is that host, so the token is a signed label that is
  verified on every call. It does not identify a model or a prompt, and it
  does not protect the sandbox, which never receives a token. Every token
  refusal is `POLICY_DENIED`, and only the stale-session case above carries a
  cause code. See Q10 of `docs/integration/mcp.md`.
- **Profiles are not a boundary by default:** this is deliberate. A host with no
  entry in `profiles` gets every capability, and under `auth: "label"` the
  daemon accepts whatever host name a client claims, so a profile restricts
  only a client that names that host. `profiles` is least privilege and audit
  attribution for cooperating hosts, not containment of a same-user process.

## `gitCredentials`

- **Type:** `object` with the members `enabled`, `source`, `hosts`, `repos` and `ttlSeconds`, and no
  other key (the `gitCredentials` property of `src/core/policy.schema.json`; `GitCredentialsPolicy` and
  the optional `Policy.gitCredentials` in `src/contract/validate.ts`). A loaded policy always has it,
  because the schema fills the default.
  - `enabled`: `boolean`.
  - `source`: `"git-helper" | "gh"`, where the host resolves the credential. `git-helper` runs
    `git credential fill` on the host, so the answer is whatever credential helper chain you configured
    there: the place to keep a fine-grained token limited to the allowlisted repositories. `gh` runs
    `gh auth token --hostname <host>` and hands out the token `gh` holds, with `gh`'s own scopes.
  - `hosts`: up to 8 unique lowercase DNS names (for example `github.com`).
  - `repos`: up to 64 unique lowercase `owner/name` entries. No wildcard is accepted.
  - `ttlSeconds`: `integer`, minimum 30, maximum 300. It is the lifetime Realm advertises to git for a
    grant (`password_expiry_utc`), so git discards it. It does not shorten the host credential's own
    lifetime: a `gh` token or a long-lived token behind `git-helper` stays valid on GitHub. For a
    credential that is genuinely short-lived and repository-scoped, make the host helper return one.
- **Default:** `{ "enabled": false, "source": "git-helper", "hosts": [], "repos": [], "ttlSeconds": 300 }`.
  Off. A policy with no `gitCredentials` key, a missing policy file and an object with only some members
  all load with the defaults of the members they leave out. Empty `hosts` or `repos` allow nothing.
- **Effect:** with the default, nothing credential-bearing reaches the sandbox, and `git push` or a
  fetch of a private repository from `realm exec` fails with no credentials. With `enabled: true`, while
  the session is active the daemon starts one relay child in the session's sandbox
  (`git-credential-realm relay`, baked in the image with a system `gitconfig` that names it the git
  credential helper). When git in the sandbox asks for a credential, the helper sends the host and the
  repository path to the relay, the relay sends them to the daemon over the pipes of that exec child,
  and the daemon answers only when all of these hold: `enabled` is true, the session state is `active`,
  the host is in `hosts`, the repository (`owner/name`, lowercased, `.git` removed) is in `repos`, and
  fewer than 20 requests were made in the last minute. The daemon then resolves the credential on the
  host from `source` and holds it for a single-use ticket (see `brokers`, "What a grant is"): the request is
  answered with the ticket, and the helper's second frame, which redeems it for the same host and path, is
  answered with the credential. Any refusal reaches the sandbox as "no
  credential" with no code, and git falls through exactly as if no helper existed. `store` and `erase`
  do nothing.
  - A relay child that exits or does not start is started again. After five such failures in a row the
    relay is held: the daemon keeps restarting it, with a delay that doubles from 30 seconds to 5
    minutes, logs `git_relay.held`, and `realm status` carries `gitRelay` (`state: "held"`, `restarts`)
    until it stays up again.
  - The credential is never written to disk: not in the sandbox (the helper and relay hold it in
    memory and the helper's stdout to git), not on the host (the daemon holds it in a local variable).
    It is never logged. The audit chain gets an admission and a result line per request with the tool
    name `git.credential`, the path `host/owner/name` and the outcome (`ok` or a refusal code), never
    the credential; the audit redactor also redacts the `gh*_` and `github_pat_` token shapes wherever
    they appear. A request is not a tool call: no MCP, ACP or Omp surface lists it, and a capability
    token does not reach it.
  - The host's environment reaches the resolver only as `PATH`, `HOME` and `XDG_CONFIG_HOME`
    (plus switches that turn prompting off), so a `GH_TOKEN` or `GITHUB_TOKEN` in the daemon's
    environment is not used. Egress is unchanged: git still reaches only the hosts and ports in
    `egressAllow` (the template allows `github.com:443`; an SSH remote is not served).
- **What it does not do:** it is an opt-in widening of the core guarantee, not containment. While a
  session is active, any process in the sandbox can ask the relay for a credential for an allowlisted
  repository, and the credential it receives can be sent to any host `egressAllow` permits for the
  length of its validity on GitHub, which `ttlSeconds` does not bound. Scope the credential on the host
  to the repositories in `repos`, keep `hosts` and `repos` to what the work needs, and leave the key off
  otherwise. There is no control-socket method that returns a credential, so a host process cannot ask the
  daemon for one, but a process of the same user that can run `openshell sandbox exec` can run the helper
  in the sandbox and obtain the same grant, and one that can read the host's credential store needs no
  broker at all.
  See Q10 of `docs/integration/mcp.md` and the runbook row in
  `docs/integration/tool-adoption-runbook.md`.
- **Enforced by:** `createGitBroker` (`src/daemon/git-broker.ts`: the order of checks, the rate window
  and the audit pair), `createHostCredentialResolver` (`src/daemon/git-credential-source.ts`: the fixed
  argv and the explicit environment), `createGitBrokerRelay` (`src/daemon/git-broker-relay.ts`: the
  framing and the relay's life, started and stopped with the session's state in `createRealmHandle`,
  `src/realm/compose.ts`), `createTicketBroker` (`src/daemon/broker-tickets.ts`: the single-use ticket that
  releases the credential) and `sandbox/git-credential-realm` (the helper and the relay).
  `realm doctor` reports the broker in the `dev-tools` item: it warns, never fails, when the broker is
  enabled with empty lists or with a host that `egressAllow` does not cover at port 443, and it says
  that the host source is not probed and that the image must carry the helper.
- **Relation to `brokers`:** since Realm 20 (E9) this key is the legacy form of one declared capability.
  It is normalised into the broker registry as the capability `git` (kind `git-credential`, the same
  `source`, `hosts`, `repos` as `paths` and `ttlSeconds`, and the window above of 20 requests a minute)
  and decided by the same core as every other capability (`src/daemon/broker-core.ts`; `createGitBroker`
  is its thin front), with the same order of checks, audit lines and refusal codes. Nothing about it
  changes: a policy that sets only `gitCredentials` behaves as before.

## `brokers`

- **Type:** `array` of at most 16 capability objects; the key has no default and is absent unless the
  policy writes it (the `brokers` property and `$defs/brokerCapability` of `src/core/policy.schema.json`;
  `BrokerCapabilityPolicy` and the optional `Policy.brokers` in `src/contract/validate.ts`). Each object is
  closed. This is the generalisation of `gitCredentials` ("Brokered everything", Realm 20, E9): any
  secret-bearing or host-side outbound capability a sandbox needs, such as a package registry token or a
  generic HTTPS API token, is obtained through one broker instead of being injected or reachable directly.
  - `id` (required): `^[a-z][a-z0-9-]{0,62}$`, unique in the array. `git` is reserved for the legacy
    `gitCredentials` capability and is refused here.
  - `kind` (required): `"git-credential"` or `"file-token"`.
  - `hosts` (required): up to 8 unique lowercase DNS names. Empty allows nothing.
  - `paths` (required): up to 64 unique entries, each at most 200 characters. Empty allows nothing. For
    `git-credential` an entry is a lowercase `owner/name`, matched exactly. For `file-token` an entry is
    an absolute request path (`/`, safe segments of `A-Za-z0-9._~@+-`, no empty or dot segment, no `%`
    escape or query): matched exactly, or, when it ends in `/`, as that directory and everything under it
    (`/` allows every path).
  - `source` (`git-credential` only): `"git-helper"` (default) or `"gh"`, as for `gitCredentials`.
  - `tokenFile` (`file-token`, required): the absolute host path of the token file (see below). It must lie
    outside every `workspaceRoots` entry, because a file under a root is readable by the agent through the
    workspace mount: the loader refuses it at load with `POLICY_DENIED`, judged on canonical paths (a
    symbolic link into a root counts as inside, and a file that does not exist yet is judged where it would
    land), and `realm doctor` reports the policy as failing to load.
  - `username` (`file-token`): the user name handed back beside the token, `^[A-Za-z0-9._-]{1,64}$`,
    default `token`.
  - `ttlSeconds`: 30 to 300, default 300: the lifetime advertised for a grant. It does not shorten the
    host credential's own lifetime.
  - `rate`: `{ requests, windowSeconds }`, `requests` 1 to 1000 (default 20) and `windowSeconds` 1 to 3600
    (default 60): the capability's own sliding window. Defaults are applied where the registry is
    compiled, not by the schema.
- **Default:** none declared. A policy with no `brokers` key and no enabled `gitCredentials` brokers
  nothing, and every request is refused.
- **Effect:** while the session is active the daemon runs the per-session relay (one
  `openshell sandbox exec` child running `git-credential-realm relay`, as for `gitCredentials`) and decides
  each request the sandbox sends, in this order, every refusal a catalogue code with no text:
  1. a session-wide guard window of 120 requests a minute across every capability, so a looping process
     cannot turn the host into a token oracle (`POLICY_DENIED`);
  2. the shape: exactly `host` and `path`, and optionally `capability` (an id, absent meaning `git`); an
     https host and a safe request path (`SCHEMA_INVALID`, not audited);
  3. for a declared capability, the path in that kind's form (`SCHEMA_INVALID`, not audited) and whether the
     capability's own rate window has room (`POLICY_DENIED`); the windows are measured on a monotonic clock,
     so a wall-clock step neither locks the broker out nor reopens a full window;
  4. one admission audit line, so a failed audit write refuses before any resolution;
  5. the capability being declared (an undeclared one is `POLICY_DENIED`), the session being `active`
     (`REALM_NOT_ACTIVE`), the host in `hosts` and the path allowed by `paths` (`POLICY_DENIED`);
  6. the capability's rate window is charged (only a decision that reaches the resolver uses the budget, so
     requests refused at step 5 cannot starve the capability), then the host resolver, fixed per kind and
     never a shell: `git-credential` runs the same fixed argv as `gitCredentials`, in its own process group,
     killed with everything it forked when it outlives 15 s or the session handle closes, at most four at
     once; `file-token` reads the token file.
  The grant is returned with its expiry (`ttlSeconds` from now). The audit pair has the tool name
  `broker.<id>` (`git.credential` for the legacy capability, `broker.undeclared` for a request naming a
  capability that is not declared), the path `host/path` and the outcome (`ok` or a refusal code), never a
  credential, a token file path or a user name; the audit redactor still applies. A credential is never
  written to disk, on the host or in the sandbox, and never logged.
- **What a grant is:** a request is never answered with the credential. The ticket layer
  (`src/daemon/broker-tickets.ts`) sits between the relay and the broker: the broker decides the request
  as above and resolves the credential, the daemon keeps it in memory, and the sandbox receives
  `{ ticket, expiresAtMs }`, an unguessable single-use name (`rbt1.` and 32 base64url characters) bound to
  the session, the capability, the host and the exact request path. Only a second frame carrying that
  ticket releases the credential, and only when the ticket is known, unused and unexpired (10 seconds), the
  frame names the same capability, host and path, and the session is `active` and not fenced. The first
  presentation consumes the ticket whatever it names, so a second use, a use for another repository and a
  use after expiry are each refused `POLICY_DENIED` (`REALM_NOT_ACTIVE` or `SESSION_FENCED` while the session
  is not active or is fenced), and a presentation for the wrong repository spends the ticket. At most 16
  tickets are live at once (a request past that is refused before the broker is asked), redemption attempts
  are limited to 120 a minute, and every ticket is dropped when the session leaves `active`. Each
  presentation writes an admission and a result audit line (tool `broker.ticket`, `host/path`, outcome); the
  ticket is never written.
- **What still is exposed:** the credential that a redeem releases is the host's own bearer credential, not a
  signed or proxied request, and it is delivered to the sandbox. There is no host-side proxy and no
  provider-minted per-request token in this release. The ticket layer narrows replay and lifetime (a grant
  is released at most once, for the request it was issued for, within seconds, and only while the session is
  active), but a sandbox process that can reach the relay socket can issue and redeem its own ticket for any
  allowlisted request, and a token it receives can be kept and reused for as long as it is valid on the
  provider. The real scope of the credential is the host token's own scope (a `gh` token covers every
  repository the host account does, whatever repository was asked for), `ttlSeconds` is the lifetime
  advertised to the consumer and is not enforced, and the `hosts` and `paths` allowlists decide which
  requests are answered, not what the credential can do once handed out; the path allowlist is a policy on
  requests, not a scope on the token. Use a host token that is itself narrow (a read-only,
  single-repository or single-package token).
- **File tokens:** the file is a host file read afresh at every decided request (never cached). The path
  is `lstat`-ed and must be a regular file (a symbolic link is refused), then opened `O_NOFOLLOW` and
  `O_NONBLOCK` and `fstat`-ed on the descriptor: a regular file, the same device and inode, owned by the
  daemon's user, mode exactly `0600` or `0400`, at most 4096 bytes. The content, with one trailing newline
  removed, must be a single line of at most 4096 characters with no control character. Any failure is
  `POLICY_DENIED` with no text. There is no environment source: a token in the daemon's environment is not
  read.
- **Sandbox side:** `git-credential-realm token <capability> <host> <path>` (in the image beside the git
  helper) asks the relay for a ticket for the capability, redeems it and prints the token alone on stdout
  (the caller must keep it in a process-local variable: writing it to a configuration file persists the host
  token in the sandbox), exit 1 with a hint on stderr when the broker refuses either step (exit 2 for a usage
  error). A relay frame carries an optional `capability` member (absent meaning the git helper's request) and,
  for the redeem, an optional `ticket` member; the git helper makes the same two steps for every `get`, so an
  image whose helper predates the ticket layer receives no credential and must be rebuilt.
- **Reading it:** `realm broker list --workspace <absolute path>` (the `broker` control method) prints,
  as JSON, each declared capability (`id`, `kind`, `source`, `hosts`, `paths`, `ttlSeconds`, `rate`) and
  its `granted` and `refused` counts and latest outcome, plus `unattributedRefused` (requests refused
  before a declared capability was identified). It carries no credential, token file path or user name.
  `realm doctor` reports the registry in the `dev-tools` item (no new check id): it warns, never fails,
  when a capability allows nothing, names a host that `egressAllow` does not cover at port 443, names a
  token file the broker would refuse (checked by `lstat`, no byte read), or the registry is invalid.
- **What it does not do:** like `gitCredentials` it is an opt-in widening of the core guarantee, not
  containment. While a session is active any process in the sandbox can ask the relay for a declared
  capability, and a token it receives can be sent to any host `egressAllow` permits for as long as the
  token is valid, which `ttlSeconds` does not bound. Scope each token on the host to what its `paths`
  need, keep `hosts` and `paths` to the work, and leave the key out otherwise. There is no control-socket
  method that returns a credential.
- **Enforced by:** `compileBrokerRegistry` and the matching rules (`src/core/broker-registry.ts`),
  `createBroker` (`src/daemon/broker-core.ts`: the order of checks, the windows, the audit pair and the
  counts), `createTicketBroker` (`src/daemon/broker-tickets.ts`: the single-use tickets), `createFileTokenResolver`
  (`src/daemon/file-token-source.ts`), `createGitBrokerRelay` (`src/daemon/git-broker-relay.ts`) and
  `createRealmHandle` (`src/realm/compose.ts`).

## `budgets`

- **Type:** `object` with the members `cpu`, `memoryMb`, `pids`, `diskMb`, `execWallMs`, `writeBytesPerMin` and
  `softRatio`, and no other key (the `budgets` property of `src/core/policy.schema.json`; `BudgetsPolicy` and the
  optional `Policy.budgets` in `src/contract/validate.ts`). Realm 20, E15.
  - `cpu`: `integer`, 1 to 2. Cores of the sandbox container. The OpenShell create takes a whole number of
    cores, and the hardening profile's limit is 2.
  - `memoryMb`: `integer`, 128 to 1024. Memory (and swap) of the sandbox container, in MiB; the profile's limit is
    1024.
  - `pids`: `integer`, 32 to 512. The container's process limit; the profile's limit is 512.
  - `diskMb`: `integer`, minimum 1. The session's footprint in MiB: the logical bytes under its workspace plus the
    bytes of its `/scratch` volume and under its checkpoint directory (`sessionFootprintBytes`,
    `src/budgets/footprint.ts`), so build output and anything an `exec` writes into the workspace or `/scratch` count,
    and so does every snapshot of the workspace. A link counts as itself, not as its target. A directory that cannot be
    read fails the measurement (`POLICY_DENIED`) instead of counting as empty; the disk monitor alone judges the readable
    remainder and logs `budget.disk_unreadable`. It is a budget on further calls, not a storage quota: no container
    storage quota is set, and the tmpfs mounts the hardening profile caps are not counted.
  - `execWallMs`: `integer`, 1000 to 28000. The wall clock of one `exec` or `run_code` call: it narrows the
    runner deadline, and so the in-sandbox watchdog built from it, below the dispatcher's 28 s.
  - `writeBytesPerMin`: `integer`, minimum 1024. The bytes the workspace write handler accepts in a rolling
    minute, summed over `write` and `edit` calls of the session.
  - `softRatio`: `number`, above 0 and at most 1, default `0.8`. The fraction of a hard limit at which a soft
    breach is reported. `1` has no soft band.
- **Default:** there is none. The key is absent unless the policy names it, and a policy without it behaves
  exactly as before: no seam checks a budget, no container limit changes, and no budget event is emitted. Inside
  a `budgets` object an absent dimension has no budget, and only `softRatio` is filled in.
- **Effect:** a budget is a hard limit with a soft threshold at `softRatio` of it.
  - A hard breach fails closed with the catalogue error `BUDGET_EXCEEDED` (not retryable): a write over
    `writeBytesPerMin` is refused before its admission line and nothing is written; an `exec` that reaches
    `execWallMs` is ended by the watchdog and refused; a snapshot of the workspace (`checkpoint_create`, the
    phase-boundary snapshot, the pre-reset snapshot and `realm checkpoint create` and `boundary`) is refused, after the
    library has scanned the workspace and before it copies a byte, when the footprint plus the bytes the snapshot
    would add is over `diskMb`; a `write` is refused when the last disk observation plus its bytes is over `diskMb`.
    The bytes a process writes through `exec` are observed, not refused (a refusal there would block the command
    that frees the space). Each refusal writes one audit line (tool `budget.hard.<dimension>`, outcome
    `BUDGET_EXCEEDED`) and emits one `realm.budget.breach` event (`docs/integration/events.md`).
  - A soft breach emits the same event with level `soft` and one audit line (outcome `ok`) and refuses
    nothing. A continuous quantity (the write window, the disk usage) reports a rise to soft or to hard once, and
    again after it has fallen back below the soft threshold, so a status poll cannot flood the audit log.
  - The disk footprint is observed by the daemon's disk monitor every 60 seconds for each active session whose
    budgets set `diskMb` (`src/budgets/disk-monitor.ts`, bound in `src/daemon/budget-wiring.ts`); a `status` poll is
    not what drives it. An observation is a walk of the workspace and checkpoint trees; a tick waits at most 60 seconds
    for the walk and logs a longer one, whose result still reaches the gate when it finishes. A session whose walk is
    still running is skipped. The write refusal reads the last completed observation, stale by at most one interval
    plus the duration of one walk.
  - Forecast: when the observations of the last ten minutes (at least 30 seconds apart) trend upward and would
    reach `diskMb` within 15 minutes at the observed rate, one `realm.budget.forecast` event and one audit line (tool
    `budget.forecast.diskMb`, outcome `ok`) are emitted before the limit is crossed, once per rise: the forecast is
    re-armed when the trend stops. A forecast refuses nothing (`src/budgets/forecast.ts`).
  - `cpu`, `memoryMb` and `pids` tighten the container limits of the hardening profile when a sandbox is
    created: the daemon asks the driver for the cpu and memory through the OpenShell create, the driver applies them
    to the container and records them as the container label `io.realm.resources`, and the hardening verifier holds
    the container to that label (the profile's limits when there is none) and, in the daemon, to the policy's
    values. A container whose limits drift from its label, or whose label asks for more than the profile, fails
    its `pids-limit`, `memory-limit` or `cpu-limit` property. OpenShell's create has no pids field, so a `pids`
    budget also needs the driver's `REALM_DRIVER_PIDS_LIMIT` set to the same value; with the two unequal the
    daemon's check refuses the sandbox (`OPENSHELL_START_FAILED`, property `pids-limit`). A budget applies to
    sandboxes created after the policy change: an adopted sandbox keeps the limits it was created with.
  - A session can only tighten: `resolveSessionBudgets` (`src/core/budgets.ts`) takes the policy's budgets and what
    a session asks for, and a session value above the policy's for the same dimension is refused with
    `BUDGET_EXCEEDED` when the session's handle is built (`createRealmHandle`, `src/realm/compose.ts`). Where the
    policy sets no value for a dimension, a session may set one. A running session is tightened through the
    `session-budgets` control method (`src/daemon/session-budgets.ts`; frame `{ selection }` to read the budgets in
    force, `{ selection, budgets: { ... } }` to tighten them): it takes only the runtime dimensions `diskMb`,
    `execWallMs` and `writeBytesPerMin` (`cpu`, `memoryMb` and `pids` are container limits fixed when the sandbox
    was created, and are `SCHEMA_INVALID` there), refuses a value above the one in force with `BUDGET_EXCEEDED` and a
    value out of range with `SCHEMA_INVALID`, writes one audit line (tool `session-budgets.tighten`) and re-judges
    the last disk observation against the new limit. A tightening lasts as long as the session's handle in that
    daemon: it is not written to the policy file and does not survive a daemon restart. The driver likewise accepts a create request
    whose cpu or memory is at or under the profile's and refuses one above it (`SCHEMA_INVALID`, check
    `create.resources`).
- **Enforced by:** `createBudgetGate` (`src/budgets/gate.ts`: the write window, the exec wall clock, the disk
  observation and forecast, and tightening), `admitSnapshotBytes` and `snapshotAdmissionFor`
  (`src/budgets/snapshot-admission.ts`: the snapshot admission every snapshot path calls through the checkpoint
  library's `admit` seam), `createBudgetReporter` (`src/budgets/report.ts`: the audit line, the event and the log line),
  `writeWorkspaceFile` (`src/tools/workspace.ts`), `ToolDispatcher` (`src/tools/dispatch.ts`: exec and
  checkpoint), `containerResourcesOf` (`src/runtime/budget-resources.ts`), `SessionExecution`
  (`src/runtime/session-execution.ts`), `resolveResources` (`src/runtime/driver/compute-driver-create.ts`) and
  `verifyInspect` (`src/runtime/hardening.ts`).

## `confinement`

- **Type:** `object` with the optional members `overlayPath`, `graphPath`, `parityPath` and `requireBindingReceipt`, and no other key (the
  `confinement` property of `src/core/policy.schema.json`; `ConfinementPolicy` and the optional `Policy.confinement`
  in `src/contract/validate.ts`). Realm 20, E4 and E10.
  - `overlayPath`: `string`, the absolute path of an overlay file derived from a confinement graph.
  - `graphPath`: `string`, the absolute path of that confinement graph. When set, the loader refuses
    (`POLICY_DENIED`) an overlay whose `graphDigest` is not the digest of this graph.
  - `parityPath`: `string`, the absolute path of an environment-parity inventory (below). When set, the comparison
    also holds every grant left in force to it.
  - `requireBindingReceipt`: `boolean`, default off (absent is false). When `true`, a phase switch (`egress-phase` with
    a phase; reading the phase never needs one) must also present a binding receipt, as `realm preflight` issues it
    (`realm confinement phase --to <phase> --receipt <receipt file>`, the frame member `bindingReceipt`), on top of the
    lease fence and the capability token. The daemon verifies it as every phase seam does
    (`src/daemon/switch-receipt.ts`): signed by the daemon's anchor key, naming this workspace and session, carrying its host's
    check set, inside its window with the 30 s leeway, naming the session's binding instance as it is now (a down and up, a
    reap, a reset recreate or a lease fence since issuance supersedes it), recorded in the daemon's own issuance register
    (a receipt the issuer has no record of is refused, and one older than its ttl plus the leeway on the monotonic clock
    is expired whatever the wall clock reads), and the session active. A switch with no
    receipt, or a refused one, is `POLICY_DENIED` after the fence ran, and the refusal is a `control.egress-phase` audit
    line with that outcome; an accepted switch's admission line carries the receipt's digest as its `sha256`. A
    same-user process that can read the daemon's key file can still mint a receipt (the signature raises the credential
    from a recomputable digest to a value only the key's holder makes; it is not containment).
- **Default:** absent. No overlay is merged, and egress, workspace roots, shell and capabilities are the policy
  file's own.
- **Effect:** the overlay is a separate file, never written by Realm and never an edit of the policy file.
  `loadPolicyFile` reads it, requires it to lie outside the workspace roots (as the policy file must), binds it to
  what it claims to be derived from, checks it with `compare`, and merges it with `applyConfinementOverlay`. The
  binding refuses (`POLICY_DENIED`) an overlay whose `inventoryDigest` is not the digest of the grant inventory of
  the policy file as it reads now (the overlay was derived against another policy, so re-derive it), and, with
  `graphPath`, one whose `graphDigest` is not that graph's. `graphPath` and `parityPath` are read like the overlay
  (absolute, outside the workspace roots). The merge only intersects:
  - `egressAllow`: the policy's own rules that the overlay's initial phase names;
  - `workspaceRoots`: the overlay's paths that lie inside a policy root;
  - `shellEnabled`: the policy's value, and the overlay's capabilities carry `exec.shell`;
  - `capabilityTokens`: the policy's, plus a `ceiling` (never read from the file) that `profileFor` applies to
    every host's profile;
  - `confinement.resolved` (never read from the file): the phase contracts and edges the daemon switches over.

  A configured overlay that is absent or unreadable fails the load with `POLICY_DENIED`, a malformed one with
  `SCHEMA_INVALID`, and one that widens any grant of the policy with `POLICY_DENIED`: the confinement is never
  silently off. Changing the policy after the overlay was derived can make the overlay widen a grant that the
  policy no longer holds; the load then refuses until the overlay is derived again.

### The confinement graph

A small versioned JSON document (`parseConfinementGraph`, `src/core/confinement-graph.ts`); every object is closed,
and anything else is `SCHEMA_INVALID`:

```json
{
  "version": 1,
  "initial": "build",
  "phases": [
    {
      "id": "build",
      "justification": "install dependencies from the npm registry",
      "needs": {
        "hosts": [{ "host": "registry.npmjs.org", "port": 443 }],
        "paths": ["/work/project"],
        "tools": ["fs.read", "fs.write", "exec.argv"],
        "brokers": ["npm"]
      }
    },
    { "id": "test", "needs": { "paths": ["/work/project/test"], "tools": ["fs.read", "exec.argv"], "brokers": [] } }
  ],
  "edges": [{ "from": "build", "to": "test" }]
}
```

- A phase id is `^[a-z0-9][a-z0-9._-]{0,62}$`. There are at most 64 phases, 512 edges and 64 hosts and paths per phase.
- `needs.hosts` is the phase's egress contract: exact `host:port` destinations validated by `validateEgressAllow` (the
  egress seam), so wildcards, IPv6, private ranges and `localhost` are refused. A phase with hosts needs a non-empty
  `justification` of at most 256 printable characters.
- `needs.paths` are absolute, normalised directories with no trailing slash. `needs.tools` are host capability names,
  one of `daemon.attach`, `exec.argv`, `exec.shell`, `fs.destructive`, `fs.list`, `fs.read`, `fs.write`,
  `knowledge.read` and `realm.heal` (`daemon.attach` is always kept when the policy grants it).
- `needs.brokers` (optional) are the ids of the brokered capabilities the phase may use (the policy `brokers` ids, and
  `git` for `gitCredentials`).
- `paths`, `tools` and `brokers` also scope the phase itself (see "Per-phase scopes" below): a non-empty `paths` or
  `tools` limits the phase to those while it is in force, an empty or absent one keeps the session-wide list, and
  `brokers` limits the phase to the listed ids when present (an empty list means no broker) and keeps every broker when absent.
- `edges` order the phases. The graph must be acyclic, every phase must be reachable from `initial`, and `initial`
  (the one source phase when omitted) has no incoming edge. Phases and edges are normalised, so the same graph in any
  order gives the same overlay.

### Deriving and comparing (`src/core/confinement-derive.ts`)

Other lanes consume this API; it is deliberately small.

- `inventoryOf(policy)` returns the grant inventory of a policy: `{ source: "in-repo-derived", grants }`, each grant
  `{ id, kind }` with ids `egress:<host>:<port>`, `workspace-root:<path>`, `capability:<host or *>:<capability>`
  (`*` is every host without an entry in `capabilityTokens.profiles`), `shell:enabled` and `credential:<pattern>`,
  sorted by id. Without a `confinement.parityPath` the source is `in-repo-derived` and every report states
  `external baseline not yet consumed`: the comparison is against the policy the overlay was derived from.
- The environment-parity inventory (`src/core/confinement-parity.ts`) is the document that declares which grants an
  environment may hold at all, independently of the policy file and the graph: `{"kind":
  "realm-env-parity-inventory", "version": 1, "grants": [<grant ids>], "digest": "sha256:<hex>"}`, the digest being
  `confinementDigest` over the sorted, unique ids. The parser is closed and fails with `SCHEMA_INVALID` on any other
  member, a repeated grant or a digest that does not recompute. With it, `compare(overlay, inventory, parity)` also
  marks `WIDENED` every grant left in force (the base policy's own included) that the inventory does not admit
  (a root inside an admitted root is a narrowing, not a widening), and the report states
  `environment-parity inventory consumed`; so a grant that the policy and the overlay both over-grant fails the load
  and `derive` instead of passing as reproduced. The external programme's own inventory is not available to this
  repository: the document is the format this build consumes, and what lists the grants is the operator's.
  A retirement proof for the manual policy (the proof that the overlay may replace it) is not implemented.
- `derive(graph, basePolicy)` returns `{ ok, overlay, trace, comparison }`. The base is only read. A grant that
  a phase asks for and the base does not hold (an egress rule, a path outside every root, `exec.shell` while
  `shellEnabled` is false) is refused with `POLICY_DENIED`, named in the trace with its phases, and left out of the
  overlay, so the overlay is always a subset of the base; `ok` is then false. The trace has one entry per requested
  grant (`granted` with the base grants that cover it, or `refused`) and is sorted by grant id.
- The inventory also carries `brokers` (the sorted ids of the policy's brokered capabilities, `git` for `gitCredentials`)
  when the policy declares any. They are no grants of the inventory and are not in `inventoryDigest`, so an overlay derived
  before per-phase scoping still loads; they bound what a phase's `brokers` scope may name.
- `compare(overlay, inventory)` returns, per grant, `reproduced`, `tightened` or `WIDENED`, with counts and `ok`
  (false on any `WIDENED`). A base grant the overlay keeps is reproduced, one it drops or narrows is tightened, and
  a grant the overlay holds that the base does not is `WIDENED` (a path inside a base root is a narrowing of that
  root, not a widening). A phase scope that widens is `WIDENED` too, whatever produced the overlay: a phase path outside
  every overlay root (`workspace-root:<path>`), a phase tool outside the overlay's capabilities (`capability:*:<tool>`) and a
  phase broker the base policy does not declare (`broker:<id>`). Any `WIDENED` grant fails closed: the CLI exits 1 and the
  policy load refuses.
- `applyConfinementOverlay(policy, overlay, parity?)` is the merge described above; it throws `POLICY_DENIED` when
  `compare` is not ok.

`realm confinement derive --graph <file> [--json]` prints the overlay, the trace and the comparison, writes
nothing, and exits 1 on any refused or `WIDENED` grant, and for a graph that is malformed (`SCHEMA_INVALID`). The
output is deterministic: the same graph and policy give the same bytes. Save the overlay (the `overlay` member of
the `--json` output, for example `realm confinement derive --graph graph.json --json | jq .overlay > overlay.json`)
outside the workspace roots and name it in `confinement.overlayPath`. The `realm doctor` item `confinement` (before
`host-plugins`) reports the overlay's state: pass with the reproduced and tightened counts, fail when it is
unreadable, malformed, derived against a different policy or another graph than the ones named, widens a grant
(of the policy or of the parity inventory), or sits beside `capabilityTokens.mode` other than `enforce`.

### Per-phase egress contracts (`src/runtime/egress-contract.ts`)

Each phase's `needs.hosts` is its egress contract. With an overlay, the session starts in `initial`, and the daemon
applies the contract of the phase in force as the effective egress rules: the sandbox network policy of each
sandbox create is rendered from it (`egressAllowSource` of `SessionExecution`, through `renderNetworkPolicies`), and
a connection class the contract does not name is refused with `EGRESS_DENIED` (`PhaseEgressContracts.decide`; the git
credential broker asks it for `host:443`). A phase with no hosts admits nothing. Host capability requests for `net.egress` (`resolveCapabilities`, `src/host/capabilities.ts`) are evaluated against the merged policy's `egressAllow`, which is the initial phase's contract.

`realm confinement phase [--workspace <absolute path>] [--to <phase>]` (control method `egress-phase`) prints the
phase in force, or switches to a successor of it along an edge. A switch writes an audit pair
(`egress.phase.begin` then `egress.phase.end`, one correlation id, path `<from>-><to>`) before the contract is
swapped in one step, so a failed audit write leaves the previous contract in force; the previous phase's hosts are
denied from then on in the daemon's own decisions (the credential broker), but not in a sandbox that is already running
(see the limit below). Going back, skipping ahead and an unknown phase are refused with `POLICY_DENIED`, and the
refusal is audited as the same pair. A request for the phase already in force changes nothing. A policy with no
overlay has no phases: `egress-phase` is refused with `POLICY_DENIED` and egress behaves as before.

A running sandbox is held to the session's egress ceiling (`egressAllow` plus the live break-glass egress grants). One
created with a destination outside it (a grant that ended, or a policy tightened before a daemon restart) is stopped at
its next health probe (removed with its sandbox if the stop fails), is refused on re-attach, and is replaced by the next create. A sandbox whose written policy document cannot be read or does not parse is stopped and refused the same way; while the document stays unreadable, the next create is refused with `SCHEMA_INVALID`. A create also replaces a labelled
sandbox that was built from different rules.

Limit: OpenShell 0.1.5 has no verb that Realm uses to change the network policy of a running sandbox (OQ-P4-10:
egress is fixed at create, and live `openshell policy set` is a separate owner decision). A switch therefore governs
the daemon's own egress decisions at once and the policy of the next sandbox create; it does not rewrite a running
sandbox's policy. Every `egress-phase` reply therefore carries `sandboxPhase` (the phase the sandbox's network policy was
rendered from at its create, `null` when no sandbox was rendered from these contracts) and `appliedToSandbox` (true only
when `sandboxPhase` is the phase in force). After a switch `appliedToSandbox` is false until the sandbox is recreated
(`realm down`, then `realm up`, which renders the phase in force): the running sandbox still carries the earlier phase's
network rules, so its hosts stay reachable and a later phase's new hosts stay blocked. The confinement proof reports
its `egress` check as `unproven` (`phase-not-applied-to-sandbox`) while that holds.

The phase in force and the rendered phase are persisted per session, atomically, as
`<state dir>/egress-phase/<session id>.json` (mode 0600 in a 0700 directory) before a switch takes effect (a write that
fails leaves the previous phase in force and ends the audit pair with the failure), and are read back when the session
is rebuilt, so a daemon restart, an adoption or a down and up does not return the session to `initial`. The phase is
hash-chained with the switch audit (`src/runtime/egress-phase-store.ts`): each switch makes a new link (`seq`, `prev`, and a
canonical `digest` over the session, phase, `seq` and `prev`), and the `egress.phase.end` result line of the switch carries
that digest as its `sha256`. A record above `seq` 0 is read back only when the session's audit chain verifies and holds that
line, so a hand-edited file, an older link put back, or a switch the audit never saw is refused; a record at `seq` 0 must name
the graph's initial phase. A record that is unreadable, belongs to another session, names a phase the overlay no longer has,
fails these checks, or is in the earlier unchained format (version 1) is `SCHEMA_INVALID` and the session does not start;
remove the file (daemon stopped) to start the session in `initial` again. A crash between persisting the link and writing its
audit line leaves a record the chain does not anchor, and is refused the same way. `realm status` shows the phase in force
(`egressPhase`: `phase`, `sandboxPhase`, `appliedToSandbox`) for a session with an overlay, and `realm drift` shows it
beside the drift report (a text line, and an `egressPhase` member of `--json`; it shows `unreadable`, and no phase, for a
record the audit chain does not anchor).

### Per-phase scopes: paths, tools and brokers (Realm 20, E4, FF-C-5)

Egress is not the only dimension a phase narrows. An overlay phase may also carry `paths` (absolute directories),
`tools` (host capabilities) and `brokers` (brokered capability ids); a member that is present limits the dimension to
exactly its entries while the phase is in force (an empty list admits nothing), and an absent member leaves the
session-wide list the merge already narrowed. `derive` writes a member for each dimension the graph phase declares
(`paths` and `tools` when non-empty, `brokers` when declared at all), keeps only what the base admits (the rest is
refused in the trace), and keeps `daemon.attach` in a scoped `tools` list when the ceiling has it, so a host can always
attach and retry. Each scope can only narrow: the overlay parser refuses (`SCHEMA_INVALID`) a phase path outside the
overlay's `workspaceRoots` and a phase tool outside its `capabilities`, and `compare` marks a widening `WIDENED` (above).

A switch applies the new phase's scopes at the same time as its egress contract, because they are held by the one persisted,
audited, hash-chained phase (`PhaseEgressContracts.scope()`), through the admission seams that already exist, with no new
enforcement point:

- `tools`: the capability gate refuses a call whose capability the phase does not list, `POLICY_DENIED`, even when the host's
  token carries it. The phase is read on every check, so a switch applies to the next call. A call that needs no capability
  (`status`) is unaffected.
- `brokers`: the broker refuses a capability id the phase does not list, `POLICY_DENIED`, after the admission line and
  before the host and egress checks resolve anything, so no credential is resolved.
- `paths`: the workspace file handlers (`read`, `list`, `write`, `edit`) canonicalise the target (symlinks resolved, a file the
  call would create judged by where it would land) and refuse one outside the real path of every phase path with
  `POLICY_DENIED`, before any audit line. A phase path that does not exist admits nothing.
- `paths` and `git`: when the scope does not cover the workspace root, `status`, `checkout` and `pull` act on the whole
  tree and are refused `POLICY_DENIED`. `diff` shows only the admitted changed files, and `add` and `commit` refuse the
  whole call if any file they would record is outside the scope. A path with pathspec magic is `SCHEMA_INVALID`.
  `log`, `branch_list`, `branch_create`, `fetch` and `push` are not path-scoped.
- `paths` and `kb_search`: files outside the scope are neither searched nor reported.

Known limit: `paths` scope the file tools, `git` and `kb_search` only. An `exec` or `run_code` call acts on the sandbox as a
whole, so it is held back by the phase's `tools` list (`exec.argv`, `exec.shell`, `fs.write`), not by `paths`; a
path scope is not containment against a process the phase may start. As with egress, the scopes govern the daemon's own
decisions; a sandbox that is already running keeps its create-time network policy (see above).

`realm status` and the `egress-phase` reply show the phase's scope (a `scope` member of `egressPhase`, and of the reply) only
when it scopes a dimension, and `realm drift` shows a `phase scope` line and the same member of its `egressPhase`, read from
the policy's merged overlay (`unreadable` when the policy does not load).

#### Phase retirement receipt

When a switch leaves a phase and the phase is persisted, the daemon issues a self-verifying receipt of the phase it left
(`src/core/phase-retirement.ts`, contract `realm-phase-retirement` version 1) as the `retirement` member of the switch reply:
the session, the retired phase and the phase entered, `seq` and `prevLink`, the `anchor`, and `dimensions` (sorted: `egress`
always, and `paths`, `tools` and `brokers` when the retired phase scoped them, each with its entry count and the digest of its
sorted entries). The `anchor` is the digest of the new link of the phase chain, which the `egress.phase.end` result line of the
same switch carries as its `sha256`, and `digest` is the canonical digest over every other member.

`realm confinement verify <receipt file> [--offline]` accepts it only when its shape and digest hold (`malformed`,
`digest-mismatch`), the anchor is the link digest of the entered phase, `seq` and `prevLink` (`link-mismatch`), and the
session's audit chain verifies and holds the `egress.phase.end` line with that anchor (`unanchored:<verdict>`); `--offline`
skips the last check and says so (`anchor: "skipped"`). The file may be the bare receipt or the whole switch reply. Exit 0 only
when accepted. The digest alone proves the body is unchanged since it was built, not that the switch happened; the chain
anchor does, with the audit chain's own residual limit (a same-user process that can rewrite the chain whole).

An overlay is refused (`POLICY_DENIED`, and a `fail` for the `confinement` doctor item) when `capabilityTokens.mode` is
not `enforce`: its capability ceiling is applied only by the capability gate, which does not exist with tokens off.
The overlay's `workspaceRoots` and the policy's roots are compared as real paths (`realpath`, as a workspace bind
resolves them), so an overlay root that is a symlink leading outside every base root is a widening and is refused.

## `leases`

- **Type:** object with the members `mode`, `ttlMs`, `heartbeatMs`, `wedgeAfterMs` and the optional `maxLifeMs` and `hostAcquire`, and no other key
  (the `leases` property of `src/core/policy.schema.json`; `LeasePolicy` and the optional `Policy.leases`
  in `src/contract/validate.ts`; read it through `leasePolicyOf`, `src/core/lease-contract.ts`). A loaded
  policy always has it.
- **Default:** `{ "mode": "enforce", "ttlMs": 30000, "heartbeatMs": 10000, "wedgeAfterMs": 60000 }`. A policy
  with no `leases` key, a missing policy file and an object with only some members all load with the defaults
  of the members they leave out.
- **Members:**
  - `mode`: `enforce` (default) or `off`. `off` disables the fence, the `lease` control method and the wedge
    detector, adds no `lease` member to status, and `realm doctor` reports the item as off.
  - `ttlMs` (1000 to 3600000): how long a lease lives without a heartbeat.
  - `heartbeatMs` (100 to 600000): the cadence a driver is told to renew at. It is advice carried in the
    grant, not a timer the daemon runs.
  - `wedgeAfterMs` (1000 to 86400000): how overdue a heartbeat may be before the wedge detector probes the
    runner.
  - `maxLifeMs` (1000 to 604800000, no schema default; absent means four hours): the longest a lease lives from its
    acquire however often it is renewed. A `renew` at or past it is `LEASE_STALE_TOKEN` and the next acquire takes the
    session, so a holder that heartbeats forever, or an acquire no host releases, cannot lock the session out for good.
  - `hostAcquire` (boolean, no schema default; absent means false): when true, the stdio hosts and the Omp plugin take the
    session's lease after their `up`, heartbeat it at `heartbeatMs`, present its fencing token on mutating calls and release it at
    shutdown. A host that finds the lease held by another driver stays attached read-only (mutating calls refused `LEASE_HELD`)
    until it frees. A policy that leaves it out changes no host (`docs/leases.md`, "Hosts that take the lease").
  - The loader also requires `heartbeatMs < ttlMs <= wedgeAfterMs`, and `ttlMs <= maxLifeMs` when `maxLifeMs` is given
    (`assertLeaseBounds`, `src/core/policy.ts`): a driver must be able to renew before its lease expires, the wedge bound
    is not shorter than the lease, and a lease may live at least one ttl.
    A policy that breaks the order fails with `SCHEMA_INVALID` naming `/leases`, never a value.
- **Effect:** with `enforce`, one driver at a time holds the lease of a session and a mutating call for a leased
  session runs only under the holder's current fencing token. A session that was never leased is unaffected. The
  daemon also probes sessions whose lease heartbeat is overdue and reaps the wedged ones. See `docs/leases.md`.
- **Enforced by:** `LeaseStore` (`src/session/lease.ts`: the persisted counter and lease), `decideFence`
  (`src/core/lease-contract.ts`: the one fence decision), `createLeaseService` (`src/daemon/lease-service.ts`: the
  guard, the `lease` control method and the wedge detector), the daemon's `tool` and `rollback-execute` cases
  (`src/daemon/daemon.ts`), the fence and token check of `egress-phase` (a switch), `snapshot-boundary` and
  `verify-clean` (`src/daemon/control-fence.ts`, with the binding receipt a switch presents when `confinement.requireBindingReceipt` is set, `src/daemon/switch-receipt.ts`), the git credential broker's fence gate (`src/daemon/git-broker.ts`, wired in
  `src/realm/compose.ts`), and the `session-leases` item of `realm doctor` (`src/doctor/lease-check.ts`).

## `health`

- **Type:** `object` with the members `windowMs`, `burnThreshold`, `targets` and `heal`, and no other key
  (the `health` property of `src/core/policy.schema.json`; `HealthPolicy` and the optional `Policy.health`
  in `src/contract/validate.ts`). A loaded policy always has it, because the schema fills the default. It sets the service level objectives of the sandbox health monitor
  (Realm 20 E12, `docs/health-slos.md`).
  - `windowMs`: `integer`, minimum 60000, maximum 86400000. The rolling window the indicators are judged
    over.
  - `burnThreshold`: `number`, above 1 and at most 1000. The burn rate at which a missed target is a
    `burning` verdict instead of `degraded`.
  - `targets`: an object with the members below, and no other key.
    - `statusP95Ms`: `integer`, 1 to 60000. A 95th percentile status reply may take this long.
    - `execSuccessRatio`: `number`, 0 to 1. The least share of `exec` and `run_code` calls that must not
      fail for a service reason.
    - `probeSuccessRatio`: `number`, 0 to 1. The least share of runner liveness probes that must succeed.
    - `maxRecoveries`: `integer`, 0 to 1000. The most revive, reconcile and refresh recoveries one
      session may need in the window.
    - `startP95Ms`: `integer`, 1 to 3600000. A 95th percentile start (an `up` that takes the session to
      `active`) may take this long.
    - `maxWedges`: `integer`, 0 to 1000. The most wedge fences (a session whose driver stopped
      heartbeating while its runner stopped answering) one session may suffer in the window.
    - `brokerSuccessRatio`: `number`, 0 to 1. The least share of brokered credential requests that policy
      admitted and that the credential source then answered.
  - `heal`: an object with the members below, and no other key.
    - `enabled`: `boolean`. Whether a sustained burn may run the existing bounded heal loop.
    - `sustainedEvaluations`: `integer`, 1 to 1000. How many consecutive `burning` evaluations count as
      sustained.
    - `maxAttemptsPerWindow`: `integer`, 1 to 100. The most heal attempts per session in one window.
    - `cooldownMs`: `integer`, 1000 to 86400000. The quiet time after each attempt.
- **Default:** `{ "windowMs": 3600000, "burnThreshold": 2, "targets": { "statusP95Ms": 2000,
  "execSuccessRatio": 0.99, "probeSuccessRatio": 0.99, "maxRecoveries": 3, "startP95Ms": 60000, "maxWedges": 1,
  "brokerSuccessRatio": 0.99 }, "heal": { "enabled": false,
  "sustainedEvaluations": 3, "maxAttemptsPerWindow": 2, "cooldownMs": 600000 } }`. A policy with no `health`
  key, a missing policy file and an object with only some members all load with the defaults of the members they
  leave out, so every existing policy keeps judging by these targets. Self-healing is off by default: a burn is
  reported and never repaired until the policy says `heal.enabled: true`.
- **Effect:** the daemon judges every session each 30 seconds against these targets and reports the
  verdict (`healthy`, `degraded` or `burning`) in the `status` reply, in `realm metrics`
  (`sessionHealth`) and in the daemon log. With `heal.enabled`, a burn that lasts for
  `sustainedEvaluations` consecutive evaluations runs the same bounded loop as `realm heal`, for a
  session that is bound, at most `maxAttemptsPerWindow` times per window and `cooldownMs` apart. Each
  attempt writes an audit pair (tool `health.heal`) before the loop runs, and an attempt that cannot
  be audited is not made. The loop uses only its existing repairs: it never changes the policy file
  or the workspace, and never runs for a workspace that is not bound. See `docs/health-slos.md` for the
  indicator definitions.
- **Not enforcement:** the monitor reads indicators and may call the heal loop. It refuses nothing,
  changes no tool admission, and is not containment.

## `warmPool`

- **Type:** `object` with the members `size` and `maxAgeMs`, and no other key (the `warmPool` property of
  `src/core/policy.schema.json`; `WarmPoolPolicy` and the optional `Policy.warmPool` in
  `src/contract/validate.ts`). A loaded policy always has it, because the schema fills the default.
  - `size`: `integer`, minimum 0, maximum 10. The number of warm sandbox slots the daemon keeps ready.
    0 is off. The maximum is the daemon's session cap (`MAX_CONCURRENT_SESSIONS`, 10) as it stands; the
    key can lower the pool, it cannot raise the cap, and a value above the cap's current maximum is refused
    by the schema. Raising the cap itself is an owner decision and is not a policy key.
  - `maxAgeMs`: `integer`, minimum 1000, maximum 3600000. How long a slot's readiness evidence stays
    valid. An older slot is never kept; the daemon rotates it out and fills a fresh one.
- **Default:** `{ "size": 0, "maxAgeMs": 300000 }`. Off. A policy with no `warmPool` key, a missing policy
  file and an object with only `maxAgeMs` all load with `size` 0, so a daemon started on an existing
  policy keeps no pool.
- **Effect:** with `size` above 0 the daemon probes the container platform in the background and records
  up to `size` warm slots (`<stateDir>/warm/w<12 hex>.json`, mode 0600) while the daemon's one admission
  ledger has free capacity. Warm and bound sandboxes share that ledger, so together they never exceed
  the session cap. A new session's `up` consumes no slot and probes the platform itself on every bind.
  A bound request that meets the cap evicts a warm slot before it is refused, and there is no wait queue.
  With `size` 0 a pool that holds no slot evicts and fills nothing without reading `<stateDir>/warm`,
  but the listing the admission ledger counts always reads it: a slot file any process writes there counts
  against the cap, and an unreadable warm directory fails the admission closed (the startup adopt also
  reads it, so it fails the start too; `docs/warm-pool.md`). Slots beyond `size` are removed at start and at the
  next replenishment; until one of those runs, the pool can list, and the ledger count, more than `size` slots
  (for example after an extra file appears in the directory). A slot dated ahead of the clock by more than 30 s is
  expired; one within 30 s counts as age 0, so a kept slot's evidence can be up to `maxAgeMs` plus 30 s
  old. See `docs/warm-pool.md` for what a slot is and the limits of the design.
- **What it does not do:** a slot holds no container, no workspace and no token. It does not make
  `up` faster by pre-creating a sandbox, because the compute driver binds a sandbox's workspace at
  create and no driver verb rebinds a workspace into an existing container.
- **Enforced by:** `WarmPool` (`src/session/warm-pool.ts`), `createDaemonWarmPool`
  (`src/daemon/warm-pool-host.ts`) and the `evictWarm` hook of `AdmissionLedger`
  (`src/daemon/admission.ts`). `realm doctor` reports the pool in the `warm-pool` item (last), which warns
  and never fails.

### The confinement proof (`src/core/confinement-proof.ts`, `src/daemon/confinement-proof.ts`)

`realm confinement prove [--workspace <absolute path>] [--json]` (control method `confinement-proof`) returns, at
request time, a self-verifying CONFINEMENT PROOF of the workspace's session (Realm 20, E16). The daemon owns the
evidence, so the daemon answers; the CLI verifies the reply before it prints it. The document carries the effective
policy digest (the daemon's policy with the live break-glass grants added), the image digest, the overlay comparison,
the egress rules in force, the live break-glass grants, five checks and a canonical content digest (the binding
receipt's style: a recomputable self-consistency check, not an issuance proof).

| Check | Passes when | Otherwise |
| --- | --- | --- |
| `comparison` | no overlay is configured, or `compare()` finds every overlay grant reproduced or tightened | `fail`: a grant is `WIDENED` or the overlay cannot be read; `unproven`: the policy file cannot be read now |
| `egress` | every rule in force (the current phase contract plus any live break-glass egress grant) is one of the policy file's own egress grants or a live grant | `fail`: a rule in force is outside the policy; `unproven`: no live session, or the policy file cannot be read |
| `sandbox` | the existing hardening verifier (the adoption verdict, `verdictOf` over the libpod inspect: rootless, not privileged, seccomp profile, capability drop, image digest, mounts) accepts the live container | `fail`: the verifier names the failed property; `unproven`: no daemon, no session, the session is not active, no container, or the inspect cannot be read |
| `image` | the configured image is digest-pinned and the verified container runs it | `fail`: not digest-pinned; `unproven`: the sandbox is not verified, or the image is unknown |
| `break-glass` | every live grant is inside the ceiling of the feature that is on (none live passes) | `fail`: a live grant is outside the ceiling; `unproven`: no daemon |

The verdict is `PASS` only when every check passes, `FAIL` when any fails, and `UNPROVEN` otherwise: an item that
cannot be verified is reported `unproven` and never silently passes, and a disconnected or inactive session yields a
proof whose `sandbox` check is `unproven`. With no daemon the CLI builds the proof from the policy file alone and every
live item is `unproven`. The exit status is 0 only for `PASS`. `realm confinement prove --verify <proof file>`
verifies a saved proof offline (`verifyConfinementProof`): it recomputes the digest and refuses a tampered document
(`digest-mismatch`), a document that is not a version 1 proof (`malformed`) and one whose verdict or details disagree
with its checks (`inconsistent`). The digest is not a signature: a party that recomputes it can forge a document, so a
proof states what Realm found, not who issued it.

## `breakGlass`

- **Type:** `object` with the optional members `enabled`, `maxTtlSeconds` and `ceiling`, and no other key (the
  `breakGlass` property of `src/core/policy.schema.json`; `BreakGlassPolicy` and the optional `Policy.breakGlass`
  in `src/contract/validate.ts`). Realm 20, E20.
  - `enabled`: `boolean`, default `false`.
  - `maxTtlSeconds`: integer from 1 to 86400, default `3600`: the hard maximum lifetime of any grant.
  - `ceiling`: array of at most 64 strings, default `[]`: the only things that may ever be granted. An entry is an
    exact `host:port` (a destination the egress seam admits: an exact DNS name or a public IPv4 literal, no
    wildcard, no private range) or an absolute path with no trailing slash (a requested path must be equal to or
    inside one). A malformed entry fails the policy load with `SCHEMA_INVALID`, even when the feature is off.
- **Default:** absent, which is off. Every request is refused with `POLICY_DENIED`, and nothing is stored.
- **Effect:** a temporary, audited WIDENING of the effective confinement that always expires. The policy file is
  never edited and the confinement overlay is never rewritten: a grant is a record in a separate store,
  `<state dir>/break-glass/<session id>.json` (directory 0700, file 0600, written atomically), and the daemon
  derives the effective rules from the live records on every read.
  - `realm break-glass request --grant <host:port|absolute path> --reason <text> --ttl <seconds>` (control method
    `break-glass`, op `request`) records a PENDING request and prints its id. It widens nothing. It is refused with
    `POLICY_DENIED` when the feature is off, the grant is outside the ceiling, a path does not resolve to a directory
    or covers or lies inside the state directory, the policy file or the overlay file, or the session already holds 16
    pending requests; a malformed grant, reason (one line of printable ASCII, at most 200 characters, redacted
    before it is stored) or lifetime is `SCHEMA_INVALID`. A pending request that is not approved within 15 minutes
    lapses.
  - `realm break-glass approve <request-id> [--ttl <seconds>]` (control method `break-glass-approve`) is the
    owner's decision, a local action on the user-only control socket (directory 0700, socket 0600). It turns the
    pending request into an active grant of the approver's lifetime, else the requested one, capped at
    `maxTtlSeconds`. The grant is checked against the ceiling and the protected paths again and a path is resolved
    again. The method has no capability mapping and is not a dispatcher tool, so no host capability token reaches it
    (`requiredCapability` in `src/capability/admit.ts` maps no name to it), and a frame that carries a `token`
    member is refused with `POLICY_DENIED` before anything else is read. The CLI sends it only from an interactive
    owner at a terminal: `realm break-glass approve` checks that stdin is a TTY before it connects and, when it is not (a
    pipe, a script, an agent's non-interactive shell), prints `POLICY_DENIED` with a note that approve needs an
    interactive terminal, exits 1 and sends nothing; `--token` is a usage error. The TTY check is a guard on the CLI,
    not an authentication: a process that opens the socket itself is still the residual limit below. A request that is
    not pending is refused with
    `POLICY_DENIED`; an unknown id is `SCHEMA_INVALID`.
  - `realm break-glass list`, `status` and `revoke <request-id>` read the records with the status that holds now, the
    settings and counts, and end a pending request or an active grant at once.
  - An egress grant adds its `host:port` to the rules every sandbox create renders and every egress decision reads
    (`PhaseEgressContracts.effective`, the `egressAllowSource` of `SessionExecution`). A path grant adds its path to the
    workspace roots a workspace may bind under (`resolveSelection`, and the handle build of the session); the
    configured workspace root (`workspaceRoot` of the runtime configuration) stays an independent ceiling that a grant
    never lifts.
    A break-glass request names its session by an existing workspace (the session id must be the one that path
    derives) and does not need that workspace to lie under the policy's roots yet, which is what a path grant is for; it
    matters to a session whose workspace lies inside the granted path.
  - Expiry is enforced twice. A timer ends the grant when its time is up, and every use derives the status from the
    clock, so a grant past its expiry is never applied, whether or not the timer has fired late. A daemon restart
    re-arms the timers of the stored grants. When the last grant ends the effective rules are exactly what they were
    before it, because they are computed from the policy and the live records.
  - Every request, approval, revocation and expiry is an audit line pair (`break-glass.<event>.begin` and
    `break-glass.<event>.end`, joined by one correlation id) in the session's audit file. The path field names the
    request id, the grant, the invoking uid (the daemon's own: the only uid the user-only socket admits) and the lifetime;
    the sha256 field is the digest of the stored record, which also carries the time and the reason. The begin line is
    written before the change, so a failed audit write stops it; a failed end line puts the previous state back. A refused
    request or approval is audited as the same pair.
- **Limits:** the pinned OpenShell CLI has no verb to change the network policy of a running sandbox (OQ-P4-10), so an
  egress grant governs the daemon's own egress decisions at once and the policy of the next sandbox create, not a
  running sandbox. A running sandbox created with a grant since ended or revoked is stopped at its next health probe
  and replaced at the next create. A path grant governs which workspaces may be bound, and a session already bound under an expired
  grant keeps its workspace until `realm down`. A process of the same user as the daemon can call the approve method
  on the control socket: the control is that no host capability token and no tool reaches it, not a defence against a
  process that can open the socket (compare `docs/integration/mcp.md`, Q10). The uid in the audit line is not an
  authenticated identity.
- **Enforced by:** `breakGlassConfigOf`, `parseBreakGlassGrant`, `ceilingAllows`, `statusAt` and `widenPolicy`
  (`src/core/break-glass.ts`), `BreakGlass` (`src/daemon/break-glass.ts`), `runBreakGlass` and `runBreakGlassApprove`
  (`src/daemon/break-glass-control.ts`), `BreakGlassStore` (`src/session/break-glass-store.ts`).

## `directoryGrantCeiling`

- **Type:** object with `maxGrantsPerSession` (integer, 1 to 16), `standingAllowed` (boolean) and `maxTtlSeconds`
  (integer, 1 to 2592000), and no other key (`src/core/policy.schema.json`; read through
  `directoryGrantCeilingOf`, `src/core/directory-grants.ts`).
- **Default:** a policy with no key loads under `maxGrantsPerSession` 4, `standingAllowed` false and `maxTtlSeconds`
  86400. A key that is present names all three members; anything else is `SCHEMA_INVALID`. The key bounds directory
  grants and does not switch them on or off.
- **Effect:** bounds what the owner may grant one session beyond its workspace root. The policy file is never edited;
  records live in `<state dir>/grants/<session id>.json` (directory 0700, file 0600, atomic writes).
- **Commands** (each takes `[--workspace <absolute path>]`, default the working directory):
  - `realm grant-dir add --path <absolute dir> --reason <text> [--scope read-only|read-write] [--ttl <seconds> | --standing]`
    grants the directory and everything under it. The default scope is read-only and the default lifetime is the
    session. `--reason` is one line of printable ASCII.
  - `realm grant-dir list` prints the session's records with the status that holds now; `status` prints the ceiling
    and the active and finished counts.
  - `realm grant-dir revoke <grant-id>` ends a grant.

  `add` and `revoke` are refused with `POLICY_DENIED` unless stdin is a terminal. A session cannot request a grant.
  Exit 0, 1 on a refusal (the code on stderr), 2 on a usage error.
- **Lifetimes:** a session grant expires at most `maxTtlSeconds` after granting and is retired by `realm down`. A
  `--ttl` above `maxTtlSeconds` is refused. A `--standing` grant outlives the session and needs `standingAllowed`
  true.
- **What `add` refuses:** a path that is not a directory; `/`; a directory that contains the workspace root; one that
  overlaps the state directory, the policy file, the control socket, the configured `secretRoot` or
  `sandboxStateRoot`, the Muse configuration directory, the agent state directory or the agent bin directory, or
  `/run/user` or `/run/podman`, where service sockets listen; one that overlaps an active grant (revoke that one first); more than
  `maxGrantsPerSession` active grants; and any grant while the policy sets `allowUnrestrictedUnixSockets` to `true`,
  because a muse-ssh session could then dial the daemon socket. `revoke` under that setting needs a single-use proof
  file that `realm grant-dir revoke` writes in the state directory, which a confined session cannot.
  A directory inside the workspace root widens nothing: the file tools give it no `grants/<id8>/` path.
  A grant is pinned to the directory's device and inode: a different directory swapped into the path is not granted.
- **Using a grant:**
  - The file tools and `git` reach it as `grants/<id8>/<path>`, where `<id8>` is the first eight characters of the
    grant id. A write through a read-only grant is `POLICY_DENIED`. So is every `git` operation, reads included, on a
    grant tree that any read-only grant overlaps (host git writes the repository even to read it), and on a grant whose
    `.git` is a file, as in a linked worktree or submodule (its repository lies outside the granted directory). One `git`
    call names one root: mixing grants, or a grant and the workspace, is refused.
  - A sandbox built while the grant is active mounts it at `/grants/<directory name>-<id8>` at the grant's scope.
  - `realm ssh-session` adds it to the confined session's Landlock rules (`docs/integration/muse-ssh.md`).
  - Rollback does not reach a granted directory: a write through a grant captures no pre-image, so a plan stops there.
- **Revocation and expiry:** the tool router stops resolving the prefix at once. A confined session or a sandbox that
  already holds the directory keeps it until it exits or is next built, because Landlock rules are immutable and
  mounts of a live container are not changed.
- **Control methods:** `directory-grants` (`op` `list` or `status`) widens nothing. `directory-grants-admin` (`op`
  `add` or `revoke`) requires the owner key from `<state dir>/grants/owner.key` and refuses a frame that carries a
  capability `token`; it has no capability mapping, is not a tool, and the muse-ssh broker does not forward it.
- **Audit:** every grant, revocation and expiry is a line pair `grant-dir.<grant|revoke|expire>.begin` and `.end`,
  joined by one correlation id; `path` names the grant id, directory, scope, uid and lifetime, and `sha256` is the
  record digest. A tool call routed to a grant carries `root: <grant id>`. The muse-ssh admission line carries
  `grants` (id, path, scope, lifetime kind), `grantsDeduped` (ids not applied, for example inside the workspace root)
  and `grantsUnreadable: true` when the store could not be read, in which case the session gets no grants. An
  unreadable store widens nothing.
- **Residual limits:** the owner key is readable to any process of the same user, a confined muse-ssh session
  included (its rules leave the file system readable). The key and the terminal check do not stop such a process when
  it can also reach the control socket; for a confined session the broker and the unix-socket CONNECT restriction do.
  The uid on a line is not an authenticated identity.
- **Enforced by:** `src/core/directory-grants.ts`, `DirectoryGrants` (`src/daemon/directory-grants.ts`),
  `src/daemon/directory-grants-control.ts`, `src/session/directory-grant-store.ts`, `src/tools/grant-route.ts` and
  `src/cli/grant-dir.ts`.

## `crews`

- **Type:** object with the members `enabled` and `maxMembers`, and no other key (the `crews` property of
  `src/core/policy.schema.json`; `CrewsPolicy` and the optional `Policy.crews` in `src/contract/validate.ts`; read
  it through `crewsPolicyOf`, `src/core/crew-contract.ts`).
- **Default:** none. A policy with no `crews` key loads without one and crews are off, exactly as before the key
  existed. An object that names only some members loads with the defaults of the members it leaves out
  (`enabled` false, `maxMembers` 3).
- **Members:**
  - `enabled`: `boolean`, default `false`. `true` allows `realm crew create` and `realm crew handoff`. `status`,
    `dissolve` and `verify` work either way, so a crew that was created can always be inspected and ended.
  - `maxMembers`: `integer`, 2 to 10, default 3. The most members one crew may have. The maximum equals the
    daemon's 10-sandbox cap: a crew's member sandboxes count against that one cap (the admission ledger), so this
    key can lower a crew and can never raise the cap.
- **Effect:** with `enabled` true and the `leases` policy in `enforce` mode (crews need the fence; a crew request
  is refused while `leases.mode` is `off`), an ordered set of members, each bound to its own sandbox, passes work
  along a pipeline by handoff. See `docs/crews.md`.
- **Enforced by:** `createCrewService` (`src/session/crew.ts`), `CrewStore` (`src/session/crew-store.ts`), the
  daemon's `crew` control method (`src/daemon/crew-host.ts`) and `realm crew` (`src/cli/crew.ts`).

## What is not a policy key

These look budget-like but are fixed constants, not policy keys (there is no
schema entry, no default to override, and no per-project opt-in). The
dispatcher states this explicitly for the call bound: "It is a constant, not
a policy key (D-101)" (`TOOL_CALL_TIMEOUT_MS`, `src/tools/dispatch.ts`).

| Name | Value / site | Scope (not per-project policy) |
| --- | --- | --- |
| `TOOL_CALL_TIMEOUT_MS` | `30_000` (`src/tools/dispatch.ts`) | Bounds one awaited tool call: the `exec` sandbox run (`ToolDispatcher.#exec`) and the `retry` create (`ToolDispatcher.#retry`). Expiry maps to `TOOL_TIMEOUT`. For an `exec`, the process tree is ended inside the sandbox by the watchdog of `src/runtime/exec-watchdog.ts` shortly after the reply (dead about 3 s after it in the Phase 39 live run); the client kill alone does not end it. |
| `WATCHDOG_MARGIN_MS` | `500` (`src/runtime/exec-watchdog.ts`) | Added to the 28 s runner deadline to give the in-sandbox exec watchdog its own deadline (28.5 s), so the watchdog never ends a call before the client's bound does. Not a policy key. |
| `TEARDOWN_TIMEOUT_MS` | `70_000` (`src/lifecycle/bounds.ts`) | Single bound for `stop`/`destroy`, derived as the worst case of the stage bounds of one session end (`SESSION_END_WORST_CASE_MS`, `src/runtime/teardown-stages.ts`, 67 000 ms: the create wait 15 000, the AgentOS stop 15 000, the container step 12 000, the container confirmation wait 10 000 (`CONTAINER_END_CONFIRM_MS`, Phase 46) and the sandbox delete 15 000) plus a 3 000 ms margin; expiry returns `REALM_STOPPING` (header comment and `teardownBound` of `LifecycleController`, `src/lifecycle/controller.ts`). |
| `OPENSHELL_CREATE_DEADLINE_MS` | `60_000` (`src/runtime/session-execution.ts`) | Bound for the whole OpenShell create including the label poll (`OPENSHELL_CREATE_DEADLINE_MS`, `src/runtime/session-execution.ts`). |
| `CONTAINER_STOP_GRACE_MS` | `2_000` (`src/runtime/teardown-stages.ts`) | Libpod stop timeout grace period of the stop path (`CONTAINER_STOP_GRACE_MS`, `src/runtime/teardown-stages.ts`); the sandbox runtime ignores SIGTERM, so a longer grace is dead time. |
| `AGENTOS_STOP_DEADLINE_MS` | `15_000` (`src/runtime/teardown-stages.ts`) | Backstop on the AgentOS stop, and on the wait for a create still in flight; a missed deadline is a failed stop and maps to `AGENTOS_STOP_FAILED` (`AGENTOS_STOP_DEADLINE_MS` in `src/runtime/teardown-stages.ts` and `stopDeadlineMs` in `src/runtime/session-execution.ts`). |
| `SANDBOX_DELETE_DEADLINE_MS` | `15_000` (`src/runtime/teardown-stages.ts`) | Bound on the delete of one session's realm sandbox in `stop`/`destroy`, and on the startup reap's delete; a delete that misses it is a failed stop (`SANDBOX_DELETE_DEADLINE_MS`, `src/runtime/teardown-stages.ts`). |
| `OPENSHELL_OUTPUT_LIMIT_BYTES` | `262144` (`src/runtime/openshell.ts`) | Per-stream capture cap for exec output (`BoundedOutput`, `src/runtime/session-execution.ts`). |
| Runtime image / state dir | `RuntimeConfig` (`src/runtime/config.ts`), validated by hand-written `loadRuntimeConfig` (`src/runtime/config.ts`) | Deployment inputs, not policy: image digest pin and `stateDir`. Numeric limits live in `HARDENING_PROFILE`, never here (header comment of `src/runtime/config.ts`). |

Related but separate: session identity file naming (`SESSION_ID_PATTERN`,
`isSessionId` and `recordFileName`, `src/session/paths.ts`), state/record layout
(`sessionsDirOf` and `controlSocketPath`, `src/session/paths.ts`), and the open-file/list caps such as
`MAX_LIST_ENTRIES` (`src/fs/list.ts`) are code constants, not policy
keys.

## Runtime configuration file

This file holds deployment inputs for the runtime: the `RuntimeConfig` type in `src/runtime/config.ts`. It is not a policy file, and none of its keys are policy keys (see "What is not a policy key" above).

Path (`resolveConfigPath`, `src/runtime/host-paths.ts`):

- `$XDG_CONFIG_HOME/realm/config.json` when `XDG_CONFIG_HOME` is an absolute path. A relative value is ignored.
- Otherwise `$HOME/.config/realm/config.json`. When `HOME` is not absolute there is no location to read, and the call is `SCHEMA_INVALID`.

Keys (`ACCEPTED_KEYS`, `src/runtime/config.ts`). The key set is closed, and any other key is refused:

- `image` (required): a digest-pinned reference in the form `name@sha256:<64 hex>`. The name starts with a lowercase letter or digit and continues with lowercase letters, digits, `.`, `_`, `/`, or `-`. A tag-only reference is refused.
- `stateDir` (required): an absolute path.
- `workspaceRoot` (required): an absolute path.
- `secretRoot` (optional): an absolute path, the directory that holds per-sandbox secret directories. When omitted it is `<stateDir>/secrets`, derived by `runtimeRootsOf` (`src/runtime/config.ts`).
- `sandboxStateRoot` (optional): an absolute path, the directory that holds per-sandbox state. When omitted it is `<stateDir>/sandboxes`.
- `maxSessions` (optional): an integer from 1 to 64, the most sessions the daemon admits at once on this host. When omitted the hardening profile's aggregate budget decides (10). The per-sandbox limits stay the profile's; the policy key `budgets` can tighten them.
- Retired keys: `andaUrl` was removed in the 0.4 release line with the Anda bridge. A `config.json` that still has it is refused with `SCHEMA_INVALID`, like any key outside the list above, and the CLI prints the line "andaUrl was removed in the 0.4 release line, with the Anda bridge: delete it from config.json". To migrate, delete the key. Nothing replaces it: a session is `active` once its container runs, and `exec` and `write` are refused only in the states that were already refused.

An explicit `secretRoot` or `sandboxStateRoot` that equals, contains or lies inside the other explicit root or `workspaceRoot` is refused when the file loads (`SCHEMA_INVALID`). That check is lexical; the doctor's `runtime-roots` item also checks the effective (derived) roots.

The CLI, the daemon and the compute driver all read this file. A config that omits `stateDir` or `workspaceRoot` is `SCHEMA_INVALID`. The driver does not read `REALM_DRIVER_SECRET_ROOT`, `REALM_DRIVER_WORKSPACE_ROOT` or `REALM_DRIVER_STATE_ROOT`, and a stale one left in the environment is ignored.

Reading (`readRuntimeConfigFile`, `src/runtime/config-file.ts`):

- The file is read with a 64 KiB cap (65,536 bytes).
- A missing path, a path that is not a regular file, a file over the cap, invalid JSON, and any validation failure are all `SCHEMA_INVALID`. The error names no field value.

Policy file: `<stateDir>/policy.json` (`defaultPolicyPath`, `src/runtime/host-paths.ts`).

Example. The digest is a placeholder of 64 zeros. It is not a real image, and this document does not claim that any image with this name or digest exists. The paths are illustrative.

```json
{
  "image": "realm-workload@sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "stateDir": "/srv/realm/state",
  "workspaceRoot": "/srv/realm/workspace"
}
```

## realm init

- Syntax: `realm init --image <name@sha256:64-hex-digest> [--workspace <absolute path>] [--state-dir <absolute path>] [--hosts]`. It runs before any config is read, because it writes the config. Each flag may appear once; an unknown flag, a repeated flag or a missing value is a usage error (exit 2).
- `--image` is required. Realm does not look up a digest: pass the digest the driver runs (`REALM_DRIVER_SANDBOX_IMAGE`). A tag-only or malformed reference is refused, by the same rule as the runtime configuration loader.
- `--workspace` defaults to the current directory. It must be an existing directory owned by this account; a symbolic link and `/` are refused.
- `--state-dir` defaults to `$XDG_STATE_HOME/realm` when `XDG_STATE_HOME` is absolute, else `$HOME/.local/state/realm`. When neither base is absolute and the flag is absent, init refuses.
- Writes, in this order:
  - the private roots: the state directory and its `secrets` and `sandboxes` roots at 0700, and the config directory at 0700 only when init creates it;
  - `<state dir>/policy.json`: `{"mode": "fail-closed", "workspaceRoots": ["<workspace>"]}`;
  - the config file, `$XDG_CONFIG_HOME/realm/config.json` (or `$HOME/.config/realm/config.json`): `{"image", "stateDir", "workspaceRoot"}`.
  Both files are created at mode 0600 and published without overwrite. A failed write removes the files it published; the refusal names any directory it created, which stays for a retry.
- Refuses before any write (exit 1):
  - an existing `config.json` or `policy.json` in any form, including a symbolic link and a dangling one;
  - a symbolic link at the workspace, the state directory, its roots, the config directory, or an ancestor of any of them;
  - an existing state directory or private root that is not an account-owned directory at 0700. Init never changes an existing directory; `realm doctor --fix` is the command that tightens the state directory;
  - an existing config directory that is not an account-owned real directory, or a missing or non-directory parent;
  - a state directory inside the workspace (`POLICY_DENIED`), a workspace inside the state directory, or a config file inside the workspace;
  - a daemon socket path over 107 bytes (the control socket, the channel control socket or the ssh socket): pass a shorter `--state-dir`.
- Host entries are opt-in. Without `--hosts`, init writes no host configuration (register hosts later with `realm host setup`). With `--hosts`, init registers Realm with every detected host among `muse-code`, `claude`, `codex`, `grok-build`, `hermes` and `omp`, one stderr line per host; a host that fails does not fail init. The entries launch the bare command `realm`, so `--hosts` is refused (`POLICY_DENIED`, nothing written) unless an executable `realm` is in an absolute `PATH` directory.
- Output: on success, one JSON line on stdout with `config`, `policy`, `stateDir` and `mode` (`"fail-closed"`). A refusal prints its catalogue code on stdout and the reason on stderr.
- Does not provision Podman, the OpenShell gateway, the host supervisor, the compute driver or the image. Those are outside this repository (`docs/integration/openshell.md`). Init does not check for them, and `realm up` still needs them.
- Exit codes: 0 written; 1 a catalogue-coded refusal or write failure; 2 usage.

## realm doctor --fix

- Syntax: `realm doctor --fix [--dry-run]`. `--dry-run` is accepted only with `--fix`; `--dry-run` alone is a usage error (exit 2).
- Needs a valid runtime configuration (`$XDG_CONFIG_HOME/realm/config.json`, see "Runtime configuration file"). Without one it exits 1 and says to run `realm init`. It runs locally even when a daemon answers.
- Targets: the configured state directory, its `run` child and its `sessions` child. Nothing else: not `policy.json`, `config.json`, the `secrets` or `sandboxes` roots, the workspace, a socket or any other file.
- A missing target is created at 0700. An existing target at another mode is set to 0700 through a descriptor-pinned `fchmod`.
- Refuses (exit 1) a target or its parent when it is a symbolic link, not a directory, owned by another account, or not readable and searchable by its owner; when it is the filesystem root, the home directory, the workspace, a directory containing the workspace, or inside it; when the parent of the state directory is missing, a symbolic link or not a directory; when the umask would leave a new directory unreadable; or when the parent does not accept a new entry. Every such refusal is decided before the first write. A refusal stops the run and no further action is applied. A failure during the writes keeps the actions already applied and reports them.
- `--dry-run` reports the same actions and writes nothing. A repeat run after a successful run reports `"fixes": []`.
- Output: stdout is one JSON object `{"dryRun":…,"fixes":[…],"checks":[…]}`, where `checks` are the local doctor checks. Stderr has one line per fix and a summary line. A refusal prints `SCHEMA_INVALID` on stdout and names the path and detail on stderr.
- Exit codes: 0 when nothing is refused; 1 on a refusal, a failure, or no valid config; 2 on usage.
- Does not provision anything and changes nothing else: no ownership change, no secret or sandbox root, no workspace mode, no policy or config write, and no Podman, gateway, supervisor, driver or image. Every other doctor item stays a prose fix for the operator. `--fix` is a local, narrow repair of directory modes; it is not containment.

