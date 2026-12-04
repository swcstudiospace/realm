# Dual-host fail-closed and containment risks (n6): threat rows for the dual-host build under option (C)

Refs: SPE-42329 (parent, Fail-closed and containment risks).
Graph: ut-0fecf98e5e, node n6. Contract base (n1): `docs/requirements/dual-host-requirements.md` (R1–R7).
Selected startup design (n3): option (C) — explicit opt-in flag layered on validated host identity
(`docs/requirements/dual-host-startup-options.md`), requiring both signals before any machine reference.
Decomposition (n2): `docs/architecture/dual-host-decomposition.md`. Open inputs (n5): `docs/requirements/dual-host-ambiguities.md` (OPEN-1..OPEN-5, each blocks code until a named pick closes it).
Settled HITL, cited verbatim from n1: q1 `validated session host identity = machine gate`;
q2 `rootless container machine`; q3 `fail-closed-fast on machine-start failure`; q4 `existing trackers`.
Step order mapping (step number in parentheses): step 1 = SPE-42363, step 2 = SPE-42365,
step 3 = SPE-42369, step 4 = SPE-42367, step 5 = SPE-42366, step 6 = SPE-42368, step 7 = SPE-42370.

## Conventions for every row

Each row names: attacker or misconfiguration model, mitigation (a named control, never threat-only),
evidence hook (file:line where the control lives or must land), residual risk. A row whose mitigation
cannot be evidenced by an existing or named new hook stays OPEN and blocks code until the hook lands.
There is no silent-host-fallback path anywhere in this design: no branch runs tool work on the host when
the machine build is off, refused or failed (see step 7, R7-1); a fallback would be a fail-open bug, not
a feature.

## Step 1 (SPE-42363): Validated host context / untrusted host label

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R1-1 | Client supplies a forged host id string to get machine entitlement. | Gate accepts only ids in the closed 22-host table, resolved through the capability gate; anything else is refused with `POLICY_DENIED`, no token minted. | `src/host/types.ts:12-36` (closed table); `src/capability/gate.ts:47-53` (mint throws for host outside `HOST_IDS`, verify never throws, fails closed); `src/capability/admit.ts:1-7` (pure mapping, never grants what policy refuses). | Table compromise or a bug in id normalization re-opens forgery; residual accepted only with a negative test (host outside table ⇒ `POLICY_DENIED`, 0 spawns). |
| R1-2 | Session started with no host flag (unlabelled identity) is treated as entitled by default. | Unlabelled identity carries no machine entitlement; the startup decision records build selected none and the no-machine path serves. | n1 R2/AC-3; `src/capability/gate.ts:47-53`; U1 host-context gate (`docs/architecture/dual-host-decomposition.md`, Unit 1). | A caller that defaults missing identity to a privileged host would invert the control; residual: import-closure/negative-branch test must pin unlabelled ⇒ none. |
| R1-3 | Gate bypass via direct daemon call skipping the startup gate. | Daemon-side capability gate is the only code touching keyring/token; every tool request is verified before dispatch. | `src/capability/gate.ts:1-5`; `src/capability/admit.ts:16-20` (default enforce, 3600 s TTL). | A second token path added later would bypass verification; residual: reviewer checks that no new keyring/token consumer is added outside the gate. |

## Step 2 (SPE-42365): Default machine-off dormancy

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R2-1 | Static import of machine code into the Omp entry creates a dormant-but-reachable failure/latency surface. | Import-closure: machine code reachable only via dynamic import inside the gated session-start call, after both option (C) signals pass. | `src/omp/extension.ts:1-3` (plugin free of env/runtime reads); `src/omp/extension.ts:54-67` (only explicit `1` turns plugin on; unset/`0` off; other values `SCHEMA_INVALID`); `test/omp/extension.test.ts:500-507` (unset enable ⇒ 0 tools/handlers). | A future static import reintroduces the edge silently; residual: import-graph test over the entry's static closure must fail on any machine-code edge. |
| R2-2 | Module-level/singleton construction builds a machine handle before the gate runs. | No-default construction: the only construction site is inside the gated call. | `src/omp/extension.ts:10-14` (attach ensures daemon answers, never starts a machine; daemon owns sandbox). | A refactor that hoists construction breaks dormancy without a type error; residual: negative-branch test (opt-in unset ⇒ constructor never invoked, 0 spawns/dials/mounts). |
| R2-3 | Operator typo in the opt-in value silently leaves the machine off while expecting it on (or vice versa). | Invalid value fails the load with `SCHEMA_INVALID` before anything registers — loud, not silent. | `src/omp/extension.ts:54-67`; n1 R1/AC-2. | A typo still blocks startup until fixed; residual is availability-only, accepted under q3 fail-closed-fast. |

