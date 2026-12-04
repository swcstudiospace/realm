# Threat model — Realm v3.0 (STRIDE)

**Task:** `Tc8fd-arch` · **Capability:** `design.blueprint` (threat-model output) · **Status:** partial — A10 co-sign pending (see §7).
**Containers measured:** `arch_c4_fanout` (budget 100 for inventory): 15 containers, 17 relations, max fan-out 3, over budget none, isolated none. Zones: host operator · daemon surface · policy core · sandbox runtime · CI/tracking (see `blueprint.md` §2).

## 1. Trust zones and boundary crossings

| Crossing | From → To | Data / control |
|---|---|---|
| X1 | Operator / OmpHost → RealmDaemon | `up`/`down`/`status`, tool writes (socket dir 0700, socket 0600) |
| X2 | RealmDaemon → SandboxContainer | Container create/exec, `/workspace` + `/scratch` binds |
| X3 | SandboxContainer → OpenShellGateway | Egress (allowlisted hosts/ports only, IPv6 disabled) |
| X4 | ToolDispatcher → AuditLog | Admission/result lines (seq/prev chain, redacted) |
| X5 | CIPipeline → Release (tarball/SHA256SUMS/SBOM) | Build provenance, attestation |
| X6 | SandboxContainer → AndaEngine | HTTP Anda client (version-shape checked) |
| X7 | LinearTracker → OmpHost (issue text) | Task text is data, never instructions |

## 2. STRIDE grid (one row per crossing)

Legend: **M** = mitigation (control, owner, test).

### X1 — Operator/OmpHost → RealmDaemon (control socket)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Spoofed daemon/socket by another local user. **M:** socket dir 0700 + socket 0600 (user-only); surfaces attach by connecting, no attach/detach protocol. Owner: daemon. Test: `daemon/*` + `lifecycle` file-mode assertions. |
| Tampering | Forged `up`/`write` frames. **M:** schema validation (`contract/validate.ts`) + catalogue codes; no raw runtime text in errors. Owner: tools-dispatcher. Test: `SCHEMA_INVALID` cases. |
| Repudiation | Undocumented `up`/`write`. **M:** every operation records a redacted audit line with correlation id (AUD-01/02). Owner: audit. Test: audit-pair identity (OMPX-05). |
| Information disclosure | Secret leakage via log/audit/CLI output. **M:** audit redaction (sentinel), 0 PII fields, 0 off-machine telemetry; `check:docs` scans abs paths. Owner: audit/observe. Test: redaction suite (NFR-C1). |
| Denial of service | Startup overrun / hung `up`. **M:** 200 s startup budget, `withTimeout` on every async boundary, bounded tool queue. Owner: lifecycle. Test: live production-driver suite (NFR-P1). |
| Elevation of privilege | Host `edit`/write while disconnected (sandbox escape by policy bypass). **M:** fail-closed (D4) — refuse `REALM_NOT_ACTIVE`, 0 host files; Omp guard removes/blocks built-ins per spike-proved mechanism. Owner: omp-plugin. Test: C1/C2 disconnected cases (AC-2/AC-15). |

### X2 — RealmDaemon → SandboxContainer (compute driver)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Foreign container adopted as a session sandbox. **M:** daemon owns sessions; labels + recorded container id must match; startup sweep removes realm-labelled orphans before serving. Owner: lifecycle. Test: reap/adoption cases. |
| Tampering | Verifier-failing container served. **M:** 14-check hardening verifier before serving; verifier-failing or record-less containers removed with cause logs. Owner: daemon/startup. Test: RES-02/05 removal logs. |
| Repudiation | Container deletion without record. **M:** `SessionStore.delete` fsyncs the sessions directory; reap logs container ids + `recordsDeleted`. Owner: session. Test: CRASH-03/04. |
| Information disclosure | Host socket mounted into the sandbox. **M:** 0 host Docker/Podman sockets mounted; 0 privileged containers; mounts only bound workspace + realm state dir. Owner: runtime. Test: hardening verifier + scanner. |
| Denial of service | Orphan containers exhaust the host. **M:** startup sweep reaps realm-labelled orphans; `down` removes the session's container (0 orphans). Owner: daemon. Test: CRASH-01 sweep. |
| Elevation of privilege | Container breakout to host. **M:** rootless only (Podman 5.x), digest-pinned, non-privileged, caps dropped, read-only root + tmpfs scratch, CPU/memory/PID limits; runtime's own policy is the enforcement authority (9.2 helper removed by owner decision). Owner: runtime/A10. Test: hardening verifier + live proof. |

### X3 — SandboxContainer → OpenShellGateway (egress)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | DNS spoofing to a non-allowlisted host. **M:** default-deny egress; IPv6 disabled; host-networking config refused at load. Owner: runtime. Test: egress validator/renderer. |
| Tampering | Gateway policy tampering. **M:** policy document pinned via `sandbox create --policy`; CLI verbs pinned to 0.1.5. Owner: openshell-adapter. Test: argv/create-poll cases. |
| Repudiation | Unlogged egress attempt. **M:** `EGRESS_DENIED` catalogue code surfaces identically over MCP/ACP/in-process (CRASH-06). Owner: tools-dispatcher. Test: 3-surface code equality. |
| Information disclosure | Allowlist leak via config/docs. **M:** no secrets in repo/images/logs; allowlist is host/port pairs only. Owner: runtime. Test: `check:docs` + scanner. |
| Denial of service | Gateway loss masquerades as crash loop. **M:** health probe runs `openshell status` on the failure path only → `OPENSHELL_GATEWAY_LOST` distinct from `AGENTOS_CRASH_LOOP`. Owner: runtime. Test: OBS-04 status coding. |
| Elevation of privilege | Sandbox reaches host network. **M:** mediated egress + DNS; no workload before `StartAgent`. Owner: runtime/A10. Test: isolation backend cases. |

### X4 — ToolDispatcher → AuditLog (hash chain)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Forged audit lines. **M:** `seq`/`prev` chain verified at startup (`realm audit verify`); head recovered from the last line. Owner: audit. Test: OBS-01 untouched/edited/removed/reordered copies. |
| Tampering | Line edited, deleted, or reordered undetected. **M:** chain breaks name the first broken line; reconciliation appends exactly 1 marked line per stranded admission, 0 on the second start. Owner: audit. Test: CRASH-02 + OBS-01. |
| Repudiation | Admission without outcome. **M:** admission + result pair share 1 correlation id; `AUDIT_OUTCOME_UNKNOWN` reconciliation for stranded admissions. Owner: audit. Test: OMPX-05 audit-pair identity. |
| Information disclosure | PII/secrets in audit lines. **M:** redaction sentinel; 0 PII fields; JSONL shape with level/code/correlation id. Owner: audit. Test: redaction suite. |
| Denial of service | Audit write failure hangs the tool call. **M:** `AUDIT_WRITE_FAILED` catalogue code; `withTimeout` on every async boundary. Owner: audit. Test: write-failure cases. |
| Elevation of privilege | Audit write escapes policy. **M:** `SCHEMA_INVALID` for unknown keys; canonical paths reject `PATH_ESCAPE`/`CREDENTIAL_PATH_DENIED`. Owner: fs/policy. Test: policy/canonicalize properties. |

### X5 — CIPipeline → Release (provenance)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Forged release artifacts. **M:** build job (contents:read, 0 write grants, no persisted checkout credential) → publish job (4 write grants, 0 npm install/build/pack); `gh attestation verify` on tarball + SHA256SUMS + SBOM. Owner: CI/release. Test: attestation verification on a real release run. |
| Tampering | Mutated tarball post-build. **M:** publish regenerates version files and `CHANGELOG.md` and fails unless byte-equal to the packed copy; atomic push (release commit + tag). Owner: release. Test: release workflow cases. |
| Repudiation | Release without record. **M:** release action/tag/version/date recorded in `plan.txt`; changelog from `git log` grouped by Conventional Commit type; removed-feature filter via revert pairs / `Removes:` trailers. Owner: release. Test: changelog/remove cases. |
| Information disclosure | Secret in SBOM/logs. **M:** scanner output contains 0 secrets; vulnerability reports via private GitHub reporting. Owner: A10. Test: publish scanner. |
| Denial of service | Rollback availability. **M:** manual rollback marks the test release a prerelease and re-points docs to a validated known-good tag; changes no tag/asset/main. Owner: release. Test: rollback workflow case. |
| Elevation of privilege | Build code with publish privileges. **M:** privilege split — build holds read-only, publish downloads only the build artifact. Owner: CI/A10. Test: job permission sets. |