## Step 3 (SPE-42369): Bounded ops + tree cleanup + reaping

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R3-1 | A hung machine op (create/attach/exec) holds the session forever, exhausting the host. | Every operation carries a named per-operation bound; expiry reports the stage code first and never waits past the bound. | `src/daemon/channel.ts:33-34` (socket 5000 ms), `src/daemon/channel.ts:51-71` (per-method bounds); `src/lifecycle/bounds.ts:8-14` (teardown bound; expiry leaves session in stopping so retry resumes). | Per-operation bounds for the machine ops themselves are OPEN-5 in n5 — code is blocked until each machine op names its bound; residual until closed: a machine op without a bound is a known unbounded hang. |
| R3-2 | Malicious or buggy workload spawns a process tree that outlives the session (fork bomb / escape attempt). | PID limit and bounded tree cleanup inside the frozen hardening profile; limits verified at create. | `src/runtime/hardening.ts:63-78` (`pidsLimit`, `memoryBytes`, `nanoCpus`, aggregate budgets); n5 q2 proof citing `src/runtime/hardening.ts:70-76`. | Kernel/driver escape is out of this contract's control; residual: PID limit contains in-container fork bombs but not a driver CVE. |
| R3-3 | Orphaned machine process with no owning session keeps running and serving. | Reaper moves a machine process with no owning session to orphaned-reaped, serving no attach or exec. | n1 R3 (seven machine states incl. orphaned-reaped); OPEN-5 in n5 (reaper owner/trigger/bound not yet named — blocks code). | Until OPEN-5 is closed the reaper has no named owner or bound; residual: leaked machines accumulate. Mitigation is the named pick required, not an assumed reaper. |

## Step 4 (SPE-42367): Isolated teardown

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R4-1 | Teardown of one session destroys shared machine resources another session still needs. | Teardown is per-session through the single lifecycle controller's checked transitions; stages are isolated and bounded. | `src/lifecycle/controller.ts:1-12` (single state machine, checked transitions only); `src/runtime/teardown-stages.ts:10-25,31-44` (stage bounds), `src/lifecycle/bounds.ts:8-14`. | A controller bug that shares teardown state across sessions would cross-isolate; residual: checked-transition test must reject any cross-session edge. |
| R4-2 | Teardown failure leaves a half-stopped machine that still serves tool calls. | Fail-closed: a machine that never reached ready serves 0 tool calls; a stopping machine resumes its teardown on retry. | `src/runtime/desktop-attach.ts:7-13` (fail-closed until admitted; only state answer served); `src/lifecycle/bounds.ts:8-14` (expiry leaves session in stopping). | Retry loops are bounded by the aggregate teardown bound; residual: a permanently failing stage needs operator action, never silent continued serving. |
| R4-3 | A session that never built a machine still runs teardown stages that error or leak. | Sessions that never built a machine wait on 0 teardown stages. | n3 AC-6 (`docs/requirements/dual-host-startup-options.md`, teardown-test). | None if the build-decision log is the sole teardown trigger; residual: teardown must key off the logged build decision, not on ambient process state. |

## Step 5 (SPE-42366): Input validation (image / workspace / state-dir / CPU / mem, traversal, credential paths)

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R5-1 | Attacker substitutes a different container image than the configured one. | Sandbox image must be the configured digest exactly; anything else is refused with `SCHEMA_INVALID`. | `src/runtime/driver/compute-driver-create.ts:144-146`, `src/runtime/config.ts:125`, `src/runtime/libpod-client.ts:98,530-551` (pinned digest); n5 q2 proof. | Digest registry compromise is upstream trust; residual: image signature verification is not in this contract and stays a named gap if the driver lacks it. |
| R5-2 | Path traversal via workspace or state-dir escapes the intended mount. | Paths are validated and bound to the frozen mount destinations; traversal is refused before spawn. | `src/runtime/hardening.ts:63-78` (mount destinations `/workspace`, `/realm-state`, channel, scratch — the only mounts beyond the three binds); `src/daemon/channel.ts:73-79` (run dir 0700, socket 0600, foreign owner/wrong mode refused). | A symlink race between validation and use is not closed by string validation; residual: open with `O_NOFOLLOW` or verify after open if the driver allows it, else record the race as accepted residual (human L4, not assumed here). |
| R5-3 | Operator configures CPU/memory above safe host bounds, starving the host. | Limits come only from the frozen hardening profile (per-container and aggregate budgets) and are verified at create; arbitrary config values are refused. | `src/runtime/hardening.ts:63-78` (`memoryBytes` 1 GiB, `nanoCpus` 2e9, aggregate 4 GiB / 4e9); n5 OPEN-3: desktop-machine CPU/mem numbers are OPEN — sandbox sizing is closed, machine-session sizing blocks code until named. | Until OPEN-3 closes with a named pick, the machine-session sizing is unbounded by contract; residual is the named OPEN item, not a silent default: code is blocked, never defaulted. |
| R5-4 | Credential/key material placed on a path the machine can read. | Credential paths are excluded from mounts; no log/audit/error line carries a token, key or payload. | `src/capability/gate.ts:7-8` (redaction rule; log line names host/kid/session/tool/refusal class only); `src/runtime/hardening.ts:63-78` (only the named mounts exist). | A future mount or bind added outside the profile re-opens reads; residual: any new mount must be added to the profile in the same diff or rejected in review. |