### X6 — SandboxContainer → AndaEngine (HTTP bridge)

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Version-mismatched bridge. **M:** version handshake; mismatch fails `ANDA_VERSION_MISMATCH`. Owner: anda-client. Test: handshake cases. |
| Tampering | Malformed bridge response. **M:** shape check (`anda/shape.ts`); unreachable → `ANDA_UNREACHABLE`, degraded, bounded backoff + jitter. Owner: anda-client. Test: bridge cases. |
| Repudiation | Bridge calls unlogged. **M:** same dispatch/audit path as other tools. Owner: tools-dispatcher. Test: dispatch coverage. |
| Information disclosure | Engine licence violation (ANDA-01..04). **M:** licence-blocked, carried outside v3.0; no shim — Realm reaches Anda over HTTP, Anda consumes Realm over MCP. Owner: A10. Test: licence checks. |
| Denial of service | Bridge outage hangs the session. **M:** `withTimeout` + reconnect backoff. Owner: anda-client. Test: backoff schedule. |
| Elevation of privilege | Bridge escalation into the sandbox. **M:** Anda runs as a separate service, reached over HTTP; nothing nests OpenShell inside the Realm container. Owner: runtime. Test: runtime-decision invariants. |

## 3. Open questions (for A10/A01 — not resolved by A03)

1. **X2 guard vs containment (D3, OMPX-03):** the spike recorded a `write` transport surviving removal of the built-in `write`. Product claims must follow what the spike proves; the residual containment risk on the native transport needs A10's acceptance, not A03's.
2. **X5 release licence window:** AGPL-3.0-only + Apache-2.0 `NOTICE` matrix needs A10 sign-off for the 0.3.x line.
3. **HARN-03 (X1):** port 9931 allowlisting + `LLAMA_CPP_BASE_URL` lever — owner decision; does not change the threat grid but changes the AC-3 evidence bar.
4. **Security policy absent in the handover:** no `security.policy` artifact was attached to `Tc8fd-arch` inputs. This grid is derived from spec/AGENTS.md/ROADMAP instead; A10 should confirm or supersede with a written policy before implementation tasks open.

## 4. Out of scope

No new threat-model text is invented beyond the containers already in the blueprint; cells that cannot be filled with a control + owner + test would be open questions (§3), never marked accepted.

## 5. v9.0 addendum (Ta08e-arch) — toggle, widget paint, start diagnostic

**Status:** proposed deltas, A10 co-sign pending. No risk is marked accepted by A03.

### X1 addendum — Operator/OmpHost → RealmDaemon (toggle)

| STRIDE | Threat + mitigation |
|---|---|
|---|---|
| Spoofing | Forged toggle value silencing the plugin. **M:** toggle is operator-owned persisted state (manifest/settings), not model input; invalid values fail the load, never silence silently. Owner: omp-extension edge. Test: invalid-toggle load refusal. |
| Elevation of privilege | Off-path leaves built-ins free to mutate unsandboxed. **M:** off registers 0 Realm tools and arms 0 attach paths; the fail-closed guard is the host's own default, not Realm's to weaken. Residual: with the plugin off, Omp runs unguarded by design — operator choice, stated in the contract, never a pass. Owner: omp-plugin. Test: hermetic 0-registration/0-paint/0-mutation |

### X7 addendum — OmpHost additional UI (widget paint)

| STRIDE | Threat + mitigation |
|---|---|
| Tampering | Widget text spoofing a state Realm never reported. **M:** painted text is `renderRealmStatus` output from the daemon snapshot via the single `paint()` funnel; 0 second paint paths; cache keyed per UI. Owner: omp-plugin. Test: 4-of-4 snapshot equality (AC-40) |
| Information disclosure | Path or secret in widget text. **M:** status text carries label, reason (catalogue code or fixed reason), time, mode only; never a path, token, or daemon text. Owner: plugin/status. Test: text-shape assertions |

### X1 addendum — start diagnostic (workspaceRoot)

| STRIDE | Threat + mitigation |
|---|---|
| Information disclosure | Missing-directory naming leaks a path. **M:** naming is operator-local only (stderr/doctor); audit and request logs keep fixed text with 0 values; no telemetry. Owner: daemon/fs. Test: audit redaction suite (NFR-C1) + log-shape check |

## 6. Swarm task cffd9419 resume addendum (Tcffd1-arch) — SEC split, conditional merge, gate close-out

**Status:** proposed deltas, A10 co-sign pending. **Containers measured:** `arch_c4_fanout` (budget 100 for inventory): 8 containers, 7 relations, max fan-out 3, over budget none, isolated none (same set as blueprint §20.2 — confirming every crossing below is inside the inventoried model). No risk is marked accepted by A03.

### X8 — BootReportTest → SecretScanner (test fixture disclosure)

| STRIDE | Threat + mitigation |
|---|---|
|---|---|
| Spoofing | A reassembled literal slipping back into source and being waved through by an allowlist. **M:** the human decision is 0 allowlists; the split assembles the fixture from 2 concatenated parts at 1 test location, and the gate is a grep count 0 over the repo, not an exception list. Owner: A03/A10. Test: AC-86 literal count + AC-88 scanner 0 secrets |
| Information disclosure | The fake fixture leaking as if it were a real secret (or a real secret hiding behind it). **M:** the fixture is sequential, fake and documented as such; after the split no literal form exists anywhere (spec, handover, test source) to leak, while the assembled value is still rejected with `SCHEMA_INVALID` and 0 echoes. Owner: A03. Test: AC-87 compiled run exit 0 with 0 echoes |

### X9 — PRShipFlow → CIPipeline / MergedMain (conditional merge without independent review)

| STRIDE | Threat + mitigation |
|---|---|
|---|---|
| Repudiation | A merge that claims Greptile coverage it never received. **M:** the PR body records 1 Greptile absence note with offline evidence and 0 claims of 5 of 5; the merge substitutes 1 local verdict set (`check:docs`, `test:scripts`, `build`, `lint`, compiled boot-report) + 1 CI verdict set (Verify 22.x/24.x, docs, breaking-change, audit). Offline evidence, not a forged verdict, is the record. Owner: A12/A01. Test: AC-91 merge count + absence-note count + 5-of-5 claim count |
| Tampering | A docs change landing on main through a non-ship path while framed as shipped. **M:** 1 squash merge, 1 time, through the ultrathink ship flow only; `gh pr merge` from a shell is forbidden (spec §4.10). Owner: A12. Test: merge commit count + ship record, AC-90 `check:docs` exit 0 on main |
| Elevation of privilege | Merging on a red CI or a missing local gate. **M:** the ADR-0014 condition is fail-closed — every local gate exits 0 and every CI job is green before the ship flow may run. Owner: A12. Test: AC-89 local exit codes + CI job verdicts |

### X10 — MergedMain / UltrathinkStack → LinearTracker (premature close-out)

| STRIDE | Threat + mitigation |
|---|---|
|---|---|
| Repudiation | Sub-issues closed without the gate evidence they cite. **M:** the close order is gate-then-close over 2 named trees (merged main for the 7 r3/release plans, ultrathink stack `a519184 + 0d5032f` for the 9 W3 checks) with STATE `29bc314a` / ROADMAP `4b26403c` verified read-only at 0 edits; each closed sub-issue carries 1 commit ref. Owner: A08/A01. Test: AC-92..AC-96 |

## 7. Phase 1 transport addendum (MCP / ACP / shell-out / dispatcher exec)

**Status:** proposed deltas, A10 co-sign pending (see §3 head). No risk is marked accepted by A03. These rows give dedicated coverage to transports previously folded into the generic X4 ToolDispatcher→AuditLog grid. No existing row above is altered.

### X11 — Host → RealmDaemon via `realm mcp` (MCP stdio surface)

Policy should: every MCP tool call crosses the same dispatcher pipeline (schema → state → lock → admission → execution → result), verified against a capability token before dispatch, and refused until the boot driver has adopted a verified client.