## Step 6 (SPE-42368): Rootless / no-priv / no-host-socket-mount + redaction + status

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R6-1 | Privileged container escapes to host root. | Frozen profile: `privileged: false`, `capAdd: []`, `no-new-privileges`, read-only rootfs, network `none`. | `src/runtime/hardening.ts:63-78`; n5 q2 proof citing the same lines. | Rootless container runtime CVE remains a residual; residual is runtime trust, bounded by the profile being the only config source. |
| R6-2 | Container mounts the host container socket and controls the host. | Host socket names are listed as forbidden mounts; only the named in-container destinations are mounted. | `src/runtime/hardening.ts:77` (`socketNames: ["docker.sock", "podman.sock"]` — banned sources); mount destinations at `src/runtime/hardening.ts:63-78`. | A socket under a different name/path evades the name list; residual: deny by default (only named destinations mountable) rather than deny-list, verified at create. |
| R6-3 | Tokens/keys leak through logs, audit lines or status output. | Redaction by construction: gate log/audit lines name only host, kid, session id, tool name, refusal class. | `src/capability/gate.ts:7-8`; `src/capability/gate.ts:1-5` (wire answer is `POLICY_DENIED` with no cause/detail). | A new log call site that formats a raw token bypasses the rule; residual: redaction-test greps the audit surface for token/key/payload values in every new line type. |
| R6-4 | Status output misreports machine state, causing the operator to trust a dead machine (or vice versa). | `dualHostStatus` separates realm-active from machine-state; doctor desktop check stays last in report order and never admits a desktop image. | `src/doctor/checks.ts:245-246` (desktop appended last); `src/doctor/checks.ts:861-883` (`desktopCheck`: refused with `REALM_NOT_ACTIVE`, never replaced/admitted); n2 Unit 6. | Machine-state observability surface is OPEN-4 in n5: no mapping from the seven machine states to status/doctor/metrics exists yet; residual until closed: machine state is not user-visible and must not be inferred from realm-active. |

## Step 7 (SPE-42370): No silent fallback to host execution

| Row | Attacker / misconfiguration model | Mitigation | Evidence hook | Residual risk |
| --- | --- | --- | --- | --- |
| R7-1 | Any failure path (gate refusal, opt-in off, machine start failure, teardown failure) silently runs tool work on the host instead. | No such path exists: on every non-admitted branch the session serves only the n1 no-machine path with 0 machine imports/spawns/dials/mounts; on machine-start failure the session fails closed-fast with 0 tool calls served; until admission every attach/input path refuses and only the state answer is served. This is a design invariant, not a per-branch choice. | `src/omp/extension.ts:54-67` + `src/omp/extension.ts:10-14`; `src/runtime/desktop-attach.ts:7-13` and `src/runtime/desktop-attach.ts:112-123` (`refuseAttach` → `REALM_NOT_ACTIVE`, `refuseInput` → `POLICY_DENIED`); `src/capability/gate.ts:1-5` (fails closed); q3 `fail-closed-fast on machine-start failure`. | The invariant is only as strong as review discipline: any new branch that executes tool work must prove it cannot run on the host when the gate is closed; residual: negative-branch tests must assert host execution never occurs, not merely that machine execution did not. |
| R7-2 | Doctor or status tooling "helps" by admitting a desktop image or swapping in a fallback runtime. | Doctor desktop check only reports; it never replaces or admits an image. | `src/doctor/checks.ts:861-883`; `src/doctor/checks.ts:245-246` (desktop last). | A future doctor "fix" that auto-repairs by swapping images would violate this; residual: any doctor remediation must be a named pick with human approval, never silent. |

## Coverage map (7 steps → rows)

| Step | Sub-issue | Rows |
| --- | --- | --- |
| 1 validated host context / untrusted host label | SPE-42363 | R1-1..R1-3 |
| 2 default machine-off dormancy | SPE-42365 | R2-1..R2-3 |
| 3 bounded ops + tree cleanup + reaping | SPE-42369 | R3-1..R3-3 |
| 4 isolated teardown | SPE-42367 | R4-1..R4-3 |
| 5 input validation incl. image/workspace/state-dir/CPU/mem, traversal, credential paths | SPE-42366 | R5-1..R5-4 |
| 6 rootless/no-priv/no-host-socket-mount + redaction + status | SPE-42368 | R6-1..R6-4 |
| 7 no silent fallback to host execution | SPE-42370 | R7-1..R7-2 |

Non-goals: no new tracker (q4 `existing trackers`); no rootful machine path; no change to the 22-host
table or the frozen hardening profile values; OPEN-1..OPEN-5 in n5 are inputs to these rows (R3-1, R3-3,
R5-3, R6-4) and are not re-decided here — each remains a blocker until a named pick closes it.
Open question: none additional; q1–q4 and the n1/n3 contracts settle the rows above, and the residual
risks name the exact named picks or tests that close them.