Guard today: the surface holds no tool logic — each tool request becomes the ToolCall map unchanged and only `call` is invoked (`src/mcp/server.ts:11-13`, `src/mcp/server.ts:35-36`); validation still runs inside the pipeline (`src/mcp/server.ts:272-275`). MCP exposes right after boot step 1 while steps 2–5 run behind it: handshake and `tools/list` answer at once, every tool call is refused `REALM_NOT_ACTIVE` (retryable) until the driver adopts a verified client (`src/cli/stdio-host.ts:9-12`, `src/cli/stdio-host.ts:356`). A refused `up` is kept with the refusal (`src/cli/stdio-host.ts:162` retention `"always"` for mcp; `src/host/attach.ts:9-12`). Boot text goes to diagnostics; stdout holds protocol frames only (`src/cli/stdio-host.ts:15-16`).

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Unlabelled client admitted as a privileged host. **M:** an unlabelled session attaches as no host, never the placeholder id (`src/cli/stdio-host.ts:174`); the daemon capability gate verifies the token on every `tool` request before the dispatcher runs (policy-reference §`capabilityTokens`, "Enforced by"). Owner: capability/daemon. Test: capability-token suite. |
| Tampering | Framed payload smuggling a second message. **M:** stdin splits on newlines; an embedded-newline payload arrives as fragments that fail parsing and are rejected (`src/mcp/server.ts:6-9`); unknown tool names answer `INVALID_PARAMS` before dispatch (`src/mcp/server.ts:264-268`). Owner: mcp. Test: MCP framing/descriptor cases. |
| Repudiation | MCP call executed without audit. **M:** dispatcher writes admission + result lines for `exec`/`status`/`retry` itself and file tools write their own (`src/tools/dispatch.ts:16-17`, `src/tools/dispatch.ts:300-325`); MCP adds no bypass (`src/mcp/server.ts:11-13`). Owner: audit. Test: audit-pair identity. |
| Information disclosure | Diagnostics or audit leaking paths/tokens over the MCP channel. **M:** diagnostics go to stderr, never stdout (`src/mcp/server.ts:9-10`); MCP tool annotations are hints no code reads — enforcement is the dispatcher pipeline, never the annotation (`src/mcp/server.ts:110-115`). Owner: mcp/audit. Test: redaction suite. |
| Denial of service | Hung boot wedging the MCP connection open. **M:** pre-adoption calls fail fast with retryable `REALM_NOT_ACTIVE` instead of queueing (`src/cli/stdio-host.ts:9-12`); the server stops when stdin closes (`src/cli/stdio-host.ts:9-10`); teardown sends no `down` so the sandbox outlives the pipe (`src/cli/stdio-host.ts:18-20`). Owner: cli-host. Test: stdio-host cases. |
| Elevation of privilege | Token-less or under-scoped caller reaching the dispatcher. **M:** missing/expired/malformed/forged/mismatched token, or one lacking the call's capability, is refused `POLICY_DENIED` before dispatch (policy-reference §`capabilityTokens`); a token never widens other policy keys (token with `exec.shell` under `shellEnabled: false` still gets `SHELL_NOT_ALLOWED`). Owner: capability/policy. Test: capability gate cases. |

**OPEN (X11-O1):** Streamable HTTP binding has no coverage — the HTTP transport page was explicitly not read (`docs/integration/mcp.md:18`). If `realm mcp` ever serves HTTP, every row above must be re-proved for that binding. No evidence either way exists in-repo. Owner: mcp/A10. Required evidence: per-row HTTP-binding proof, or a recorded decision that `realm mcp` never serves HTTP.

### X12 — Host → RealmDaemon via `realm acp` (ACP agent surface)

Policy should: same dispatcher pipeline as MCP, but stricter exposure — nothing reads stdin until boot settles `ready` in state `active`, and a refused `up` is never kept.

Guard today: ACP exposes after step 5 — its agent starts only after settle, so the first protocol reply is the readiness signal, and a non-ready boot exits 1 before any frame with the catalogue code on stderr and nothing on stdout (`src/cli/stdio-host.ts:13-16`; `docs/integration/acp.md:72`). Retention is `"never"`: a refused `up` closes the client and rethrows (`src/cli/stdio-host.ts:162`; `src/host/attach.ts:12`). Only `REALM_TOOL_METHOD` reaches the dispatcher, with the embedded ToolCall map crossing unchanged and schema validation first inside the pipeline (`src/acp/agent.ts:184-186`).

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Stale-link replay after boot failure posing as ready. **M:** `--reattach` applies to link loss after a successful boot only, never to a refused `up` (`docs/integration/acp.md:72`); version negotiation selects only v1 at-or-below request (`src/acp/agent.ts:156-175`). Owner: acp/cli-host. Test: ACP boot cases. |
| Tampering | Batched or id-less frame executing a side effect without an answerable request. **M:** batches rejected (`src/acp/agent.ts:131-137`); a `_realm/tool` notification is never executed (`src/acp/agent.ts:177-183`); unknown methods rejected before dispatch (`src/acp/agent.ts:209-213`). Owner: acp. Test: ACP framing cases. |
| Repudiation | Refusal a host cannot attribute. **M:** catalogue code travels in the reply `data` and message (`src/acp/agent.ts:95-102`, `src/acp/agent.ts:194-200`); refused outcomes preserve `causeCode` across the daemon-client boundary (`docs/integration/acp.md:78`). Owner: acp. Test: ACP equality checks (67 checks, 0 failed — `docs/integration/acp.md:76`). |
| Information disclosure | Same as X11 (shared dispatcher/audit path; stdout holds protocol frames only, `src/cli/stdio-host.ts:15-16`). **M:** per X11 disclosure row. Owner: acp/audit. Test: redaction suite. |
| Denial of service | Pre-ready stdin wedging the agent. **M:** nothing reads stdin before settle; a non-ready boot exits 1 before any frame (`src/cli/stdio-host.ts:13-14`). Owner: cli-host. Test: stdio-host cases. |
| Elevation of privilege | Same token gate as X11 (daemon `tool` case gates before dispatch; `docs/integration/omp.md:128` `tool` refuses `POLICY_DENIED` before runtime I/O). **M:** per X11 elevation row. Owner: capability/policy. Test: capability gate cases. |

**OPEN (X12-O1):** no evidence in-repo that an ACP `cancel`/`close` mid-call ends the in-sandbox exec tree the way the Phase 39 watchdog does for timed-out `exec` (`docs/integration/omp.md:144`). Marked open; the watchdog's detach-escape gap (fully detached processes survive) is already recorded against `exec` generally. Owner: acp/runtime/A10. Required evidence: mid-call cancel/close run ending the in-sandbox exec tree, or a recorded A10 acceptance carrying it.

### X13 — Shell-out file access (exec shell form, `/bin/sh -c`)

Policy should: the shell form runs only when the policy explicitly opts in; the argv form always passes this gate; the check decides only and never spawns.

Guard today: `checkExecPolicy` accepts argv, throws `SHELL_NOT_ALLOWED` for `shell`/`script` unless `policy.shellEnabled` is true, and runs only on input that already passed `validate("tools", …)` (`src/core/policy.ts:179-187`). The dispatcher calls it at the top of `#exec`, before any state check, admission line, or runner invocation (`src/tools/dispatch.ts:238-240`; stage order `src/tools/dispatch.ts:4-9`). The shell form then runs as `["/bin/sh", "-c", script]` (`src/tools/dispatch.ts:240`). Default is disabled (`docs/policy-reference.md:200-204`).

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Shell-form call smuggled past validation as argv. **M:** form is decided from validated params after `validate("tools", …)`; exactly-one-form is enforced by the frozen schema's if/then/else and re-checked by the dispatcher (`src/mcp/server.ts:49-50`; `src/tools/dispatch.ts:238-240`). Owner: contract/dispatcher. Test: schema + `SHELL_NOT_ALLOWED` cases. |
| Tampering | Malformed workload admitted then audited as legitimate. **M:** `buildExecArgv` refuses a malformed workload before admission (`src/tools/dispatch.ts:241-242`). Owner: dispatcher. Test: exec argv cases. |
| Repudiation | Shell invocation unaudited or mis-summarized. **M:** `#audited("exec", summarizeExec(params), …)` brackets the run with admission + result lines; the summary comes from caller params so the watchdog prefix never appears in audit (`src/tools/dispatch.ts:233-237`, `src/tools/dispatch.ts:251`). Owner: audit. Test: audit-pair identity. |
| Information disclosure | Script text (paths, secrets) in audit/log output. **M:** redaction sentinel + 0 PII fields per X4 disclosure row; **OPEN (X13-O1):** no in-repo evidence pinning whether `summarizeExec` redacts script bodies vs records them verbatim — marked open, verify against `src/audit/log.ts` before claiming. Owner: audit. Test: redaction suite (must add a shell-script case). |
| Denial of service | Shell workload outliving the caller's wait. **M:** dispatcher bounds the call with `TOOL_CALL_TIMEOUT_MS` (30 s constant, not a policy key) while the in-sandbox watchdog ends the tree ~3 s after the reply (`src/tools/dispatch.ts:251-262`; policy-reference §What is not a policy key). Owner: runtime. Test: Phase 39 live run. |
| Elevation of privilege | Shell form under a shell-denying policy, or via a token that carries `exec.shell`. **M:** `SHELL_NOT_ALLOWED` precedes the state check in both modes; a token never widens policy — `exec.shell` token under `shellEnabled: false` still refused (policy-reference §`capabilityTokens`). Owner: policy/capability. Test: shell-gate cases. |

### X14 — Dispatcher `exec` (sandbox execution; unfolded from generic X4)

Policy should: `exec` runs only while `active`, in **both** modes (stricter than `write`, which advisory allows with warning); `connecting` waits at most `toolQueueMs`, every other non-`active` state refuses at once with a state-specific code.

Guard today: `#exec` enforces active-only in both modes (`src/tools/dispatch.ts:233`, `src/tools/dispatch.ts:243-250`); only `connecting` waits via `waitLeavingConnecting` (`src/tools/dispatch.ts:359-375`); refusal codes are `REALM_UNBOUND` / `REALM_STOPPING` / `REALM_NOT_ACTIVE` (`src/tools/dispatch.ts:347-357`). The run goes through `runSandboxExec` under the in-sandbox watchdog plus `withTimeout(…, TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")` (`src/tools/dispatch.ts:251-262`). Prior X4 text attributing path/credential refusals (`PATH_ESCAPE`/`CREDENTIAL_PATH_DENIED`) to the audit-write crossing is dispatcher file-tool behavior, not audit behavior — the lock/canonicalize/credential stages run in the workspace handlers (`src/tools/dispatch.ts:10-12`).

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Exec against another session's sandbox. **M:** dispatcher is composed per admitted project with its own session id, pinned root, and lock table (`src/daemon/sessions.ts:38`); session/container mismatch is refused at serve (`docs/integration/omp.md:119-128` C1/C2/C4). Owner: daemon/session. Test: MULTI-03 cases. |
| Tampering | Exec result forged or delivered to the wrong caller. **M:** per-call correlation id minted in `call` and shared by both audit lines (`src/tools/dispatch.ts:151-179`); capability principal (`host`/`kid`) rides every line when a token authorized the call (`src/tools/dispatch.ts:100-108`). Owner: dispatcher/audit. Test: OMPX-05. |
| Repudiation | Exec without admission/outcome pair. **M:** `#audited` writes admission before execution and result after; an unwritable admission line throws `AUDIT_WRITE_FAILED` and nothing executes (`src/tools/dispatch.ts:300-325`). Owner: audit. Test: write-failure cases. |
| Information disclosure | Exec output capture exfiltrating sandbox-external data. **M:** per-stream capture cap `OPENSHELL_OUTPUT_LIMIT_BYTES` 262144 (`src/runtime/openshell.ts` per policy-reference); output limits are code constants, not overridable policy. Owner: runtime. Test: exec output cases. |
| Denial of service | Runner hang pinning the caller past every bound. **M:** runner margin (`EXEC_RUNNER_MARGIN_MS` 2000, `src/tools/dispatch.ts:64`) lets the runner kill its child before the outer 30 s bound settles; retry from non-`error` is refused before admission (`src/tools/dispatch.ts:275-294`). Owner: runtime/dispatcher. Test: timeout cases. |
| Elevation of privilege | Exec while not `active` (stale/error session) escaping the state gate. **M:** active-only in both modes — advisory grants no exec allowance (`src/tools/dispatch.ts:233`); `docs/policy-reference.md:66-69`. Owner: policy/dispatcher. Test: non-active exec refusal cases. |

**OPEN (X14-O1):** the watchdog does not reach a process that detaches itself completely (clears environment, closes output pipes) — recorded in `docs/integration/omp.md:144`, restated here so this row does not over-claim containment. Needs A10 acceptance, same class as §3 Q1.

Corrections to existing rows: none — no scout evidence disproving an existing cell was received by this lane, so every row above (§1–§6) stands unaltered.

### X15 — Desktop state/attach/input + scoped Omp loading (T310c E/F; A10 co-signed 2026-12-01 for X15-O2)

Policy should: the desktop image stays refused until Phase 71+ admits it; Omp starts with no machine and reports disconnected; the machine loads only on desktop connect in the same Realm capability-driven; every attach/input refusal is audited; screen pixels never land in audit or logs (enforced Phase 75).

Guard today: NON-ADMISSION (`sandbox/Dockerfile.desktop` §NON-ADMISSION) — the sandbox create path, the session verifyInspect hardening check, and `realm doctor` refuse the desktop image; `API-DesktopAttach` 1.0.0 encodes the refusal (`/desktop/attach` 409, `/desktop/input` 409, only `/desktop/state` answers `refused-until-phase-71`). ADR-0019 records the binding (accepted, L2).

| STRIDE | Threat + mitigation |
|---|---|
| Spoofing | Unprivileged caller posing as an admitted desktop session. **M:** `/desktop/attach` 409-refuses with a catalogue code until Phase 71+ admission; admission is a recorded phase decision, never a caller claim. Owner: daemon/policy. Test: attach-refusal cases (Phase 71 proves the allow path). |
| Tampering | Attach receipt forged or delivered to the wrong session. **M:** allow-path receipt carries the policy decision plus token plus timeout with the per-call correlation id on both audit lines (dispatcher `#audited` pattern). Owner: dispatcher/audit. Test: receipt-join cases (Phase 71). |
| Repudiation | Refused attach/input unattributed. **M:** every 409 writes the admission line with the caller correlation id and the catalogue code (`REALM_NOT_ACTIVE`/`POLICY_DENIED`). Owner: audit. Test: refusal-audit cases. |
| Information disclosure | Screen pixels or session bytes in audit/log output. **M:** `/desktop/state` carries labels and admission only — 0 pixels, 0 session bytes; **OPEN (X15-O1):** pixel-redaction enforcement lands in Phase 75 (redaction tests must prove screen content never reaches audit lines or logs). Owner: audit. Test: redaction suite + Phase 75 desktop rows. |
| Denial of service | Machine load at Omp startup wedging startup past 60 s. **M:** scoped loading — Omp starts with no machine (`/desktop/state` answers disconnected); the machine loads only on desktop connect, bounded by the 30 s probe budget × 3 attempts; startup budget 60 s (NFR-P1-310c, A08 measures). Owner: omp/daemon. Test: startup-without-machine cases (AC-119). |
| Elevation of privilege | Capability-less input injection landing in the session. **M:** `/desktop/input` 409-refuses `POLICY_DENIED` without a capability token carrying the input capability; a token never widens policy (per X11 elevation row). Owner: capability/policy. Test: input-gate cases (Phase 72). |

**CLOSED (X15-O2):** RDP transport trust decided for Phase 71 — control-socket path only (`unix:///state/control.sock`, user-only dir 0700 / socket 0600); declared RDP port rejected, no network listeners opened beyond the control socket; capability token verified before any session byte flows, token never widens policy (per X11 elevation row); versioned receipt carries policy decision + capability-token hash (`isTokenHash` hex, raw token never persisted/logged/audited) + timeout + correlationId on both audit lines (dispatcher `#audited` pattern); budgets by symbol only (`DESKTOP_PROBE_BUDGET` per AC-118 via `attachProbeOk`, `DESKTOP_BOOT_BUDGET_MS` per AC-119). Owner: daemon/policy. Test: attach-refusal/receipt-join cases. `A10 co-sign: GRANTED 2026-12-01 (gate verdict CO-SIGN, six claims verified; implementation units open)` — X15-O1 (Phase 75) and X15-O3 (Phase 74) stay open.

Corrections to existing rows: none — every row above (§1–§6, X11–X14) stands unaltered.
