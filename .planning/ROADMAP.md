# Roadmap: Realm

## Overview

Realm moves from frozen contracts and documentation gates to a verified sandbox vertical slice, then to the host surfaces that expose it. Phase 1 freezes the shared contracts and the integration notes that gate every external dependency. Phase 2 builds the policy, state, and filesystem logic that needs no container. Phase 3 adds the rootless Podman container, OpenShell, AgentOS, and the Anda bridge behind the lifecycle controller. Phase 4 adds crash cleanup, default-deny egress, and the single tool dispatcher. Phase 5 exposes that dispatcher through the Omp plugin, MCP, and ACP. Phase 6 adds the standalone CLI, the daemon, and host packaging. Phase 7 documents the policy and records the security review before the first release.

Milestone v3.0, Containment by Default, makes the sandbox the place where a model's file mutations and commands run by default, and makes the sandbox and its files survive crashes and be observable. It has nine phases, 12 to 20, in three lanes that share no mutable state and may run in parallel; inside a lane the order is strict. The Omp lane (12, 15, 16) proves by a scripted-provider harness what Omp's extension API can enforce, adds zero-config onboarding with fail-closed as the default policy mode, and registers Realm's tools in Omp so that its built-in `write`, `edit` and `bash` are replaced or blocked in fail-closed mode. The runtime lane (14, 17, 18, 19) adds crash safety, a tamper-evident audit log with structured logs and metrics, one sandbox per project, and resume and checkpoint. The pipeline lane (13, 20) adds the quality and supply-chain ratchet, then splits and hardens the release job. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

Milestone v5.0, Cold attach, enforced capability tokens and evidence, makes `realm mcp` answer the MCP handshake before the sandbox is up so that hosts with a 30 second connect timeout connect on a cold start (Phase 33), turns capability tokens on by default as a breaking change with a migration path (Phase 34), backs the token claims with a non-root run, a memory-read probe and a live enforce proof (Phase 35), re-verifies the v1.0 live items this host can run (Phase 36), and removes the Anda bridge from the product spec by owner direction (Phase 37). It has five phases, 33 to 37, on release line 0.5.x; 34 depends on 33 and 35 on 34, while 36 and 37 are independent.

Milestone v6.0, Responsiveness, exec kill proof, host ids and evidence debt, tried to measure the Omp cold attach on a quiet host (Phase 38: outcome VOID, one valid run in six attempts), proves that a timed-out exec is killed and not merely finished (Phase 39), gives Muse Code, Prime Agent and Grok Build host ids so they work under the enforce default (Phase 40), finds and bounds the daemon teardown report `failedTeardowns=1` after about 30 s (Phase 41), pays the evidence debt of v5.0 (Phase 42), rehearses kimi and kimi-code (Phase 43), and, by the owner's decision of 2026-11-19 on the loaded-host evidence, corrects the responsiveness harness, makes the Omp attach lighter and later and runs a paired loaded A/B window that ended VOID (Phase 44). It has seven phases, 38 to 44, on release line 0.6.x; it shipped 2026-11-19 with OMPR-01 carried and OMPR-06 partial.

Milestone v7.0, Carried findings closure, closes the findings v6.0 carried, on release line 0.7.x. It gives the Omp cold-attach responsiveness a measurement that can yield a valid verdict on a shared host (a scoped-contention gate in place of the host load average, a deterministic in-process stall probe, alternating order, a frozen baseline validity bound) and resolves OMPR-01, OMPR-06 and OI-11 from its outcome (Phase 45), reproduces and fixes the failure of `realm up` right after a rapid stop, F-41-1 (Phase 46), root-causes the legacy kimi-cli production-tier failure and its environment forwarding, GAP-43-01 (Phase 47), and closes the Grok Build attribution, GAP-40-01, with production tiers for Muse Code, Prime Agent and Grok Build (Phase 48). It has four phases, 45 to 48, which are independent in code and queue for the shared live window.
Milestone v8.0, Shared sandboxes and durable recovery, retests the eight requirements v7.0 carried and sketches the shared-sandbox steps, on release line 0.8.x. It recalibrates the Omp measurement after the bracket-arithmetic fix so a bound can be frozen (Phase 49), fixes the Grok harness defect GAP-48-03 and reruns the live Grok attach and production tier (Phase 50), reruns the stop-then-up windows for F-41-1 to the iteration bar (Phase 51), establishes or narrows the legacy kimi GAP-43-03 cause (Phase 52), and, as owner-approved (HITL) scope, freezes designs for concurrent sandbox binding (Phase 53) and durable workspace snapshots (Phase 54). It has six phases, 49 to 54; the four retest phases are independent in code and queue for the shared live window, and the two design phases produce frozen designs only.
Milestone v9.0, Doctor health and concurrent binding, adds the Omp plugin health check to `realm doctor` with its runbook (Phase 55), establishes and bounds the F-51-1 dirty-stop cause (Phase 56), retests the two host-evidence items v8.0 carried (HTIER-01 attribution, Phase 57; KIMV-02 recorder fix and rerun, Phase 58), and implements concurrent binding on the frozen Phase 53 design once the owner ratifies it (Phase 59), on release line 0.9.x. It has five phases, 55 to 59; Phases 56, 57 and 58 queue for the shared live window, Phase 55 is hermetic-first, and Phase 59 is gated on the Phase 53 ratification.
Milestone v10.0, Prove containment, bound footprint, template gates, proves the fail-closed guarantee with a Podman-gated escape suite and dated live receipts, or narrows the README claim to match them (Phase 60), measures Omp cold-attach latency with a budget SLO and a regression check (Phase 61), bounds disk and state with inventory, quotas, eviction and visibility (Phase 62), automates recovery drills with sabotage detection (Phase 63), traces the correlation id end to end (Phase 64), exports the verification template with sibling review (Phase 65), and stress-harnesses multi-worktree reconciliation (Phase 66), on release line 0.10.x. It has seven phases, 60 to 66; Phase 60 is hermetic-first with Podman-gated proofs, and Phases 61 and 63 queue for the shared live window.
Milestone v11.0, Linux desktop in the sandbox, puts an RDP Linux desktop on Ubuntu LTS inside the digest-pinned sandbox for Autonogrammer-agent programmatic control and a human browser viewer from the start (Phase 70: image proof; Phase 71: display transport; Phase 72: input path), agrees the Autonogrammer MCP contract with the consumer side out of scope (Phase 73), adds the human viewer (Phase 74), hardens with threat-model rows and audit redaction (Phase 75), and exports docs plus verification template (Phase 76), on release line 0.11.x. It has seven phases, 70 to 76; Phase 70 is hermetic-first (reproducible image + headless screenshot), and Phases 71 and 73 queue for the shared live window. Persistent workspace volumes (orphan cleanup + quota handling) per D-v11-8; clipboard/file transfer denied by default, no GPU/audio.

Milestone v12.0, The sandbox joins the loop, connects Realm to the Graph State Phase Loop it currently parallels in private (Phase 77: graph dialect published — attach-time graph binding, anchor record v2, mapping doc + table), schedules the hermetic/live debt and measures cold attach (Phase 78: live-debt register + attach SLO drill), makes tenants first-class in the records (Phase 79: tenancy binding, structured refusals, per-tenancy quotas), pins the three FSMs to one conformance table (Phase 80), coordinates Substrate and Realm checkpoints (Phase 81: pair record + joint restore lookup), closes the containment proof question (Phase 82: escape suite + narrowed claims), prices desktop capacity (Phase 83: capacity record + orphan reaping + admission honesty), and exports the verification discipline as a kit (Phase 84: floors + mutation + drills + receipts, dogfooded), on release line 0.12.x. It has eight phases, 77 to 84; Phases 78, 82 and 83 queue for the shared live window. Every join is by record and publication only: Realm gains no outbound clients (fail-closed stays the default).

Coverage: 46/46 v1 requirements mapped, each to exactly one phase. v2.0 adds 8 requirements (HOST-01..03, OMP-LIVE-01..04, UI-01), mapped to phases 8 to 10. The production isolation build adds 31 PRD requirements, mapped to phases 9.1 to 9.6. v3.0 adds 52 requirements (HARN, QR, CRASH, ONB, DEF, OMPX, OBS, MULTI, RES, REL) mapped to phases 12 to 20.

## Milestones

- 🗄 **v1.0 provisional** — Phases 1 to 7 (archived in `milestones/`)
- 🗄 **v2.0 Host Adapters, Live Verification and Production Isolation** — Phases 8 to 11 (shipped as releases 0.2.0 and 0.2.1 on 2026-10-29; archived in `milestones/`)
- 🗄 **v3.0 Containment by Default** — Phases 12 to 26 (shipped 2026-11-17, release line 0.3.x; archived in `milestones/v3.0-ROADMAP.md`)
- 🗄 **v4.0 Anda removal, MCP hardening and production boot proof** — Phases 27 to 32 (shipped 2026-11-18, release line 0.4.x; archived in `milestones/v4.0-ROADMAP.md`)
- 🗄 **v5.0 Cold attach, enforced capability tokens and evidence** — Phases 33 to 37 (shipped 2026-11-18, release line 0.5.x; archived in `milestones/v5.0-ROADMAP.md`)
- 🗄 **v6.0 Responsiveness, exec kill proof, host ids and evidence debt** — Phases 38 to 44 (shipped 2026-11-19, release line 0.6.x; archived in `milestones/v6.0-ROADMAP.md`)
- ✅ **v7.0 Carried findings closure** — Phases 45 to 48 (shipped 2026-11-19, release line 0.7.x; audit `.planning/v7.0-MILESTONE-AUDIT.md`, passed with accepted limitations)
- ✅ **v8.0 Shared sandboxes and durable recovery** — Phases 49 to 54 (shipped 2026-11-19, release line 0.8.x; audit `.planning/v8.0-MILESTONE-AUDIT.md`, passed with accepted limitations)
- ✅ **v9.0 Doctor health and concurrent binding** — Phases 55 to 59 (shipped 2026-11-28, release line 0.9.x; audit `.planning/v9.0-MILESTONE-AUDIT.md`, passed with accepted limitations)
- ✅ **v10.0 Prove containment, bound footprint, template gates** — Phases 60 to 66 (shipped 2026-11-29, release line 0.10.x; audit `.planning/v10.0-MILESTONE-AUDIT.md`, passed with accepted limitations)
- ✅ **v11.0 Linux desktop in the sandbox** — Phases 70 to 76 (phases complete 2026-12-04, release line 0.11.x; audit `.planning/v11.0-MILESTONE-AUDIT.md`, hermetic passed with live windows carried)
- ✅ **v12.0 The sandbox joins the loop** — Phases 77 to 84 (phases complete 2026-12-04, release line 0.12.x; audit `.planning/v12.0-MILESTONE-AUDIT.md`, hermetic passed with live halves carried)
- ✅ **v13.0 Hardening, live proof and the Muse connector** — Phases 85 to 89 (shipped 2026-12-10 with accepted limitations, release line 0.13.x; audit `.planning/v13.0-MILESTONE-AUDIT.md`)
- ✅ **v14.0 Capacity, command suite, WEB3 checkpointing and TEE hardening** — Phases 90 to 93 (shipped 2026-12-11 with accepted limitations, release line 0.14.x; audit `.planning/v14.0-MILESTONE-AUDIT.md`)
- ✅ **v15.0 Self-healing, concurrent tools, knowledge in the flow** — Phases 94 to 98 (shipped 2026-12-14 with accepted limitations, release line 0.15.x; audit `.planning/v15.0-MILESTONE-AUDIT.md`)
- ✅ **v16.0 Dev tools inside Realm** — Phase 99 (shipped 2026-12-14 with accepted limitations, release line 0.16.x; audit `.planning/v16.0-MILESTONE-AUDIT.md`)
- ✅ **v17.0 Sandbox home access** — Phase 100 (shipped 2026-12-15, release line 0.17.x; audit `.planning/v17.0-MILESTONE-AUDIT.md`)
- 🚧 **v18.0 Remote Muse connector** — Phases 101-106 (in progress from 2026-12-15; release line 0.18.x)
- 🚀 **v19.0 Multi-agent Realm fabric** — Phases 119 to 125 (planned 2026-12-28; release line 0.19.x)

## Phases

<details>
<summary>🗄 v1.0 provisional, phases 1 to 7: ARCHIVED (full record in milestones/v1.0-ROADMAP.md and milestones/v1.0-phases)</summary>

- [x] **Phase 1: Scaffold and Frozen Contracts** - Strict ESM package, test runner, frozen contracts, and integration gate notes — Complete (verification passed; tooling format gap noted)
- [x] **Phase 2: Policy, State, and Filesystem Lockdown** - Policy engine, state machine, event bus, path and write safety, audit redaction, session store, doctor core — Complete (verification passed)
- [x] **Phase 3: Container Runtime and Bridges** - Rootless Podman, OpenShell, AgentOS adapters, Anda bridge, and the lifecycle controller — Complete (verification passed with gated live items; live items deferred)
- [x] **Phase 4: Reaper, Egress Guard, and Shared Dispatcher** - Orphan reaping, default-deny egress, timeouts, and the single tool dispatcher — Complete (verification deferred: human)
- [x] **Phase 5: Omp Plugin, MCP, and ACP Surfaces** - Detached Omp autostart, status indicator, retry command, and MCP and ACP over one contract — Complete (verification deferred: human)
- [x] **Phase 6: CLI, Daemon, and Host Packaging** - realm up, down, status, doctor, control channel, and host config snippets — Complete (verification deferred: human — 06-VERIFICATION.md, 5/5 must-haves, 6 live items)
- [x] **Phase 7: Policy Reference and Security Review** - Policy reference, security review, and supply-chain review before first release — Complete (verification deferred: human — 07-VERIFICATION.md, 9/9 must-haves, 5 human items)

</details>

<details>
<summary>🗄 v1.0 provisional, phases 1 to 7: ARCHIVED (detail blocks kept here for reference; full record in milestones/v1.0-ROADMAP.md)</summary>

### Phase 1: Scaffold and Frozen Contracts

**Goal:** The repo is a strict ESM TypeScript package with working quality scripts, and every shared contract and integration gate exists before any module code is written.
**Mode:** mvp
**Depends on:** Nothing (first phase)
**Requirements:** FOUND-01, FOUND-02, FOUND-03, QUAL-01
**Success Criteria** (what must be TRUE):
  1. A developer can run the typecheck, lint, test, and build scripts on the ESM strict-mode package, and each one completes with no suppressed errors.
  2. The state table, typed error catalogue, tool schema, session-record schema, and policy schema exist at their specified paths, and contract tests show each schema rejecting a sample invalid input.
  3. Integration notes exist under `docs/integration/` for agentos.md, podman.md, openshell.md, anda.md, omp.md, mcp.md, acp.md, and hosts.md, each citing its official URL and read date, and no integration module exists in the repo without its note.
  4. Every async boundary in the scaffold has a timeout, every error carries a machine-readable code and a human-readable reason, and no silent catch blocks exist.

**Plans**: TBD

### Phase 2: Policy, State, and Filesystem Lockdown

**Goal:** Policy, the six-state machine, the event bus, filesystem safety, audit redaction, the session store, and the doctor core all work and are tested with no container present.
**Mode:** mvp
**Depends on:** Phase 1
**Requirements:** CORE-01, CORE-02, CORE-03, CORE-04, CORE-06, FS-01, FS-02, FS-03, FS-04, FS-05, RT-07, TOOL-01, TOOL-02, AUD-01, AUD-02, QUAL-02
**Success Criteria** (what must be TRUE):
  1. State-machine tests cover every allowed and every rejected transition among unbound, connecting, active, degraded, error, and stopping, and each rejected transition returns `REALM_INVALID_TRANSITION`.
  2. The state displays as exactly one of "realm active" or "realm disconnected" from one shared mapping, and every transition publishes an event carrying its reason and last-transition time.
  3. Policy defaults to advisory mode, fail-closed is set per project, `shellEnabled` defaults to false so shell-mode exec is rejected with `SHELL_NOT_ALLOWED`, and tool inputs with unknown keys are rejected with `SCHEMA_INVALID`.
  4. A path that escapes a workspace root, including through a symlink, is rejected with `PATH_ESCAPE`; a credential-shaped path is rejected with `CREDENTIAL_PATH_DENIED` unless the allowlist permits it; a write blocked by a held advisory lock fails with `LOCK_CONFLICT` and leaves the file unchanged; an interrupted atomic write leaves the original file intact and reports `WRITE_NOT_ATOMIC`.
  5. Repeating any lifecycle operation (create, start, health probe, attach, detach, stop, destroy) against the fake runtime returns the same state without duplicating resources, and audit log entries are redacted with no host secrets or environment variables present.

**Plans**: TBD

### Phase 3: Container Runtime and Bridges

**Goal:** Realm runs a rootless, hardened Podman container with OpenShell and AgentOS, reaches Anda through the bridge, and gates file-mutating tools through the lifecycle controller.
**Mode:** mvp
**Depends on:** Phase 2
**Requirements:** CORE-05, RT-01, RT-02, RT-03, RT-04, RT-09, ANDA-01, ANDA-02, ANDA-03, ANDA-04
**Success Criteria** (what must be TRUE):
  1. A file-mutating tool call in a non-active state returns a structured error in required mode, proceeds with a visible warning in advisory mode, and never hangs in either mode.
  2. The prerequisite probe reports `PODMAN_MISSING` or `PODMAN_MACHINE_DOWN` with a human-readable reason, and a running realm container is rootless, digest-pinned, non-privileged, has all capabilities dropped except verified ones, uses a read-only root filesystem with tmpfs scratch space, enforces CPU, memory, and PID limits, and mounts only the bound workspace and the realm state directory.
  3. All agent execution runs through OpenShell inside the container, and AgentOS is managed only through its supported API, restarting with bounded backoff and reporting `AGENTOS_CRASH_LOOP` after the maximum attempts.
  4. The TypeScript Anda client completes a version handshake, a mismatch fails with `ANDA_VERSION_MISMATCH`, and an unreachable bridge reports `ANDA_UNREACHABLE`, moves the state to degraded, and retries in the background with bounded exponential backoff and jitter; the chosen boundary is recorded in `docs/integration/anda-decision.md`.
  5. `realm down` removes every container carrying the realm label and returns the state to disconnected with zero orphan containers, and Podman-gated integration tests skip with a stated reason while Podman is below 5.x (the local Podman 4.9.3 install is not changed).

**Plans**: 10 plans (waves 1-4)
Plans:
- [ ] 03-01-PLAN.md — wave 1 — backoff schedule plus BridgePort contract (ANDA-03, RT-04)
- [ ] 03-02-PLAN.md — wave 1 — version move, Podman probe, RuntimeConfig validation (RT-02, RT-01)
- [ ] 03-03-PLAN.md — wave 1 — Anda shape check, anda-decision and runtime-decision notes (ANDA-01, ANDA-04)
- [ ] 03-04-PLAN.md — wave 1 — closed libpod client and fake socket server (RT-03, RT-09)
- [ ] 03-05-PLAN.md — wave 2 — OpenShell argv, policy document, idempotent runner (RT-03)
- [ ] 03-06-PLAN.md — wave 2 — Anda bridge handshake and reconnect (ANDA-02, ANDA-03)
- [ ] 03-07-PLAN.md — wave 2 — AgentOS supervisor and hardening verifier (RT-04, RT-01)
- [ ] 03-08-PLAN.md — wave 3 — session execution, down sweep, no-bypass proof (RT-01, RT-03, RT-09, CORE-06)
- [ ] 03-09-PLAN.md — wave 3 — mutation gate, controller bridge wiring, caller migration (CORE-05, ANDA-03)
- [ ] 03-10-PLAN.md — wave 4 — doctor checks, Podman gate bodies, taxonomy (RT-02, RT-01, RT-03, RT-09, ANDA-02)

### Phase 4: Reaper, Egress Guard, and Shared Dispatcher

**Goal:** Crashed sessions leave nothing behind, the container can reach only allowlisted hosts, and every tool call passes through one dispatcher.
**Mode:** mvp
**Depends on:** Phase 3
**Requirements:** RT-05, RT-08, TOOL-03, TOOL-04
**Success Criteria** (what must be TRUE):
  1. After a crash during `realm up`, the next start reaps containers carrying the realm label and stale session records, and no orphaned container remains.
  2. From inside the container, a request to a non-allowlisted host fails, only configured host and port pairs succeed, IPv6 is disabled, and a configuration that requests host networking is rejected at config load.
  3. Every tool call passes schema validation, state check, lock check, and audit logging in the single shared dispatcher before any sandbox call is made.
  4. A tool call that exceeds its timeout returns `TOOL_TIMEOUT`, and a call made while the state is connecting waits no longer than the bounded queue wait before it is returned.

**Plans**: 7 plans (waves 1-4)
Plans:
**Wave 1**
- [ ] 04-01-PLAN.md — wave 1 — egress validator and renderer (RT-05)
- [ ] 04-02-PLAN.md — wave 1 — sweep move, store list, startup reaper (RT-08)

**Wave 2** *(blocked on Wave 1 completion)*
- [ ] 04-03-PLAN.md — wave 2 — OpenShell egress wiring, config refusals, exec argv, bounded capture types (RT-05)
- [ ] 04-04-PLAN.md — wave 2 — workspace handlers, audit phase field, no-bypass guard (TOOL-03)

**Wave 3** *(blocked on Wave 2 completion)*
- [ ] 04-05-PLAN.md — wave 3 — bounded exec capture and egress plumbing in session-execution (TOOL-03)
- [ ] 04-06-PLAN.md — wave 3 — ToolDispatcher pipeline, queue and timeout, routing proof (TOOL-03, TOOL-04)

**Wave 4** *(blocked on Wave 3 completion)*
- [ ] 04-07-PLAN.md — wave 4 — gated live bodies, taxonomy, decision-note section (RT-05, RT-08, TOOL-03, TOOL-04)

### Phase 5: Omp Plugin, MCP, and ACP Surfaces

**Goal:** Omp sessions autostart the realm within a startup budget and show its state, and MCP and ACP expose the same tool logic through the shared dispatcher.
**Mode:** mvp
**Depends on:** Phase 4
**Requirements:** TOOL-05, OMP-01, OMP-02, OMP-03, OMP-04, OMP-05
**Success Criteria** (what must be TRUE):
  1. On each Omp session start with realm configured, the plugin starts or attaches to the realm detached from the UI within `startupBudgetMs`; on overrun the state settles to disconnected with reason `STARTUP_BUDGET_EXCEEDED` and the session continues.
  2. The Omp status indicator shows exactly one label, "realm active" or "realm disconnected", at launch and on every transition, using a text label and a color cue that is readable without color, and its tooltip shows the current reason and the time of the last transition.
  3. The retry command moves disconnected or error to connecting, and then to active or error.
  4. While disconnected, a file write is refused in required mode or proceeds with a visible warning in advisory mode; no file mutation is silently performed outside the realm.
  5. The same tool call returns equivalent results through MCP and through ACP, verified by contract tests, and neither the MCP server nor the ACP adapter contains tool logic.

**Plans**: TBD

### Phase 6: CLI, Daemon, and Host Packaging

**Goal:** Developers run `realm up`, `down`, `status`, and `doctor` from a standalone CLI backed by a long-running local daemon, and each supported host has a config snippet.
**Mode:** mvp
**Depends on:** Phase 5
**Requirements:** RT-06, CLI-01, CLI-02, CLI-03, CLI-04
**Success Criteria** (what must be TRUE):
  1. A developer runs `realm up`, then `realm status` reports realm active, and `realm down` returns the status to realm disconnected, all through the standalone CLI and its long-running local daemon.
  2. With Podman missing, `realm up` reports disconnected with reason `PODMAN_MISSING` and exits without hanging.
  3. `realm doctor` lists Podman, Podman version, machine state, OpenShell, AgentOS, the Anda bridge, the policy file, and the control channel, each with its status and the fix for every failing item.
  4. The host-to-daemon control channel is a user-only Unix socket (directory 0700, socket 0600) under the realm state directory, and neither that socket nor any Podman or Docker socket is visible inside the container.
  5. Config snippets exist under `docs/hosts/snippets/` for Omp, Muse Code, Claude Code, Grok Build, and Hermes Agent, and each matches its host note in `docs/integration/hosts.md`.

**Plans**: TBD

### Phase 7: Policy Reference and Security Review

**Goal:** Every policy key is documented and the security and supply-chain reviews are recorded before the first release.
**Mode:** mvp
**Depends on:** Phase 6
**Requirements:** QUAL-03
**Success Criteria** (what must be TRUE):
  1. The policy reference documents every policy key (workspace roots, credential allowlist, egress allowlist, mode, `shellEnabled`, `startupBudgetMs`, `toolQueueMs`) with its default value and its effect.
  2. A security review and a dependency and supply-chain review are recorded in the repo, and both are complete before the first release is cut.

**Plans**: TBD

</details>

<details>
<summary>🗄 v2.0 Host Adapters, Live Verification and Production Isolation, phases 8 to 11: ARCHIVED (full record in milestones/v2.0-ROADMAP.md and milestones/v2.0-phases; audit in milestones/v2.0-MILESTONE-AUDIT.md)</summary>

- [x] **Phase 8: Host Adapter Bundles** - Claude Code and Grok Build, Muse Code, Hermes Agent, Prime Agent, and Omp manifests, each checked by its host's own validator in an isolated directory (HOST-01, HOST-02)
- [x] **Phase 9: Live Omp Verification** - A live Omp session attaches, reports a truthful disconnected status with its reason, retries, and leaves the daemon running on shutdown (OMP-LIVE-01 to OMP-LIVE-04, UI-01) — Complete (2026-10-28: OMP-LIVE-01 to -04 met live on the final build; UI-01 is a recorded limitation)
- [x] **Phase 9.1: Host Prerequisites and Production Gateway** - Rootless realm-account runtime with delegated limits and a production TLS and JWT gateway (PRD-HOST-01, PRD-HOST-02, PRD-GW-01, PRD-GW-02) — Complete (2026-10-25: T1 to T9 evidence; T6 reboot PASS)
- [x] **Phase 9.2: Native Enforcement Helper** - Source-built static helper applying no_new_privs, Landlock, and seccomp, fail closed (PRD-ENF-01 to PRD-ENF-03) — Superseded (owner decision 2026-10-28: the runtime's own policy is the enforcement authority and the helper was removed; recoverable at commit 497b63f; PRD-ENF-03 met live as amended)
- [x] **Phase 9.3: Hardened Container Lifecycle** - Create, verify with the 14 checks, and remove the sandbox container; startup sweep (PRD-CTR-01 to PRD-CTR-05) — Complete, VERIFIED_WITH_GAPS (live acceptance 1, 4, 5, 6, 7 PASS on the committed tree; acceptance 2 and 3 unit-verified, live NOT RUN)
- [x] **Phase 9.4: Compute Driver gRPC** - Realm-owned ComputeDriver server on a user-only socket; admission matches the gateway (PRD-DRV-01 to PRD-DRV-03, PRD-GW-03, PRD-LIB-01) — Complete, VERIFIED (2026-10-25: gateway connected live; limits carried to 9.5: Ready state, PD-08 live, AuthenticateSandbox)
- [x] **Phase 9.5: Isolation Backend and Sandbox Protocol** - No workload before StartAgent; mediated egress and DNS (PRD-ISO-01 to PRD-ISO-06, PRD-SUP-01, PRD-GW-04) — Complete on the amended built-in path (owner, 2026-10-26); live checks for Landlock, egress, frames, and restart move to 9.6
- [x] **Phase 9.6: Integration, Live Proof, and Cutover** - Gated live suite, realm up and down proof, docs, clean cutover (PRD-TST-01 to PRD-TST-03, PRD-OMP-01, PRD-DOC-01, PRD-CLEAN-01) — Complete (2026-10-28: six live scenarios 28 of 28 at d2db549; OMP-LIVE-01, -03, -04 verified live; PRD-DRV-01 amendment and the review findings await owner decisions)
- [x] **Phase 9.7: Review-Finding Remediation** - A10 boundary and A18 supply-chain findings fixed or recorded, truthful status when the runner dies, live-gated requirements closed (REM-01 to REM-05) — Complete (2026-10-28: nine live scenarios 31 of 31 on the rebuilt image; three defects found by the live proof were fixed; the RT-04 wording was amended by the owner to match ruling N1; the other owner decisions are listed in 09.7-VERIFICATION.md)
- [x] **Phase 10: Docs, Packaging, and Release 0.2.0** - Host docs and snippets, MCP smoke check, pack assertions for each bundle, changelog, PR to main, and release 0.2.0 (HOST-03), completed 2026-10-29
- [x] **Phase 11: Milestone v2.0 Close** - Milestone completion after a gsd-tools dry run, with scratch profiles and worktrees removed — Complete (2026-10-29: the audit found and fixed five defects in the released build, release 0.2.1; the milestone was completed with eight requirements carried)

</details>

### ✅ v3.0 Containment by Default (Shipped 2026-11-17)

**Milestone Goal:** A model working through Omp does its file mutations and commands inside the sandbox by default; the sandbox and its files survive crashes; an operator can see what happened, prove the audit log is intact, and ship with provenance and a rollback path.

**Recovery status (2026-10-31):** `Trealm31-gsd-records`, execution correlation `ut-mvvowl70-29165019`. First joined wave is EDIT ONLY: parent verifies after all owners land; no dependent dispatch, checker/gate run, completion SUMMARY/VERIFICATION, commit or milestone transition here. Existing phase12/13/14/15/17 plans are reused, not discarded. New phase16/18/19/20 context/plan pairs fill missing artifacts; all nine phases remain incomplete. `phases/RECOVERY-2026-10-31.md` maps all52 requirements to code units and exact parent P0/P12–P20 evidence, distinguishing implemented-unverified, genuine missing code, live-gated, historical/decision-recorded and owner-excluded.

- [x] **Phase 12: Scripted-provider harness and Omp enforcement spike** - A gated harness drives a live Omp through a scripted provider in three cases, the spike answers what the extension API can enforce, and OMP-05 is recorded complete on that evidence (HARN-01..04, OMPX-01) (completed 2026-11-14)
- [x] **Phase 13: Quality ratchet** - Dependency audit and Dependabot, pack checks, coverage floors, de-flaked timing tests, property tests, and a scheduled mutation run (QR-01..08) (completed 2026-11-15)
- [x] **Phase 14: Crash-safety pack** - Orphan temp-file sweep, audit reconciliation, durable record deletion, a visible reap, real-SIGKILL tests, the cause code across the daemon, and retry after a lost container (CRASH-01..07) (completed 2026-11-14)
- [x] **Phase 15: Zero-config onboarding and fail-closed default** - `realm init`, `doctor --fix`, driver roots in `config.json`, an allowlisted daemon environment, a verified Omp install path, and fail-closed as the default policy mode (ONB-01..07, DEF-01..02) (completed 2026-11-14)
- [x] **Phase 16: Omp runs in the sandbox** - Realm's tools are registered in Omp, and in fail-closed mode the built-in `write`, `edit` and `bash` are removed or blocked by the mechanism the spike proved (OMPX-02..05) (completed 2026-11-15)
- [x] **Phase 17: Observability and tamper-evident audit** - A hash-chained audit log with `realm audit verify`, structured logs with correlation ids, counters over the control socket, and a distinct code for gateway or driver loss (OBS-01..04) (completed 2026-11-15)
- [x] **Phase 18: Per-project sandboxes** - One session, sandbox, audit file and lock table per project workspace under the configured roots (MULTI-01..06) (completed 2026-11-15)
- [x] **Phase 19: Resume and checkpoint** - A surviving sandbox that passes the hardening verifier is re-adopted after a daemon restart, a session-owned scratch volume, and workspace snapshot and restore (RES-01..05) (completed 2026-11-16)
- [x] **Phase 20: Release pipeline hardening** - Unprivileged build job and privileged publish job, build provenance attestation, a rollback workflow, and a changelog filter for removed features (REL-01..04) (completed 2026-11-17)
- [x] **Phase 21: Host plugin contract and installer** - A shared host plugin contract (manifest, capability grants mapped to the existing policy gates, boot-hook port, installer engine) and a declarative table of Omp plus the 18 GSD Core runtimes, driven by a `realm host` CLI and a doctor check, proven on fixture hosts.
- [x] **Phase 22: Omp plugin on boot** - Omp is the reference implementation of the host contract: it consumes `src/host/boot.ts`, passes the boot conformance harness, installs through `realm host install omp`, and opens Realm (daemon, sandbox) when an installed Omp session starts, even for the compiled Bun Omp.
- [x] **Phase 23: Boot integration for host plugins** - Every supported host opens Realm on boot through one shared boot contract: a single attach implementation, a production boot driver for the stdio (MCP/ACP) hosts, per-host presence markers, a daemon-side boot report with audit and metrics, per-host failure isolation and teardown that never sends `down`.
- [x] **Phase 24: Host adapters wave 1: Claude Code, OpenCode, Codex, Kimi CLI** - Real install recipes for Claude Code, OpenCode, Codex and Kimi CLI (plus a same-shaped Kimi Code row), built on an engine extended for per-host home roles, a TOML table guard and honest status, proven on fixture hosts, with gated live rehearsals and a stated evidence tier per host.
- [x] **Phase 25: Host adapters wave 2: remaining GSD Core runtimes** - The remaining GSD Core runtimes get config-only recipes where their config is documented (ten hosts; the owner approved deferring windsurf, trae and zcode), with a shadow guard and a YAML owned-key kind, fixture proofs, gated live validator tiers where a host is available, and docs that state the evidence tier per host.
- [x] **Phase 26: Plugin contract tests, boot tests and author docs** - A cross-host contract checker proven by seeded defects, a real-daemon boot matrix over every stdio host, conformance mutants for the uncovered boot cases, a plugin author guide, a support matrix that a test keeps in step with the runtime table, and one tracked gaps page for the phase 21 to 25 residuals.

### ✅ v4.0 Anda removal, MCP hardening and production boot proof (Shipped 2026-11-18)

**Milestone Goal:** The Anda bridge is removed, `realm mcp` advertises tool annotations, per-session capability tokens exist for stdio hosts, and the wave 1 hosts are rehearsed against the production stack.

- [x] **Phase 27: Anda disposition and v4.0 requirement closure** - Every open Anda item is closed by a recorded owner decision: ANDA-01 to ANDA-04, the Phase 3 Anda items and OQ-P3-11 are dispositioned as removed, the v2.0 carry list is reconciled, and the replacement research is the published rationale. (completed 2026-11-17)
- [x] **Phase 28: Remove the Anda bridge** - The Anda bridge is removed with a clean cutover: no `andaUrl` key, no `ANDA_UNREACHABLE` or `ANDA_VERSION_MISMATCH` codes, no degraded state, no doctor check or docs for it, and the release carries a breaking-change note. (completed 2026-11-17)
- [x] **Phase 29: MCP tool annotations** - `realm mcp` advertises MCP tool annotations (read-only, destructive, idempotent, open-world) for every Realm tool, verified against the protocol revisions it serves. (completed 2026-11-17)
- [x] **Phase 30: Capability token spike** - A bounded spike answers whether a per-session capability token (least privilege and audit attribution for stdio hosts) is worth building, with a recorded build or drop decision; no production code unless the decision is build. (completed 2026-11-18)
- [x] **Phase 31: Production-stack boot rehearsals for wave 1 hosts** - The wave 1 hosts that can run on this account's Podman 5.x stack boot Realm through their own CLI against the production stack, with results or named gaps recorded. (completed 2026-11-18)
- [x] **Phase 32: Capability tokens for stdio hosts** - Per-session, per-host HMAC capability tokens minted by the daemon and carried by stdio hosts, verified before dispatch and fail-closed together with policy, with per-host profiles, audit attribution, key rotation and a doctor check, and an honest record of what they do not stop (owner override of the Phase 30 outcome, 2026-11-17). (completed 2026-11-18)

### ✅ v5.0 Cold attach, enforced capability tokens and evidence (Shipped 2026-11-18)

**Milestone Goal:** `realm mcp` connects on a cold start, capability tokens are enforced by default with a migration path, the token claims have live and non-root evidence, the v1.0 live items this host can run are re-verified, and the product spec no longer describes the Anda bridge.

- [x] **Phase 33: Cold attach** - `realm mcp` answers the MCP handshake (`initialize`, `server/discover`, `tools/list`) before `ensure` and `up` complete and reports the realm as not active until the session is ready, so hosts with a 30 s connect timeout connect on a cold start; tool calls fail closed until ready; closes GAP-31-04 and re-proves claude, opencode and codex cold. (completed 2026-11-18)
- [x] **Phase 34: Capability tokens enforce by default** - `capabilityTokens.mode` defaults to `enforce` (a breaking change: stale or unlabelled clients are refused), with a documented opt-out, doctor guidance, a clear refusal message, every in-repo client attaching, and docs and tests updated. (completed 2026-11-18)
- [x] **Phase 35: Capability token evidence** - A non-root end-to-end run of the token tests on a `ptrace_scope` 1 host, the `/proc/PID/mem` probe run as a non-root non-descendant same-uid process with the result recorded, and a live enforce proof on the production stack with claude via the daemon, audit lines carrying host and kid. (completed 2026-11-18)
- [x] **Phase 36: Live re-verification of the v1.0 open items** - The v1.0 live items this host can do (doctor and control-socket live modes, two reaper live checks, Muse Code and Hermes loading, Omp responsiveness) are re-verified with dated evidence or carried with a named reason; the Anda live handshake and licence items are closed as dropped by D-27-01. (completed 2026-11-18)
- [x] **Phase 37: Spec update** - `docs/specs/realm-spec.xml` no longer describes the Anda bridge and no longer requires `andaUrl` or the degraded state, as an owner-directed edit of 2026-11-18 recorded in the pull request; all other spec content is kept. (completed 2026-11-18)

### ✅ v6.0 Responsiveness, exec kill proof, host ids and evidence debt (Shipped 2026-11-19)

**Milestone Goal:** The Omp cold attach is measured and, if needed, made non-blocking; a timed-out exec is proved dead; Muse Code, Prime Agent and Grok Build work under the enforce default; the daemon teardown report is explained and fixed; the v5.0 evidence debt is paid; and kimi and kimi-code are rehearsed or have named blockers. **Outcome (2026-11-19):** shipped with accepted limitations, listed in `milestones/v6.0-MILESTONE-AUDIT.md`: OMPR-01 carried (Phase 38 ended VOID with one valid quiet-host run), OMPR-06 partial (Phase 44, the paired loaded window ended VOID with three valid pairs of five), and recorded partials for HOSTID-02 and DEBT-03. The owner took the loaded evidence for the Omp change and accepted the limitations on completing the milestone.

- [x] **Phase 38: Omp responsiveness during cold attach** - `get_state` is measured across the Omp cold attach on a quiet host with the existing harness, the Omp extension path is made non-blocking if the measurement exceeds the thresholds, and the numbers are recorded either way (OI-11). (completed 2026-11-19)
- [x] **Phase 39: Timed-out exec kill proof** - A live closeout test shows that a sleeper outliving the timeout window is dead, not merely finished, after `TOOL_TIMEOUT`, by a proof independent of the sleeper's own run time; the kill path is fixed if the sleeper survives (finding F-3). (completed 2026-11-18)
- [x] **Phase 40: Host ids for Muse Code, Prime Agent and Grok Build** - The three hosts get host ids and manifests, recipes or launcher labels so they attach under the enforce default, `GAP-34-01` is closed, and the contract checker, the support matrix and the docs agree. (completed 2026-11-18)
- [x] **Phase 41: Daemon teardown flake** - The report `daemon.stopped code=REALM_STOPPING failedTeardowns=1` after about 30 s in a stop with a sandbox container is reproduced, its cause found, and the fix or bound proved by a hermetic test and a live run. (completed 2026-11-18)
- [x] **Phase 42: Evidence debt** - The whole unit suite runs as uid 5002 (EVID-01 Set B), and a script under `scripts/check` reports breaking commit subjects without the `!` marker on a pull request range, report-only where enforcement needs a workflow change. (completed 2026-11-19)
- [x] **Phase 43: Kimi and kimi-code rehearsal** - Both CLIs are installed in a scratch location outside the repository and run through the validator and production tiers as for claude, opencode and codex, with results or named blockers recorded (GAP-24-02). (completed 2026-11-18)
- [x] **Phase 44: Omp non-blocking cold attach (owner-directed from loaded-host evidence)** - The Omp extension path is made lighter and later at the start of the attach (the daemon-launch module split so the extension no longer loads the CLI graph, the attach started one turn after the session handler), the responsiveness harness reads its verdict from the Omp ready frame with a labelled control-relative secondary measure, and the change is re-proved by a paired before/after comparison on the loaded host, labelled loaded and paired, on the owner's override of the VOID outcome of Phase 38 (D-44-01, 2026-11-18/19). (completed 2026-11-19)

### ✅ v7.0 Carried findings closure (Shipped 2026-11-19)

**Milestone Goal:** Every finding v6.0 carried is closed with evidence or stays carried with a stated, tested reason: the Omp responsiveness gets a valid measurement (OMPR-01, OMPR-06, OI-11), `realm up` after a rapid stop no longer fails (F-41-1), the legacy kimi production-tier failure and its environment forwarding are root-caused (GAP-43-03, GAP-43-01), and Grok Build is attributed to itself while Muse Code, Prime Agent and Grok Build reach a production tier or have a named blocker (GAP-40-01).

**Outcome (2026-11-19):** shipped with accepted limitations, listed in `.planning/v7.0-MILESTONE-AUDIT.md`: OMPV-04 not met (Phase 45 VOID twice, no frozen bound; OMPR-01, OMPR-06, OI-11 stay carried), no STOP requirement met (F-41-1 never reproduced; F-46-1 fixed hermetically), KIMV-02 not met (NOT-REPRODUCED / NOT-ESTABLISHED), HTIER-01 live half and HTIER-04 not met (Grok harness defect GAP-48-03); 11 of 19 v7.0 requirements ticked Complete. The owner completed the milestone on this evidence with no relabelling: VOID stays VOID, NOT-REPRODUCED stays NOT-REPRODUCED, failed stays failed.

- [x] **Phase 45: Omp responsiveness, a measurement that can yield a valid verdict** - A feasibility record of the host-isolation primitives, a deterministic in-process stall probe, a live harness that gates on scoped contention and attributes each stall, alternating order with a frozen baseline bound, and a live window that ends in PASS, FINDING, NOT-REPRODUCED or VOID, resolving OMPR-01, OMPR-06 and OI-11 from the outcome (Linear SPE-34730). (completed 2026-11-19; outcome VOID twice, no frozen bound, OMPV-04 not met — see `45-VERIFICATION.md`)
- [x] **Phase 46: Rapid stop then up (F-41-1)** - `realm up` right after the stop of a daemon with a sandbox of the same name, which failed once with `OPENSHELL_START_FAILED`, is reproduced live, its cause is established and recorded, and the fix or bound is proved by a hermetic test and by at least 20 live stop-then-up iterations (Linear SPE-34731). (completed 2026-11-19; F-41-1 never reproduced, no STOP met, F-46-1 fixed hermetically — see `46-VERIFICATION.md`)
- [x] **Phase 47: Legacy kimi production tier and environment forwarding** - The legacy kimi-cli 1.51.0 production-tier failure is reproduced with the logs kept and its cause established (client, `realm mcp` or stack), fixed where it is in `realm mcp`, and GAP-43-01 (the environment the legacy CLI forwards) is closed by live evidence, with the recipe, the docs and the matrix agreeing (Linear SPE-34732). (completed 2026-11-19; NOT-REPRODUCED/NOT-ESTABLISHED, GAP-43-01 accepted-residual — see `47-VERIFICATION.md`)
- [x] **Phase 48: Grok Build attribution and production tiers for Muse Code, Prime Agent and Grok Build** - A Grok Build session is attributed `grok-build` even beside the shared Claude files (GAP-40-01), and Muse Code, Prime Agent and Grok Build each have a production tier on the production stack or a named blocker, with the registry, matrix and docs agreeing (Linear SPE-34733). (completed 2026-11-19; Muse `proven`, Prime blocked B-48-02, Grok failed on harness defect GAP-48-03 — see `48-VERIFICATION.md`)
### ✅ v8.0 Shared sandboxes and durable recovery (Phases complete 2026-11-19, with accepted limitations)

**Milestone Goal:** The eight requirements v7.0 carried are retested with corrected instruments (OMPV-04, STOP-01 to STOP-04, KIMV-02, HTIER-01 and HTIER-04), and two owner-approved (HITL) design phases freeze designs for concurrent sandbox binding (CBIND) and durable workspace snapshots (SNAP) before any code.
**Outcome (2026-11-19):** phases 49 to 54 complete with a VERIFICATION report each (audit `.planning/v8.0-MILESTONE-AUDIT.md`, passed with accepted limitations): OMPV-04 met and OMPR-01/06 + OI-11 closed on the FINDING (Phase 49, paired NOT-REPRODUCED), HTIER-04 met and GAP-48-03 closed with HTIER-01 still carried (Phase 50), no STOP met and F-51-1 new (Phase 51), KIMV-02 NOT-ESTABLISHED narrowed (Phase 52), CBIND-01..02 design-frozen pending HITL owner ratification (Phase 53), SNAP-01..02 met on the frozen design (Phase 54). 4 of 12 v8.0 requirements ticked Complete; carried items stay carried.

- [x] **Phase 49: Omp calibration repeat** - The bracket-arithmetic fix lands red-first, a recalibration freezes `CALIBRATED_BOUNDS` on this host, and a live window re-resolves OMPR-01, OMPR-06 and OI-11 (OMPV-04). (completed 2026-11-19; outcome FINDING + paired NOT-REPRODUCED, OMPV-04 met, OMPR-01/06 + OI-11 closed — see `49-VERIFICATION.md`)
- [x] **Phase 50: Grok harness fix and production re-run** - `productionOverrides` creates `<grok-home>/.grok` so install reaches the host, then the live Grok attach and production tier rerun with registry, matrix and docs agreeing (HTIER-01, HTIER-04; GAP-48-03). (completed 2026-11-19; Grok production tier passed, HTIER-01 not met live, GAP-48-03 closed — see `50-VERIFICATION.md`)
- [x] **Phase 51: Rapid stop then up repeat (F-41-1)** - Fresh live windows take `realm up` right after a rapid stop to the 50-per-variant bar, or pin the suspected mechanism hermetically and carry F-41-1 with that evidence (STOP-01 to STOP-04). (completed 2026-11-19; OTHER-FAILURE, F-51-1 new, STOP not met — see `51-VERIFICATION.md`)
- [x] **Phase 52: Legacy kimi cause (GAP-43-03)** - The narrowed cause is established or narrowed further with a tested reason from live or hermetic evidence (KIMV-02). (completed 2026-11-19; NOT-ESTABLISHED narrowed, GAP-43-03 stays open — see `52-VERIFICATION.md`)
- [x] **Phase 53: Concurrent binding design (HITL, owner-approved scope)** - A frozen design for concurrent binding of sandboxes, with HITL owner decisions settled before any code (CBIND-01 to CBIND-02). (completed 2026-11-19; design frozen D-53-H1…H6, HITL ratification pending so CBIND-01..02 stay open — see `53-VERIFICATION.md`)
- [x] **Phase 54: Snapshots design (HITL, owner-approved scope)** - A frozen design for durable workspace snapshots built on the RES-04 checkpoint mechanism, with HITL owner decisions settled before any code (SNAP-01 to SNAP-02). (completed 2026-11-19; SNAP-01..02 met on the frozen design D-54-H1…H5 — see `54-VERIFICATION.md`)

### ✅ v9.0 Doctor health and concurrent binding (Shipped 2026-11-28, release line 0.9.x)

**Milestone Goal:** Omp plugin health in `realm doctor`, the F-51-1 dirty-stop cause bounded, the two carried host-evidence items retested, and concurrent binding implemented on the frozen Phase 53 design (`.planning/v9.0-MILESTONE-AUDIT.md`, passed with accepted limitations).

- [x] **Phase 55: Omp plugin health check** - Doctor `omp-plugin` check over injected fakes with bounded probe and runbook; 3/3 criteria verified (2026-11-22).
- [x] **Phase 56: F-51-1 cause** - Hermetic cause emission verified; final live window OTHER-FAILURE with the row-absent pattern (33 clean, 3 failed, 0 `failedTeardowns>0`): gaps_found, carried.
- [x] **Phase 57: HTIER-01 attribution retest** - Live Grok Build attribution still fails identically cold and warm (no audit line, no boot report): gaps_found, carried.
- [x] **Phase 58: KIMV-02 recorder fix and rerun** - Recorder was the cause (D-58-3); deciding rerun met the live criterion (tools/list + Connected, exit 0): gaps_found with live criterion met.
- [x] **Phase 59: Concurrent binding implementation** - Frozen §4 surfaces only, 5/5 criteria verified, CBIND-01..03 complete.

### ✅ v10.0 Prove containment, bound footprint, template gates (Shipped 2026-11-29, release line 0.10.x)

**Milestone Goal:** Containment proved or the claim narrowed, cold-attach latency measured with an SLO, disk/state bounded, recovery drills automated, correlation ids traced, verification template exported, multi-worktree stress harnessed (`.planning/v10.0-MILESTONE-AUDIT.md`, passed with accepted limitations: 6 of 7 phases passed, Phase 65 carried).

- [x] **Phase 60: Containment proof or narrowed claim, with live receipts** - Escape suite 16 tests in #273 (narrow-claim path); README guarantee narrowed to guard-not-containment.
- [x] **Phase 61: Cold-attach latency measured, with SLO and regression check** - Hermetic slice passed (warn-only latency SLO row, attach-timing gate); live wall-clock window quarantined (LIVE-W61 unopened).
- [x] **Phase 62: Disk and state inventory, quotas, eviction, visibility** - #274 merged with live receipts (refuse-plus-advise, eviction, byte-exact restore).
- [x] **Phase 63: Automated recovery drills, with sabotage detection** - #281 merged; two green versioned drill receipts, sabotage refused hermetically.
- [x] **Phase 64: Correlation id end to end** - #275 merged; caller correlation id joins admission, result, and denial lines (live receipt in #275).
- [x] **Phase 65: Verification template export, with sibling review** - Template merged (#276); sibling adoption BLOCKED and honestly recorded (#279): gaps_found, carried.
- [x] **Phase 66: Multi-worktree reconciliation stress harness** - #276/#280 merged; live receipt `largestVerifiedN: 1024`, 0 findings.

### ✅ v11.0 Linux desktop in the sandbox (Phases complete 2026-12-04, release line 0.11.x)

**Milestone Goal:** RDP Linux desktop on Ubuntu LTS inside the digest-pinned sandbox: image proof, display transport, capability-gated input, Autonogrammer contract, human viewer, hardening, docs export (`.planning/v11.0-MILESTONE-AUDIT.md`, hermetic passed; live windows G5/U5 carried to the owner live tree).

- [x] **Phase 70: RDP desktop image proof** - Dockerfile + snapshot pin + image tests hermetic green; G5 live build + screenshot receipt carried.
- [x] **Phase 71: Display transport** - Transport contract hermetic passed; U5 live attach carried.
- [x] **Phase 72: Input path** - `src/input/` capability-gated injection with trace redaction, hermetic passed.
- [x] **Phase 73: Autonogrammer interface** - `src/autonogrammer/` MCP contract hermetic passed; consumer outside this repo.
- [x] **Phase 74: Human viewer** - `src/viewer/viewer.ts` named-credential flow hermetic passed.
- [x] **Phase 75: Hardening and audit redaction** - Threat-model rows, audit redaction, volume quotas hermetic passed.
- [x] **Phase 76: Docs and verification export** - Runbook + verification export passed.

### ✅ v12.0 The sandbox joins the loop (Phases complete 2026-12-04, release line 0.12.x)

**Milestone Goal:** Graph dialect published, live proof scheduled, tenants in the records, three-FSM conformance, coordinated checkpoints, containment proof, capacity economics, verification kit (`.planning/v12.0-MILESTONE-AUDIT.md`, hermetic passed; live halves carried in the Phase 78 register).

- [x] **Phase 77: The graph dialect, published** - Attach-time graph binding, anchor record v2 (v1 verifiable), fixture-tested mapping; live anchor carried.
- [x] **Phase 78: Live proof, scheduled** - Live-debt register from phase records + cold-attach SLO drill, hermetic passed.
- [x] **Phase 79: Tenants in the records** - Tenancy record, structured refusals (v1 shapes parse), per-tenancy quotas, hermetic passed (#290).
- [x] **Phase 80: Three FSMs, one conformance** - Versioned forbidden-rule table (10 rules), 500-run gated walks, mutation-gate refusal citing the table (#291).
- [x] **Phase 81: Coordinated checkpoints** - Pair record both orders, gate-failed never pairs, 3-checkpoint lookup; live session carried (#292).
- [x] **Phase 82: Containment: proof or a narrower claim** - Escape suite extended (f-egress, g-resource, h-desktop), README claim narrowed, scheduled lane (#293).
- [x] **Phase 83: Capacity economics for the desktop era** - Capacity record v1 measured on host, orphan reaping with grace window, admission payload; image costs carried (#294).
- [x] **Phase 84: The verification template, exported as a kit** - Kit v1.0.0 with conformance check dogfooded here; cross-repo adoption is the other repo's program (#295).
### ✅ v13.0 Hardening, live proof and the Muse connector (Shipped 2026-12-10, release line 0.13.x)

**Milestone Goal:** Close the 2026-12-10 daemon hot-path P0 incident (SPE-47101), close green-by-skip quality gates (SPE-47102), pay carried live proof or carry it with signed waivers (SPE-47103, Phase 78 register), and connect Realm to a Muse app that SSHes over Tailscale into this host and programs per-project folders (`muse-ssh` host id, exact tailnet-IP egress). HITL 2026-12-10: merge on green CI skipping Muse Review/429 quota (resets 2026-12-14) with waiver recorded; daemon restart once after Phase 85 merges.

- [x] **Phase 85: P0 daemon hot-path incident** - Binding poll check-first+backoff, SessionStore load-time sha, audit torn-tail salvage, honest probe/causeCode, quota single-flight (SPE-47104…47108, SPE-47116; PR #325 merged 2026-12-10, daemon restarted on fixed build 17:48Z realm active)
- [x] **Phase 86: P1 quality gates, close green-by-skip** - Live-evidence gate on release path (SPE-47109; PR #326), coverage floors expanded + reportOnly pinned (SPE-47110; PR #331), mutation budget + breaking-guard job (SPE-47111; PR #330), in-progress audit-skip fix (PR #334)
- [x] **Phase 87: P2 carried live proof** - Doctor multi-stack guard implemented (SPE-47115; PR #332); live halves (SPE-47112…47114, Phase 78 register, RT-01) carried under signed waivers expiring 2027-03-10, none claimed
- [x] **Phase 88: Muse SSH connector** - New `muse-ssh` host id + recipe, exact 100.x tailnet-IP egress exception (D-77 amendment), per-project-folder activation for a Muse app SSHed over Tailscale into this host (PR #329; live probe carried)
- [x] **Phase 89: Muse session-wide enforcement** - SSH forced-command wrapper (`realm ssh-session`) gating launch on the ACTIVE conjunction + pre-exec Landlock launcher (per-key forced command); designated-not-activated writes blocked; P5 fs-leg proven by launcher smoke, CONNECT leg ABI≥5-gated (PR #335 merged 2026-12-10; live Muse probe carried)
### ✅ v14.0 Capacity, command suite, WEB3 checkpointing and TEE hardening (Shipped 2026-12-11, release line 0.14.x)

**Milestone Goal:** 8 concurrent project sandboxes proven live under the derived cap of 10; a full model-callable command suite (checkpoint/rollback/edit tools); every tool call committed under pseudonymized Solana-devnet Merkle anchors with anchor-verified rollback to a specific tool call; external monitoring reduced to running/not-running with 10 anchored WEB3 security/monitoring features. HITL 2026-12-10: daemon-generated devnet keypair (0600 stateDir), batched anchors + inclusion proofs, anchor-verified rollback; merges require Code Review 5/5 + all-green CI.

- [x] **Phase 90: Capacity — 8 sandboxes at once** - Structured admission refusal (counts named); live 8-project concurrent proof on this host; cap stays 10 (V14-CAP; PR #342 merged 2026-12-10)
- [x] **Phase 91: Full command suite** - `checkpoint_create/restore/list`, `rollback` (seq + correlationId), anchored `edit` as MCP tools with capability mapping + audit/pre-image coverage (V14-CMD; PR #343 merged 2026-12-11)
- [x] **Phase 92: WEB3 checkpointing** - Daemon devnet keypair, anchor record v3 pseudonym memos, batched publish queue, inclusion proofs, anchor-verified rollback (V14-WEB3; PR #344 merged 2026-12-11; live publish unfunded at close — see audit)
- [x] **Phase 93: TEE hardening + 10 WEB3 features** - Minimal 2-state status, naming scrub, heartbeat/head-pin/metrics-digest/doctor-attestation/principal-batch/host-boot/binary-digest/rollback-receipt/equivocation anchoring (V14-TEE; PR #345 merged 2026-12-11; doctor/principal/equivocation cadence sources seam-only — see audit)
### ✅ v15.0 Self-healing, concurrent tools, knowledge in the flow (Shipped 2026-12-14, release line 0.15.x)

**Milestone Goal:** `/realm heal` diagnoses and fixes broken Realms autonomously (HITL 2026-12-14: full_auto within typed bounds, CLI+Omp+MCP); host-fired parallel tool calls execute concurrently (all_parallel); lessons/skills/KB become callable tools mid-execution (host-local + Substrate via env-configured MCP bridge, reversing the no-client decision by owner HITL); adoption troubleshooting explains and fixes which projects don't use Realm tools. Merges require Muse Review 5/5 + all-green CI.

- [x] **Phase 94: Self-healing Realm** - `realm heal` CLI + Omp `/realm-heal` + `heal` MCP tool: diagnose→typed-fix→re-diagnose loop (max 3), full-auto incl. provisioning missing private roots + daemon restart/reattach; catalogue refusals, no improvised repair (V15-HEAL, SPE-48443)
- [x] **Phase 95: Concurrent tool calls** - daemon/channel + client + MCP dispatch concurrency; per-path LockTable stays the only write serialization; overlap proof test (V15-CONC, SPE-48444)
- [x] **Phase 96: Knowledge tools (host-local)** - `skills_list/read`, `lessons_search/read`, `kb_search` read-only bounded pinned tools (V15-KNOW, SPE-48445)
- [x] **Phase 97: Substrate knowledge bridge** - env-configured MCP reader (`REALM_SUBSTRATE_MCP_URL`) backing memory/docs search, fail-closed (V15-SUB, SPE-48446)
- [x] **Phase 98: Tool adoption troubleshooting** - per-cause detectors (binding/daemon/token/guard/policy) + fixes + doctor adoption item + runbook (V15-ADOPT)


### ✅ v16.0 Dev tools inside Realm (shipped with accepted limitations, release line 0.16.x)

**Milestone Goal:** git, pnpm and the everyday dev commands work inside every Realm sandbox: baked into the digest-pinned image (owner HITL 2026-12-14 'bake in all commands'), /sandbox home exists, git safe.directory for /workspace, registry.npmjs.org + github.com egress allowed by template default. Live-proven in real realms before merge.

- [x] **Phase 99: Git + pnpm inside Realm** - image bake (git, pinned pnpm via corepack cache, curl, jq, ripgrep, openssh-client), template egressAllow defaults, doctor dev-tools check + adoption runbook update (V16-TOOLS)

### 🚧 v18.0 Remote Muse connector (phases 101-111 shipped; Phases 112-116 code merged but reviewed partial and left unchecked: 15 High fix-forward findings open, not deployed, no live proof; release line 0.18.x; milestone audit pending)

**Milestone Goal:** A remote machine (Muse app over Tailscale+SSH) programs this host per project folder with Realm active, replicable by other Realm users: mediated control channel on Landlock ABI<5, folder pin-file activation, shipped launcher, runbook. Live-probed with the real SSH forced-command path as a second account (2026-12-15); in-sandbox agent exec on this ABI4 host remains launcher-refused by design.

- [x] **Phase 101: mediated control channel (byte-proxy broker pivot)** - fd-passing spike (#376) superseded and closed after review: a trusted per-session broker is the sole dialer of the daemon socket under a CONNECT grant; absent/untrusted broker fails closed, never degrades to a direct grant. Absolute agent resolution + marker-dir grant landed with it (#379 broker, #381 agent-path) (V18-FDPASS)
- [x] **Phase 102: Folder pin activation + replicable install** - `.realm-muse-pin` discovery (nearest wins, invalid refuses closed), tailscale/ssh runbook at `docs/integration/muse-ssh.md`, launcher already shipped in the release tarball; doctor muse-ssh item pre-existing from Phase 88 (#382) (V18-PIN)
- [x] **Phase 103: Shell in the init policy template** - `realm init` writes `shellEnabled: true`; `SHELL_NOT_ALLOWED` names the policy key and the argv `sh -c` form (#387, SPE-50019)
- [x] **Phase 104: Omp plugin enablement persisted by install** - installed shim carries `enabled:true`, `REALM_OMP_ENABLED` overrides, a disabled plugin reports why (#388, SPE-50026)
- [x] **Phase 105: Omp sandbox-off commands** - `/realm-off`, `/realm-on`, `/realm-down`, `/realm-up`, `REALM_OMP_SANDBOX=off` and the `omp-sandbox-off` marker; `REALM_SANDBOX_OFF` refusal; never automatic (#388, SPE-50025)
- [x] **Phase 106: Host-side git credential broker** - opt-in `gitCredentials` policy key, per-session relay, in-image `git-credential-realm` helper; image rebuild and live Podman/OpenShell check owed (#389, SPE-50018)

Post-phase follow-ons on the 0.18.x line (landed after the phase records above; recorded 2026-12-17):

- [x] **Polyglot toolchains in the sandbox image + `run_code` tool** - language toolchains baked into the digest-pinned image (#393)
- [x] **Sandbox image CI smoke + review gate naming** - CI builds and smokes the polyglot image on sandbox changes; Muse Code Review named as the 5/5 merge gate (#394)
- [x] **muse-ssh confinement grants for muse-bin 1.5.0** - LIST `/`, FILE_RO for the agent's rules file, `/dev/tty` as a writable device; designated sessions stay up under the 1.5.0 agent (#395)
- [x] **Broker write createMode** - files created through the workspace write surface land 0644 (were root-only 0600, unreadable to the sandbox workload uid 1001); the atomic write default stays 0600 and internal stores are unchanged (#396)
- [x] **Phase 107: Daemon-side git tool** - nineteenth tool `git` in the frozen contract: status/diff/log/branch_list, branch_create/checkout/add/commit, fetch/pull --ff-only/push, executed daemon-side against the bound workspace only, argv built from structured params (no shell, no flag passthrough, force-push unrepresentable); network ops gated on the Phase 106 `gitCredentials` allowlists with host-side credentials only; workspace-writable .git/config host-exec keys refused by a pre-op config scan and neutralised by runner -c overrides + GIT_WORK_TREE/GIT_CEILING_DIRECTORIES pins (#398, SPE-51174). Deploy note: merged on main (eb15e499); the resident daemon serves it only after the live checkout is ff'd to main, rebuilt and the daemon restarted - that restart is the recorded HITL step, and the in-sandbox proof (git status + scratch-branch commit through the daemon surface, audit lines cited) is owed after it.
- [x] **Phase 108: Daemon startup reconcile + status-latency fix** - a restart no longer strands a bound session in { state: "error", containerId: null }: the reap names the records it keeps, and a per-session reconcile driver (startup seed + event trigger) drives controller.create with bounded retries on the transient start-failure class only, accounted by a reconcile.begin/end audit pair, metrics and named StartupReport failures; the status reply never waits on the checkpoint usage walk (250 ms wait, last-completed fallback, single-flight walks never replaced in flight, bounded-parallel duBytes, per-session statusLatency metrics) (#405, SPE-51270). Deploy note: merged on main (a600b5fb); the resident daemon serves it only after the live checkout is ff'd to main, rebuilt and the daemon restarted — that deploy is a separate commission, and the hands-off proof (zero error records post-restart with no manual ups, sampled checker PASSes, claude-ultrathink status latency inside the client bound) is owed after it. Seed-handover defect (found by the SPE-51270 closure run's read of the 2026-12-17T10:51:41Z boot) fixed by #410: kept records reach their flight, deployed 2026-12-17T18:02Z; SPE-51270 Done.
- [x] **Phase 109: Bun baked into the sandbox image** - the sandbox image gains bun 1.4.0 (env-parity audit gap G2): a bun-toolchain stage in the typescript-toolchain pattern fetches the official @oven/bun-linux-x64 npm tarball, verified against the registry dist.integrity pinned in sandbox/expected-digests.json (toolchains.bun), and installs the binary root-owned at /opt/bun/bin/bun with a /usr/local/bin/bun symlink so a sandbox exec finds it on PATH; io.realm.toolchains gains bun=1.4.0 and the runtime gate fails the build unless bun reports the pinned version at both paths. Pinned to the host bun so lockfiles agree across the boundary; bun is a baked dev tool, not a run_code language (#407, SPE-48101). Deploy note: merged on main (41c86aa8); the image reaches sandboxes only after it is loaded onto both podman storages, the image pin is single-sourced at the new digest, and one low-stakes sandbox is re-upped and proven (bun --version in-sandbox + fresh binding PASS) - that deploy is sequenced after the 2026-12-17 broker restart, and existing sandboxes are not force-cycled.
- [x] **Phase 110: FSM lifecycle contract** - Realm 20 E3: the published lifecycle contract in src/core/lifecycle-contract.ts (the frozen states.ts table imported, never copied; the programme-plane mapping with checkpointed as an orthogonal marker on active and sealed as the stopping-to-unbound passage), contractVersion stamped on every StateSnapshot, and exactly one state.transition.rejected event published before a disallowed transition throws, with consumers narrowed on the event union (#412, SPE-51388). Merged at Muse Code Review 5/5 on the final head with all CI green; the gate loop's completion work (tree-wide snapshot stamps, OMPR-05 closure re-pin, size/export gate admissions, scripted-reply stamps) is part of the landed diff.
- [x] **Phase 111: Binding receipts and pre-flight as a service** - Realm 20 E1+E6: the binding-receipt contract in src/core/binding-receipt.ts (realm-binding-receipt v1.0: issuance only over an all-pass check set, a canonical-JSON sha256 content digest plus a separate check-set digest, TTL default 900 s bounded 30-3600 s, strict shape guard, and the seam verdict verifyBindingReceipt with the fixed refusal order malformed, digest-mismatch, binding-mismatch, not-yet-valid, expired, binding-not-live) and realm preflight in src/cli/preflight.ts (issue mode evaluates the live binding through two fail-closed probes — daemon session active, designated broker answering — and --verify is the phase seam) (#414, SPE-51387 + SPE-51390). Code merged on main (squash c777ced5). Merge basis as reported by the merging session, not recorded in this repository and so unverified here: an owner ruling of 2026-12-19 (Code Review score skipped where CI is fully green; no 5/5 claimed — the review hierarchy failed on infrastructure for the final head, and the last computed score of 4/5 stands with its one major F-1 fixed and regression-tested, un-re-scored) with all CI reported green on the final head 9d35cbaf; live proof reported by the merging session on the final head (no evidence in this repository): a receipt issued against the live daemon verified accepted, and a 30-second receipt was refused as expired at the seam.
- [ ] **Phase 112: Session fencing and single-driver leases** - Realm 20 E5: a heartbeated per-session lease with a persisted, strictly increasing fencing token (src/core/lease-contract.ts, src/session/lease.ts, src/daemon/lease-service.ts): a stale driver's mutating call is refused (LEASE_HELD, LEASE_STALE_TOKEN, SESSION_FENCED), a wedged session is fenced and reaped through the controller's destroy with a self-verifying reap receipt in the audit chain and status; realm lease CLI, policy key leases, doctor item session-leases (#425, SPE-51389). Code merged on main (squash 86d17b6b), CI reported green by the merging session (unverified here); not deployed, no live wedge/reap proof; review verdict partial (SPE-52467, SPE-52464 High).
- [ ] **Phase 113: Confinement, credentials and break-glass** - Realm 20 E4+E10 (#425, SPE-51391, SPE-51394): graph-derived confinement overlay (derive/compare, intersect-only merge at load, WIDENED fails closed, realm confinement derive, doctor item) and per-phase egress contracts with audited switch; E9 (#418, SPE-52106): one broker registry for every host-side credential (broker-core, file-token source, realm broker list); E16+E20 (#427, SPE-51395, SPE-51397): realm confinement prove (self-verifying PASS/FAIL/UNPROVEN proof) and time-boxed, owner-approved break-glass (policy key breakGlass, off by default). Code merged on main, CI reported green by the merging sessions (unverified here); not deployed, no live proof; the external env-parity baseline is NOT consumed (in-repo-derived inventory); OpenShell 0.1.5 has no live policy verb, so grants reach a running sandbox only at next create; E4/E9/E10 reviewed partial, E16/E20 merged after the review.
- [ ] **Phase 114: Snapshots, lineage, determinism and reset** - Realm 20 E2+E8 (#417, SPE-51398, SPE-51399): phase-boundary snapshots and the hash-chained checkpoint lineage graph (realm checkpoint boundary|lineage|verify); E17 (#416, SPE-51400): deterministic sandbox image manifests, the two-build comparator and check:image-determinism; E18 (#425, SPE-51402): journaled single-session Great-Reset with a digest-bound confirm, preservation inventory, rollback and receipt (hermetic fake-driver proof only; a full-estate reset stays an owner operation). Code merged on main, CI reported green by the merging sessions (unverified here); not deployed, no live proof; all reviewed partial (SPE-52494, SPE-52493, SPE-52497, SPE-52502 High).
- [ ] **Phase 115: Capacity, health, clean rooms, events and crews** - Realm 20 E7+E11+E12+E14 (#425, SPE-51404, SPE-52110, SPE-52107, SPE-51412): warm sandbox pool inside the unchanged cap, env-parity drift sentinel, SLO health monitor with bounded self-healing, clean-room verification sandboxes (realm verify-clean); E15+E19 (#419, SPE-51414, SPE-51416): per-sandbox budgets and the versioned event spool (realm events tail); E13 (#428, SPE-52108): multi-sandbox loop crews with fenced checkpoint handoff (realm crew; no crash-recovery journal in v1). Code merged on main, CI reported green by the merging sessions (unverified here); not deployed, no live proof; reviewed partial (SPE-52508, SPE-52517, SPE-52518, SPE-52521, SPE-52526 High).
- [ ] **Phase 116: Realm 20 review and fix-forward** - Deliverable B (SPE-51418) delivered as 116-DELIVERABLE-B.md: 20 additional Bot/Agent same-directory features, 66 fix-forward findings (15 High, 35 Medium, 16 Low; a split rating counts at its higher band), reported filed as Linear SPE-52462 to SPE-52527 under SPE-51386 (tracker state not verifiable from this repository), and the accounting for E1-E20 (SPE-52109): 1 landed / 16 partial / 0 not-landed with E13, E16 and E20 in flight when written (E16+E20 merged afterwards in #427, E13 merged afterwards in #428, squash b12b7bb8). The review itself changed no code; the fix-forward then landed on main in PRs #430-#445 (all 66 findings addressed, every PR merged on green CI, Muse Code Review waived by the owner; nine remain partial with reasons in 116-SUMMARY.md, still In Progress in Linear; deploy and live proof owed). v18.0 milestone audit written as a DRAFT (v18.0-MILESTONE-AUDIT-DRAFT.md); the milestone is NOT completed or archived, which awaits owner approval.
- [x] **Phase 117: Omp subagents work under Realm** - Subagent sessions keep `yield` and `task`, run `bash` in the realm, accept absolute workspace paths, and get native tools when the sandbox is off; merged as #470 and deployed, with live checks in both sandbox modes.
- [ ] **Phase 118: Realm hardening pull requests to 5/5** - Land the open hardening pull requests (#386, #461, #463-#466, #469, #475-#479, #481, #482) with the review at 5/5 or a recorded owner decision.

### 🚀 v19.0 Multi-agent Realm fabric (planned 2026-12-28, release line 0.19.x)

**Milestone Goal:** A project folder on the Dedicated Server is one Realm many agents share through delta
threads (worktrees). Agents connect over SSH or to https://realm.swcstudio.space/mcp, edit only through Realm
tools, are steered (never rejected) when another thread edits the same file, and run at the policy's isolation
tier (`standard`: the air-gapped Dedicated Server with the Substrate MCP as the only door; `workspace`: today's
pinned-root confinement). Sandboxes are Kata guests scheduled by Nomad inside the HashiCorp suite.

- [x] **Phase 119: Isolation tiers** - Isolation tiers: standard (host-wide, air-gapped) and workspace — `isolation.tier`/`standardRoots`, containment helpers, status/doctor tier, session record; tests; see 119-SUMMARY.md (hermetic)
- [x] **Phase 120: Delta threads** - Delta threads: one Realm, many worktrees — `threads.mode`, thread registry, claim takeover `LOCK_CONFLICT`, `realm thread list|status`, audit `threadId`; tests; see 120-SUMMARY.md (hermetic)
- [x] **Phase 121: Continuum reconciliation** - Continuum reconciliation: combine concurrent edits, never reject — `reconcileDeltas` core, shared write path reconciliation, ledger notices, property test; see 121-SUMMARY.md (hermetic)
- [x] **Phase 122: Live steering notices** - Live steering notices through Substrate (awareness, not rejection) — `notifyReconciliation`, audit `thread.reconcile.notice`, dedupe, degraded delivery; fake-Substrate tests; see 122-SUMMARY.md (hermetic)
- [x] **Phase 123: Nomad/Kata project runtime** - Nomad/Kata project runtime: one Kata guest per project folder — `runtime.backend`, state-dir TLS/ACL config, NomadKataBackend lifecycle + reap, `deploy/nomad/`, status runtime fragment; fake-Nomad tests; see 123-SUMMARY.md (hermetic)
- [x] **Phase 124: Public MCP gateway** - Public MCP gateway at realm.swcstudio.space/mcp — HTTPS streamable-HTTP MCP listener, per-bot bearer tokens, workspace scoping, Ed25519 binding receipts, audit, rate limits, `realm gateway serve`; tests; see 124-SUMMARY.md (live public E2E verified 2027-01-02)
- [x] **Phase 125: HashiCorp deployment and live multi-agent proof** - HashiCorp deployment and live multi-agent proof — assets under `deploy/hashicorp/` and the fail-closed `hashicorp-suite` doctor item landed and tested; FAB-19 live proof executed on the Dedicated Server on 2027-01-02 (muse-ssh + gateway, nomad-kata, both codeblocks, steering notice, continuum ledger, verified gateway receipt); public DNS (`A 69.30.247.163`), trusted Let's Encrypt TLS and public MCP gateway E2E (18/18) verified 2027-01-02; local DNS resolver loop fixed host-local and verified 2027-01-02 (local getent/dig/curl, MagicDNS preserved); see 125-SUMMARY.md




## Phase Details

<details>
<summary>🗄 v2.0 Host Adapters, Live Verification and Production Isolation, phases 8 to 11: ARCHIVED (detail blocks kept here for reference; full record in milestones/v2.0-ROADMAP.md)</summary>

### Phase 8: Host Adapter Bundles

**Goal:** Claude Code and Grok Build, Muse Code, Hermes Agent, Prime Agent, and Omp manifests, each checked by its host's own validator in an isolated directory.
**Depends on:** Not stated in ROADMAP; phases run in ROADMAP order
**Requirements:** HOST-01, HOST-02
**Success Criteria** (what must be TRUE):
  1. Claude Code and Grok Build share one plugin bundle (`adapters/claude-plugin`) whose manifest and MCP entry start `realm mcp`, and each host's own validator accepts it.
  2. Muse Code, Hermes Agent, and Prime Agent each have an adapter bundle (`adapters/muse-code`, `adapters/hermes-agent`, `adapters/prime-agent`) and an MCP snippet, each accepted by that host's check in an isolated directory: the host's own validator where it has one, and for Prime Agent an isolated project-local install and list.

**Plans**: TBD

### Phase 9: Live Omp Verification

**Goal:** A live Omp session attaches, reports a truthful disconnected status with its reason, retries, and leaves the daemon running on shutdown.
**Depends on:** Not stated in ROADMAP; phases run in ROADMAP order
**Requirements:** OMP-LIVE-01, OMP-LIVE-02, OMP-LIVE-03, OMP-LIVE-04, UI-01
**Success Criteria** (what must be TRUE):
  1. A live Omp session loading the built extension with `-e` under an isolated profile attaches to the Realm daemon for the workspace (OMP-LIVE-01).
  2. When the daemon cannot attach, the status item states disconnected with its reason, never active (OMP-LIVE-02).
  3. The retry command reattaches from disconnected in the same live session (OMP-LIVE-03).
  4. Shutdown of the Omp session leaves the Realm daemon running (OMP-LIVE-04).
  5. The Omp plugin starts on session launch and shows its realm state in the Omp UI status item without blocking the session (UI-01).

**Plans**: TBD

### Phase 9.1: Host Prerequisites and Production Gateway

**Goal:** The rootless realm account has a durable container runtime with delegated limits, and the realm gateway is configured with TLS and JWT. The main gateway and the root Podman service are unchanged.
**Mode:** production build (inserted after phase 9; decimal numbering, PD-01)
**Depends on:** Owner decisions PD-02, PD-03, PD-04, PD-17; host approvals HC-01 to HC-03 and HC-06
**Requirements:** PRD-HOST-01, PRD-HOST-02, PRD-GW-01, PRD-GW-02
**Success Criteria** (what must be TRUE):
  1. `podman --remote info` as the realm account reports rootless, a 5.x version, and runtime `runc` (PRD-HOST-01).
  2. A container with memory and PID limits starts under the delegated unit (PRD-HOST-01).
  3. Twenty `info` calls and ten create-start-remove cycles pass with no orphan (PR-05 soak).
  4. After an owner-scheduled reboot, linger, the unit, and the API work without a manual step (PRD-HOST-02).
  5. The rendered gateway configuration has TLS and JWT tables and no `disable_tls`; relative paths are refused (PRD-GW-01, PRD-GW-02).
  6. Key files are 0600 in a 0700 directory under the realm account's state directory; the main gateway's digests are unchanged.

**Plans**: 1 plan (09.1-01-PLAN.md)

### Phase 9.2: Native Enforcement Helper

**Goal:** A static helper, built from committed source, applies `no_new_privs`, Landlock, and seccomp, and fails closed before any workload runs. It also runs as PID 1 for the idle container.
**Mode:** production build
**Depends on:** Nothing for the source; image build in phase 9.3 (PD-06, PD-16)
**Requirements:** PRD-ENF-01, PRD-ENF-02, PRD-ENF-03
**Success Criteria** (what must be TRUE):
  1. The helper builds with `-Wall -Wextra -Werror` and no warning (PRD-ENF-01).
  2. Below Landlock ABI 3, `run` refuses and the program never executes (PRD-ENF-01).
  3. As PID 1, `idle` reaps children and exits 0 on SIGTERM (PR-08).
  4. The security gate records its verdict on the seccomp denylist (PRD-ENF-01).
  5. The image record carries the helper's SHA-256 and source digest (PRD-ENF-02).
  6. The in-container probe passes (EACCES on `/tmp`, writable `/workspace`, EPERM on `keyctl`, `NoNewPrivs` 1, `Seccomp` 2), with the control showing `/tmp` writable without the helper (PRD-ENF-03, live in phase 9.6).

**Plans**: 1 plan (09.2-01-PLAN.md)

### Phase 9.3: Hardened Container Lifecycle

**Goal:** The realm creates, verifies, and removes one hardened container per sandbox through the libpod API, using the existing 14-check verifier unchanged.
**Mode:** production build
**Depends on:** Phase 9.1 (runtime), phase 9.2 (helper binary), the digest confirmation in task T0
**Requirements:** PRD-CTR-01, PRD-CTR-02, PRD-CTR-03, PRD-CTR-04, PRD-CTR-05
**Success Criteria** (what must be TRUE):
  1. Create starts the container with the idle init only, reads its kernel capability sets, and verifies all 14 checks before returning (PRD-CTR-01).
  2. Mutating any one of the 14 properties makes create remove the container and name that property; no workload starts (PRD-CTR-01).
  3. `State.Pid` of 0 fails `cap-drop` closed (PR-06).
  4. Delete leaves no container and no launch or active files for the sandbox (PRD-CTR-02).
  5. A realm-labelled orphan is removed by the startup sweep before the driver accepts requests (PRD-CTR-03).
  6. Containers carry the labels that the existing label lookups read, and the image digest matches the libpod inspect value (PRD-CTR-04, PRD-CTR-05).

**Plans**: 1 plan (09.3-01-PLAN.md)

### Phase 9.4: Compute Driver gRPC

**Goal:** A realm-owned ComputeDriver gRPC server on a user-only socket lets the realm gateway create, list, and delete sandboxes, refusing any out-of-profile request before a libpod call.
**Mode:** production build
**Depends on:** Phase 9.3; plan 09-01 closed (PR-10); decisions PD-05, PD-07, PD-08
**Requirements:** PRD-DRV-01, PRD-DRV-02, PRD-DRV-03, PRD-GW-03, PRD-LIB-01
**Success Criteria** (what must be TRUE):
  1. The gateway logs that the realm driver connected under the production TLS and JWT configuration (PRD-GW-03, PR-02).
  2. `GetCapabilities` returns the pinned admission acknowledgement, the same on every call (PRD-GW-03).
  3. A create with a non-configured image digest returns INVALID_ARGUMENT and creates nothing (PRD-DRV-02).
  4. The socket directory is 0700 and the socket is 0600; a non-socket or foreign path is refused (PRD-DRV-01).
  5. Stop and start return the status decided in PD-08, with no state change (PRD-DRV-03).
  6. The packed artifact contains the vendored protos and their provenance; every new dependency is an exact pin with its licence and audit recorded (PRD-LIB-01).

**Plans**: 1 plan (09.4-01-PLAN.md)

### Phase 9.5: Isolation Backend and Sandbox Protocol

**Goal:** A realm-owned IsolationBackend and SandboxProtocol server lets the supervisor attach, confirm, and start a workload, with no workload before `StartAgent`, mediated egress and DNS, and bounded frames.
**Mode:** production build
**Depends on:** Phases 9.2, 9.3, 9.4; decisions PD-09, PD-10, PD-11, PD-12, PD-15
**Requirements:** PRD-ISO-01, PRD-ISO-02, PRD-ISO-03, PRD-ISO-04, PRD-ISO-05, PRD-ISO-06, PRD-SUP-01, PRD-GW-04
**Success Criteria** (what must be TRUE):
  1. The supervisor's placement and its network path are recorded from a live attach, and the owner decides PD-15 and PD-10 from that record (PRD-SUP-01).
  2. Replaying the spike's RPC order makes no exec call before `StartAgent` (PRD-ISO-03).
  3. A 16 MiB stdin write reads back byte for byte; frames over the limits are rejected (PRD-ISO-04).
  4. A DNS query outside the allowlist is refused, and an `AAAA` query is refused (PRD-ISO-05).
  5. A handle used after delete fails and changes no state (PRD-ISO-06).
  6. `Describe` advertises only implemented capabilities; suspend and resume follow PD-09; the gateway registers the backend with an absolute unix socket (PRD-ISO-01, PRD-GW-04).

**Plans**: 1 plan (09.5-01-PLAN.md)

### Phase 9.6: Integration, Live Proof, and Cutover

**Goal:** The production stack is proven on the realm host, `realm up` uses it and nothing else, the docs match it, and the OMP-LIVE decision is recorded. This closes the production build.
**Mode:** production build
**Depends on:** Phases 9.1 to 9.5; decisions PD-13, PD-14
**Requirements:** PRD-TST-01, PRD-TST-02, PRD-TST-03, PRD-OMP-01, PRD-DOC-01, PRD-CLEAN-01
**Success Criteria** (what must be TRUE):
  1. The gated live suite passes its six scenarios: default-policy confinement with the workspace bind, runner probe, exit status, and 16 MiB round trip; immediate down then up; egress allow and deny with a synthetic resolver and IPv6 off; a wrong digest; crash recovery; and MCP exec, write, and read; `realm down` leaves no residue (PRD-TST-02, RT-05 evidence).
  2. `realm up`, `realm status` (active), and `realm down` (zero realm containers) pass live; a wrong digest fails closed with no container left (PRD-TST-03, RT-09 evidence).
  3. No code path that only the built-in driver required remains; no shim (PRD-CLEAN-01).
  4. `AGENTS.md` and the integration docs match the layout and the evidence, and `npm run check:docs` passes (PRD-DOC-01).
  5. The OMP-LIVE traceability rows match the owner's reinstatement of 2026-10-25 and the live evidence of 2026-10-28 (PRD-OMP-01).
  6. RT-01, RT-03, and RT-05 status changes cite the live evidence; RT-03 is not amended without owner approval.

**Plans**: 1 plan (09.6-01-PLAN.md), executed; see 09.6-01-SUMMARY.md and 09.6-VERIFICATION.md

### Phase 9.7: Review-Finding Remediation

**Goal:** Every finding of the A10 boundary review and the A18 supply-chain review, and every defect found while closing the live-gated requirements, is fixed with a regression test or recorded with its reason. The session label tells the truth when the AgentOS runner dies, and the host binaries and the sandbox image carry recorded provenance.
**Mode:** production build (inserted after phase 9.6; decimal numbering)
**Depends on:** Phase 9.6
**Requirements:** REM-01, REM-02, REM-03, REM-04, REM-05
**Success Criteria** (what must be TRUE):
  1. The seccomp profile denies nested user namespaces and the mount family, the create-time verifier asserts the added properties, and the spec bounds tmpfs size, swap and rlimits; each has a unit test and the live suite still passes (REM-01).
  2. Egress literals in private and special ranges are refused, atomic writes are pinned to the checked directory, audit lines are fsynced, the credential list covers keys, certificates and registry tokens, and the workspace scan refuses a mount on another device at create time (same-filesystem bind mounts are not detected) (REM-01).
  3. The supervisor digest pin refuses a changed binary at start and at spawn, `realm doctor` reports binary versions and digests and the ptrace scope, and the host binary record exists (REM-02).
  4. The image build gates its inputs (pinned cmake, no git-sourced crates, runner compiled in the image, committed expected digests, a verifier script, and a build command that reads the digests), and CI pins actions to commit SHAs with job timeouts and an explicit read-only permission for the verify job; the Pages workflow keeps its original permissions (REM-02).
  5. A runner that exits while the session is active moves the status to disconnected with AGENTOS_CRASH_LOOP within the health interval, proven live (REM-03).
  6. RT-02, RT-04, CLI-01, CLI-04, TOOL-03, TOOL-04, TOOL-05, OMP-01, OMP-02 and OMP-04 carry evidence-based statuses, with TOOL-04, OMP-01 and the RT-04 behaviour proven in the live suite; the RT-04 wording was amended by the owner on 2026-10-28 to match ruling N1; TOOL-05 (ACP) and OMP-05 (model call) stay partial with their limits stated (REM-04).
  7. Planning and integration records match the code: the stale bindRoot, 5.2, 5.4 and R7 rows, the AGENTS.md entry-edge list, and the RT-04 wording (REM-05).

**Plans**: 1 plan (09.7-01-PLAN.md), executed; see 09.7-01-SUMMARY.md and 09.7-VERIFICATION.md

### Phase 10: Docs, Packaging, and Release 0.2.0

**Goal:** Host docs and snippets, MCP smoke check, pack assertions for each bundle, changelog, PR to main, and release 0.2.0.
**Depends on:** Not stated in ROADMAP; phases run in ROADMAP order
**Requirements:** HOST-03
**Success Criteria** (what must be TRUE):
  1. No host configuration outside this repository is changed without explicit approval, and the adapter bundles ship in the npm package with the pack check asserting each manifest (HOST-03).

The owner lifted the ship hold on 2026-10-28 for one pull request with autoMerge off. On 2026-10-29 the owner superseded that: an automatic merge to main was authorised and the review of the five reserved files was delegated to the run (recorded in 10-04-PLAN.md). Pull request 6 was merged by the ship flow as merge commit 550a41f, and the release job on main produced v0.2.0 (release commit 84d937c).

**Plans**: 4 plans, all done. 10-01 (fix-now quality tier) and 10-02 (triage and milestone audit pass 1); 10-03 (HOST-03 audit and ship paperwork), see 10-03-PLAN.md and 10-03-SUMMARY.md; 10-04 (reserved-file review, PR to main, review loop, merge, release 0.2.0), see 10-04-PLAN.md, 10-04-RESERVED-FILES.md and 10-04-SUMMARY.md. The phase record is 10-VERIFICATION.md.

### Phase 11: Milestone v2.0 Close

**Goal:** Milestone completion after a gsd-tools dry run, with scratch profiles and worktrees removed.
**Depends on:** Not stated in ROADMAP; phases run in ROADMAP order
**Requirements:** None mapped in REQUIREMENTS (milestone close)
**Success Criteria** (what must be TRUE):
  1. The gsd-tools milestone dry run completes before the milestone is completed.
  2. Scratch profiles and worktrees created for the milestone are removed.

**Plans**: 1 plan (11-01-PLAN.md). Its reorganisation, roadmap analysis, dry run and cleanup inventory were done on 2026-10-28 (11-01-SUMMARY.md). The milestone audit, the completion and the cleanup were done on 2026-10-29: see milestones/v2.0-MILESTONE-AUDIT.md and 11-VERIFICATION.md.

</details>

### Phase 12: Scripted-provider harness and Omp enforcement spike

**Goal:** A live Omp, driven by a scripted model provider with no credentials, shows what the Realm extension does with a model-issued `write` in each mode, and the extension API's enforcement limits are known and recorded.
**Depends on:** Nothing (first phase of the Omp lane; parallel with the runtime and pipeline lanes)
**Requirements:** HARN-01, HARN-02, HARN-03, HARN-04, OMPX-01
**Success Criteria** (what must be TRUE):
  1. One command runs the harness against the built extension and a local Omp and passes; it starts an isolated Omp profile, a loopback OpenAI-compatible stub with a scripted sequence (one `write` tool call, then a final message), and Omp over RPC pipes with no pseudo-terminal, credentials or tokens, and it records the Omp version (HARN-01, HARN-03).
  2. The three cases pass: advisory mode with the realm down shows the notice and the file exists; fail-closed mode with the realm down blocks the call with `REALM_NOT_ACTIVE` and the file does not exist; with the realm active the call proceeds (HARN-02).
  3. A capture of the run shows that the harness makes no connection to any host except the loopback stub, and no DNS query, on a warm profile; a cold profile is reported as skipped with its reason, because Omp's model-catalog refresh runs only on a cold profile and is not exempted (HARN-03).
  4. `docs/integration/omp.md` records, with the Omp version, whether `registerTool` tools reach the model, whether `setActiveTools` removes `write`, `edit` and `bash` and is enforced at execution, and whether `registerFileWriteFallback` can redirect a write; OQ-P5-01 and OQ-P5-02 are closed or restated from that finding (OMPX-01).
  5. The OMP-05 row in `.planning/REQUIREMENTS.md` reads complete, and its basis states that the run is scripted through Omp's own `write` tool and is not LLM-driven (HARN-04).

**Notes:** Owner decision D2 (2026-10-29): when the harness passes live, the scripted-provider evidence closes OMP-05, with that basis stated. The finding of the OMPX-01 spike gates Phase 16 (owner decision D3). Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Current semantic/evidence overlay:** Criterion2 above is the preserved historical native-write receipt, not today's registered-write behavior. Accepted phase16 name shadowing replaces native read/write: current disconnected registered write refuses in advisory too; supplied C1–C3 passed on that basis. Separate native advisory C4 CREATE control replaces the known failed unissued-tag probe and is awaiting parent verification; Realm read never issues an Omp edit snapshot. HARN-03 remains FAILED: parent S11 warm38 external+6DNS=44, cold skipped49 separate; same-run refusing proxy0 external/0DNS/7 refused CONNECTs is narrower, not a clean warm harness. Zero-offender criterion is unchanged. HARN repair NOT QUEUED until supported structured handover and future signed dispatch; no repair or acceptance rewrite in this wave.

**Plans**: 1 existing plan (`12-01-PLAN.md`), reused with recovery supersession; no plan completion claimed

### Phase 13: Quality ratchet

**Goal:** Regressions in dependencies, coverage, packaging and the security-relevant path and policy logic fail in CI or in a scheduled run before they ship, and the test suite no longer fails under load.
**Depends on:** Nothing
**Requirements:** QR-01, QR-02, QR-03, QR-04, QR-05, QR-06, QR-07, QR-08
**Success Criteria** (what must be TRUE):
  1. `ci.yml` runs `npm audit --omit=dev --audit-level=high`, and `.github/dependabot.yml` exists and covers `github-actions` and `npm` for the repository root and for `site/` (QR-01, QR-02).
  2. `pack-smoke` fails when a host snippet or the prime-agent `MCP.md` or `SKILL.md` is missing from the tarball, and the release job reruns `check:pack` on the release tarball after the version sync (QR-03).
  3. `npm run test:coverage` prints the Node test runner's coverage output, and CI fails when coverage in `src/fs`, `src/core` or `src/tools` falls below its recorded floor, shown by a run against a lowered coverage; the dead exports found by reference analysis (coverage output cannot find them) are removed and the frozen error catalogue is unchanged (QR-04, QR-06).
  4. The libpod TTL cache test and the idempotent lifecycle test use an injected fake clock, the 21 `{ timeout: 10_000 }` caps under `test/acp` and the other fixed waits use the shared scaled-timeout helper in `test/support`, and the full suite passes in a CPU-limited container (QR-05).
  5. `fast-check` properties for the path canonicalizer (no result escapes the root for random `..`, symlink, NUL, doubled-slash and unicode inputs) and the policy parser (round trip, unknown keys rejected) run in `npm test`, a deliberately broken canonicalizer fails at least one of them, and a scheduled non-blocking workflow runs mutation testing over `src/fs`, `src/core/policy.ts` and `src/audit/redact.ts` (QR-07, QR-08).

**Notes:** Each change under `.github/workflows/**` and `release/**` cites owner decision D6 in its pull request body. The `fast-check` dev dependency carries the justification, licence check and maintenance check that `CONTRIBUTING.md` requires. The property tests add confidence only; FS-02 keeps its status, which is the owner's call.

**Recovery dependency/evidence note:** Pipeline root phase; release hardening is downstream, not a dependency on Phase20. Existing audit/Dependabot/coverage/timing/property/export/mutation implementation must not be rebuilt blindly. Remaining gaps include actual Finish-tarball smoke, four malformed real archives, real raised-floor/CI floor provenance, quota-container load proof, export disposition and mutation permission/run evidence (P13A–P13C). Historical canonicalizer break3/11/restored11/11 is accepted, not missing.

**Plans**: 1 existing plan (`13-01-PLAN.md`), reused; implemented-unverified with named code/proof gaps

### Phase 14: Crash-safety pack

**Goal:** A daemon or process killed at any point leaves no unrecorded debris, no silent loss of a sandbox, and no audit admission without an outcome.
**Depends on:** Nothing (runtime lane, first phase)
**Requirements:** CRASH-01, CRASH-02, CRASH-03, CRASH-04, CRASH-05, CRASH-06, CRASH-07
**Success Criteria** (what must be TRUE):
  1. For each of the four stages (`after-temp-write`, `after-fsync`, `before-rename`, `after-recheck`), a real-SIGKILL test leaves the original bytes intact and one orphan temp file, and the next startup sweep removes it with an audit line; the sweep removes only regular files named `.<name>.realm-tmp-<16 lowercase hex>` older than the stated bound, never follows a symlink, and leaves every other dotfile (CRASH-01, CRASH-05).
  2. A crash test that leaves an admission line without a result line gets exactly one reconciliation line at the next start, marked as a reconciliation and not an execution result, and a second start appends none (CRASH-02).
  3. `SessionStore.delete` syncs the sessions directory, shown through the directory-sync helper of `src/fs/atomic-write.ts`; the startup reap logs the container ids removed and the number of records deleted, and the next attach shows a status-read notice (CRASH-03, CRASH-04).
  4. The daemon-path equivalence test beside `test/surfaces/equivalence.test.ts` shows the same refusal cause code over MCP and over ACP as in process (CRASH-06).
  5. A controller test with the recorded container removed reaches `active` on retry from the error state, with a new container, and not `OPENSHELL_START_FAILED` (CRASH-07).

**Notes:** CRASH-02 uses an existing catalogue code if one fits; otherwise the one catalogue addition that owner decision D5 allows, with every table, document and test that enumerates codes updated in the same pull request. Phase 17 follows because its hash chain must cover the reconciliation lines. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Recovery evidence note:** Sweep and reconciliation are already wired before serving; durable delete, SIGKILL/cause/retry tests and notices exist. Historical real notice/id/count proof is retained. Parent P14 supplies exact test/conditional-skip attribution; phase17 adds explicit live reconciliation-in-chain proof and phase19 selectively adopts rather than discarding valid survivors. No new completion claim from source existence.

**Plans**: 1 existing plan (`14-01-PLAN.md`), reused; implemented-unverified, no SUMMARY/VERIFICATION pass

### Phase 15: Zero-config onboarding and fail-closed default

**Goal:** A new user on a Podman 5.x host reaches an active sandbox with `realm init` and `realm up` and no manual edit, and a policy that says nothing about its mode contains the agent.
**Depends on:** Nothing (Omp lane; it follows Phase 12 only for scheduling)
**Requirements:** ONB-01, ONB-02, ONB-03, ONB-04, ONB-05, ONB-06, ONB-07, DEF-01, DEF-02
**Success Criteria** (what must be TRUE):
  1. On a clean host with Podman 5.x, `realm init` followed by `realm up` reaches active with no manual file edit; `init` writes the `config.json` and `policy.json` templates, creates the state directory with mode 0700, refuses to overwrite an existing file, and takes the image digest as an argument or from `release/` and never invents one (ONB-01).
  2. `realm doctor` fails with a named check and a fix when a driver root is unset, relative or mode-wrong, or when the driver socket or the gateway is unreachable, and a unit test covers each check; `realm doctor --fix` on a state directory with mode 0755 changes it to 0700, a second run changes nothing, dry-run changes nothing, and a symlinked directory is refused (ONB-02, ONB-04).
  3. The secret, workspace and state roots are read from `config.json` with a default under `stateDir`, the `REALM_DRIVER_SECRET_ROOT`, `REALM_DRIVER_WORKSPACE_ROOT` and `REALM_DRIVER_STATE_ROOT` variables are gone (the driver's other `REALM_DRIVER_*` variables are unchanged), and the driver and the daemon read the same source; a test shows a sentinel environment variable does not reach the daemon started by `startDetachedDaemon` or by the CLI's spawn (ONB-03, ONB-07).
  4. A policy file with no `mode` loads as fail-closed, the schema default and the loader agree, advisory needs the explicit value, and the policy reference, README, Omp notes, doctor output and `init` templates state the fail-closed default; a search of the documents finds none that calls advisory the default, and every test that relied on the old default states its mode or asserts the new one (DEF-01, DEF-02).
  5. `omp plugin install` is run live under an isolated profile and the result is recorded in `docs/hosts/snippets/omp.md`, and `README.md` carries the install steps and a quickstart transcript of `init`, `up`, `status` and `down` captured on a real Podman 5.x host (ONB-05, ONB-06).

**Notes:** Owner decision D4 (2026-10-29) flips the default `mode` from `advisory` to `fail-closed`, superseding the earlier decision to keep advisory as the default; the schema default, the loader, `docs/policy-reference.md`, the README, the Omp notes, the doctor output, the `init` templates and every test that relied on the old default change together in one clean cutover. The driver launcher lives outside the repository (TD-02), so moving the roots into `config.json` is coordinated with whoever launches the driver, or the driver and the daemon will disagree. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Recovery evidence note:** The observed POLICY_DENIED/unbound came from wrong CLI cwd despite correct generated roots. Independently, init lacked derived private-root creation and doctor fixes lacked a CLI caller/no-follow descriptor cutover; those are signed first-wave edits, not parent-verified yet. TD-02 provisioning remains external. P15 requires a driver reading the same physical init-produced config and correct workspace selection; manual production fixture is not init proof. README install/quickstart/transcript and actionable post-init root advice remain unresolved allocation/evidence, not waived.

**Plans**: 1 existing plan (`15-01-PLAN.md`), reused; first-wave repair plus remaining live/documentation acceptance
- [x] 15-01-PLAN.md
- [x] 15-02-PLAN.md
- [x] 15-03-PLAN.md
- [x] 15-04-PLAN.md
- [x] 15-05-PLAN.md
- [x] 15-06-PLAN.md
- [x] 15-07-PLAN.md
- [x] 15-08-PLAN.md
- [x] 15-09-PLAN.md
- [x] 15-10-PLAN.md
- [x] 15-11-PLAN.md
- [x] 15-12-PLAN.md
- [x] 15-13-PLAN.md
- [x] 15-14-PLAN.md
- [x] 15-15-PLAN.md
- [x] 15-16-PLAN.md

### Phase 16: Omp runs in the sandbox

**Goal:** A model working through Omp does its file mutations and commands through Realm's tools in the sandbox, and in fail-closed mode its built-in host `write`, `edit` and `bash` are gone or refused.
**Depends on:** Phase 12 (the harness test bed and the enforcement answer) and Phase 15 (the fail-closed default and the roots in `config.json`); Omp lane
**Requirements:** OMPX-02, OMPX-03, OMPX-04, OMPX-05
**Success Criteria** (what must be TRUE):
  1. The extension registers `exec`, `read`, `write`, `list` and `status` as Omp tools, each calling the daemon client with the frozen `ToolCall` shape; `retry` stays the `realm-retry` command, no `glob` tool exists, and the frozen tool schema tests pass unchanged (OMPX-02).
  2. In fail-closed mode the built-in `write`, `edit` and `bash` are removed or blocked by the mechanism the Phase 12 spike proved, the `tool_call` guard stays as a backstop, and a model-issued `bash` call is refused with a catalogue code; where the spike shows the API cannot enforce removal, the status text and the docs say fail-closed is a guard and not containment (OMPX-03).
  3. In advisory mode the Realm tools are registered, the built-in tools other than same-name `read` and `write` stay available, and the existing notice shows for the native advisory host path; registered Realm `read` and `write` displace the built-ins by the already accepted name-shadowing exception (OMPX-04).
  4. In the Phase 12 harness with the realm active, a model-issued write through the registered tool lands in the sandbox's `/workspace` and appears in the host root, and the audit log holds an admission line and a result line for it (OMPX-05).

**Notes:** Owner decision D3 (2026-10-29) permits removal or blocking of the built-ins only by the mechanism the Phase 12 spike proves; the spike answer decides whether criterion 2 reads as containment or as a guard. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Plans**: 5/4 plans complete: `16-01` (O1, host-tool policy, lifetime and registered results), `16-02` (O2, consumer controls), `16-03` (O3, production OMPX-05 acceptance; human-needed, not executed), `16-04` (O4, bounded re-attach behind `REALM_OMP_REATTACH`, default off); verification human_needed

### Phase 17: Observability and tamper-evident audit

**Goal:** An operator can read what happened from structured logs and counters, tell a gateway loss from a runner crash, and prove the audit log has not been edited.
**Depends on:** Phase 14 (reconciliation lines must be covered by the hash chain); runtime lane. Phase 17 deliberately precedes Phase 18: the session id is a log field and a file-name component from the start, and Phase 18 completes the per-project naming (MULTI-03), because structured logs and metrics make the multi-session and adoption work diagnosable.
**Requirements:** OBS-01, OBS-02, OBS-03, OBS-04
**Success Criteria** (what must be TRUE):
  1. Each audit line carries `seq` and `prev` (the sha256 of the previous line); `realm audit verify` passes an untouched file, including one with Phase 14 reconciliation lines, and names the first broken line after a middle line is edited, removed or reordered; the chain head is recovered from the last line at startup (OBS-01).
  2. The daemon log is one JSON object per line with a level, the catalogue code in a fixed field and a correlation id per `up` and per tool call; a tool call's log line carries the same correlation id as its admission and result audit lines; `package.json` gains no dependency (OBS-02).
  3. Counters and timings for tool calls by outcome, state transitions and attach duration are read over the existing control socket, and a listing of the daemon's listening sockets shows no network listener (OBS-03).
  4. With the gateway killed, `realm status` and a probe test show the new gateway-or-driver-loss code and not `AGENTOS_CRASH_LOOP`, and every table, document and test that enumerates catalogue codes includes it (OBS-04).

**Notes:** Owner decision D5 allows the one catalogue addition for gateway or driver loss (TD-05); any other catalogue change needs a reason recorded in the phase context. The design of OBS-01 covers the Merkle anchor and the reconciliation lines of Phase 14. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Recovery evidence note (superseded 2026-11-02):** the `--session`, `--file`, `--anchor` and `--head` verification, the JSON startup and failure lines, and the metrics and gateway-loss code are on the branch. The daemon log rotates under D-1704 as ratified on 2026-11-02. The remaining gaps are the live runs (scenarios 5, 6 and 10, and S17-b) and the open owner decisions recorded in 17-VERIFICATION.md.

**Plans**: 6/5 plans complete (17-01 to 17-05). 17-01 to 17-04 are implemented and committed on gsd/v3; 17-05 (live) is held for the owner's batched live window.

### Phase 18: Per-project sandboxes

**Goal:** Two projects under the configured roots each get their own active sandbox, workspace, audit file and lock table, and taking one down leaves the other running.
**Depends on:** Phase 17 (the session id is already a log field and file-name component); runtime lane
**Requirements:** MULTI-01, MULTI-02, MULTI-03, MULTI-04, MULTI-05, MULTI-06
**Success Criteria** (what must be TRUE):
  1. `docs/integration/runtime-decision.md` records one session per project workspace, superseding one session per daemon, in a commit that precedes the code that needs it (MULTI-01).
  2. Two `realm up` calls from two project directories under the configured roots yield two active sandboxes `realm-<sessionId>` with distinct `/workspace` contents; a write in one is not visible in the other; the compute driver and the gateway contract carry the workspace per sandbox, with PRD-DRV-01 handled only as far as this needs (MULTI-02, MULTI-04, MULTI-05).
  3. `realm down` for one project leaves the other active, and each session has its own record, pinned subdirectory, bind mount, audit file, lock table and status snapshot; unit tests cover the per-session pin (MULTI-03, MULTI-05).
  4. A directory outside every configured root is refused with `POLICY_DENIED` (MULTI-02).
  5. The aggregate memory and CPU commitment of concurrent sessions is bounded and documented, using existing configuration and no new catalogue code (MULTI-06).

**Notes:** The runtime decision (owner decision D5, item i) is recorded first, before any code that needs it. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Plans**: 1 recovery dependency plan (`18-01-PLAN.md`) and `18-CONTEXT.md`; D5/PR36 decision recorded, per-project runtime and acceptance incomplete
- [x] 18-01-PLAN.md
- [x] 18-02-PLAN.md
- [x] 18-03-PLAN.md
- [x] 18-04-PLAN.md
- [x] 18-04b-PLAN.md
- [x] 18-05-PLAN.md
- [x] 18-06-PLAN.md
- [x] 18-07-PLAN.md
- [x] 18-08-PLAN.md
- [x] 18-09-PLAN.md
- [x] 18-10-PLAN.md
- [x] 18-11-PLAN.md
- [x] 18-12-PLAN.md
- [x] 18-13-PLAN.md
- [x] 18-14-PLAN.md

### Phase 19: Resume and checkpoint

**Goal:** A daemon crash or restart no longer destroys a good sandbox or its files, and an operator can keep scratch data and roll a workspace back to a snapshot.
**Depends on:** Phase 18 (adoption is per session) and Phase 14 (the orphan sweep and audit reconciliation run before adoption); runtime lane
**Requirements:** RES-01, RES-02, RES-03, RES-04, RES-05
**Success Criteria** (what must be TRUE):
  1. `docs/integration/runtime-decision.md` records the reaper decision and the RT-01 mount-list amendment for the scratch volume in a commit that precedes the code that needs them (RES-01).
  2. A live scenario kills the daemon and restarts it, and the same container id is active with its `/workspace` content intact and no second container exists (RES-02, RES-05).
  3. A container that fails the create-time hardening verifier, and a container with no record, are removed at startup, and both outcomes are logged (RES-02, RES-05).
  4. A file written to the session-owned scratch volume beyond `/workspace` survives a daemon restart and is gone after `realm down` (RES-03, RES-05).
  5. The snapshot and restore commands return a modified workspace to its prior content byte for byte, using the mechanism (copy, reflink or filesystem snapshot) that a recorded spike chose (RES-04, RES-05).

**Notes:** Owner decision D5, items ii and iii: the startup reaper re-adopts a running container that passes the hardening verifier and removes what cannot be proven good, superseding the "remove everything" form of D-84, D-86 and RT-08 while keeping the no-orphan guarantee in a precise form, and RT-01's mount list gains the scratch volume. Both are recorded before the code. Live runs on the shared realm stack are serialized, because the startup reap is account-wide.

**Plans**: `19-01-PLAN.md` reconciles the existing offline implementation and received independent plan review; Phase 14/18 prerequisites, decision ancestry and current live acceptance remain open.
- [x] 19-01-PLAN.md

### Phase 20: Release pipeline hardening

**Goal:** A release is built without privilege, carries a verifiable provenance attestation, can be marked a prerelease by one workflow, and has a changelog that omits features that were removed.
**Depends on:** Phase 13 (both change the CI workflow); pipeline lane, scheduled last because it changes the release path that every earlier pull request ships through
**Requirements:** REL-01, REL-02, REL-03, REL-04
**Success Criteria** (what must be TRUE):
  1. The release workflow has an unprivileged build job and a separate publish job, and the write permissions and the publishing steps are only in the publish job, as shown by reading the workflow and by a release run (REL-01).
  2. `gh attestation verify` accepts a release artifact produced by the new workflow (REL-02).
  3. Running the manual rollback workflow on a test release marks it a prerelease and re-points the documentation (REL-03).
  4. A test over `scripts/release/changelog.mjs` shows that the commits of a feature that was later removed are absent from the generated changelog (REL-04).

**Notes:** Owner decision D6 (2026-10-29) signs off the changes under `.github/workflows/**`, `release/**` and `scripts/release/**`; each pull request cites D6 in its body, and human review before merge still applies (`AGENTS.md`). The repository settings of TD-10 (secret scanning, push protection, branch protection, `sha_pinning_required`) stay the owner's and cannot be changed from the repository; only the job split and the attestation are in this phase. The attestation is unverified until a release built by the new workflow exists.

**Recovery evidence note:** PR40 implementation and historical review metadata are not release-run proof; retain the gated-merge/test-release route only after actual current-head review and all gates, never arbitrary production rollback. The integration lane contains split release, removal semantics and known-good tag validation; its mutable-tag rollback handoff needs an immutable-commit fix. P20 retains real run, subject-digest, attestation, rollback and deployment-content evidence; shared-runner token separation is not proven OS isolation.

**Plans**: `20-01-PLAN.md` covers implementation and local readiness; `20-02-PLAN.md` depends on it and reserves exact-head human review and authorized live acceptance. Both passed independent plan review; no release action has been performed.
- [x] 20-01-PLAN.md
- [x] 20-02-PLAN.md
- [x] 20-03-PLAN.md

## Progress

**Execution Order:**
Phases execute in numeric order: 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 9.1 → 9.2 → 9.3 → 9.4 → 9.5 → 9.6 → 9.7 → 10 → 11 → 12 → 13 → 14 → 15 → 16 → 17 → 18 → 19 → 20

Milestone v3.0 phases (12 to 20) run in three parallel lanes that share no mutable state: Omp 12, 15, 16; runtime 14, 17, 18, 19; pipeline 13, 20. The Depends on line of each phase governs; the numeric order above is the default sequence when one worker runs them all. Live runs on the shared realm stack take a lock and run one at a time.

Milestone v7.0 phases (45 to 48) are independent in code and each depends on Phase 44 only. Each needs a live window on the shared realm stack, which queue on the live lock and run one at a time; the documentation edits of Phases 47 and 48 (registry rows, support matrix, gap rows) land in that order.
Milestone v8.0 phases (49 to 54) are independent in code and each depends on Phase 48 only. Phases 49 to 52 each need a live window on the shared realm stack, which queue on the live lock and run one at a time; Phases 53 and 54 are design-only (frozen designs, no live window, no code) and their HITL owner decisions are settled before any dependent implementation phase is planned.
Milestone v9.0 phases (55 to 59) are independent in code and each depends on Phase 54 only, except Phase 59 which additionally depends on the owner ratification of the Phase 53 design before any code. Phases 56, 57 and 58 each need a live window on the shared realm stack, which queue on the live lock and run one at a time; Phase 55 is hermetic-first (doctor checks on injected fakes) and needs no live window for its core.

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 1. Scaffold and Frozen Contracts | 5/5 | Complete (verification passed; tooling format gap noted) | - |
| 2. Policy, State, and Filesystem Lockdown | 6/6 | Complete (verification passed) | - |
| 3. Container Runtime and Bridges | 10/10 | Complete (verification passed with gated live items; live items deferred) | - |
| 4. Reaper, Egress Guard, and Shared Dispatcher | 7/7 | Complete (verification deferred: human) | - |
| 5. Omp Plugin, MCP, and ACP Surfaces | 6/6 | Complete (verification deferred: human) | - |
| 6. CLI, Daemon, and Host Packaging | 6/6 | Complete (verification deferred: human — 06-VERIFICATION.md, 5/5 must-haves, 6 live items) | - |
| 7. Policy Reference and Security Review | 3 units, no PLAN files | Complete (verification deferred: human — 07-VERIFICATION.md, 9/9 must-haves, 5 human items) | - |
| 8. Host Adapter Bundles | 1/1 | Complete (closed 2026-10-24 on validator exit codes; artifacts hand-written, pending owner ratification) | - |
| 9. Live Omp Verification | 3/3 | Complete (2026-10-28): plan 09-01 closed for code and unit gates on 2026-10-25; OMP-LIVE-01, -03, and -04 were run live on the final build in phase 9.6 (owner decision 2026-10-25, reinstating them from the 2026-10-23 descope); OMP-LIVE-02 met live earlier; UI-01 non-blocking recorded as a stated limitation | - |
| 9.1. Host Prerequisites and Production Gateway | 1/1 | Complete (2026-10-25): T1 to T9 with evidence; T6 reboot PASS; the main gateway's keep-alive bridge was restored after the reboot and is persistent through boot unit HC-07 | - |
| 9.2. Native Enforcement Helper | 1/1 | Complete (superseded 2026-10-28): the helper was built and gated in 2026-10-25, then removed by owner decision; enforcement is the runtime policy plus the vendored seccomp profile, proven live in phase 9.6 | - |
| 9.3. Hardened Container Lifecycle | 1/1 | Complete, VERIFIED_WITH_GAPS (2026-10-25): live acceptance 1, 4, 5, 6, 7 PASS after the reboot; acceptance 2 and 3 unit-verified, live NOT RUN; launch and active removal unit-verified | - |
| 9.4. Compute Driver gRPC | 1/1 | Complete, VERIFIED (2026-10-25): gateway connected live; create, get, list, and delete observed; limits carried to 9.5 (Ready state, PD-08 stop and start live, AuthenticateSandbox) | - |
| 9.5. Isolation Backend and Sandbox Protocol | 1/1 | Complete on the amended built-in path (2026-10-26): live T0 reached Ready with the runtime as PID 1 and the host supervisor connected; PD-15 host placement and PD-10 runtime policy decided; live checks moved to 9.6 | - |
| 9.6. Integration, Live Proof, and Cutover | 1/1 | Complete (2026-10-28): six live scenarios 28 of 28 at d2db549 (crash recovery 3 of 3 more times); Omp checks verified live; gates green (1635 pass, 0 fail, 7 skipped); owner decisions listed in the verification file | - |
| 9.7. Review-Finding Remediation | 1/1 | Complete (2026-10-28): the A10 and A18 findings fixed or recorded; four defects found by the live proof fixed (rlimit REST names, driver shutdown, doctor digest bound, verifier exit-2 classification); nine live scenarios 31 of 31 on the rebuilt image, twice (the second on the final installed build); gates at the closing code commit: 1828 tests, 1818 pass, 0 fail, 10 skipped, test:scripts 109 of 109. Pull request 6 (2026-10-29): Greptile 0, 4, then 5 of 5 over three rounds (six findings, all fixed; one was a regression from an earlier fix), CI green; on the PR head 2c401b5: 1843 tests, 1833 pass, 0 fail, 10 skipped, test:scripts 109 of 109, live suite 31 of 31 on that exact build. The RT-04 wording was amended by the owner to match ruling N1 and the other owner decisions are listed in 09.7-VERIFICATION.md | - |
| 10. Docs, Packaging, and Release 0.2.0 | 4/4 | Complete (2026-10-29): plans 10-01 to 10-03 done, HOST-03 complete; 10-04: the reserved files were reviewed by four independent lanes plus an adversarial review and a release rehearsal and upgraded (10-04-RESERVED-FILES.md), TOOL-05 was proven live, pull request 6 was merged through the ship flow with a merge commit (550a41f) after Greptile gave 5 of 5 on its final head, the release job published v0.2.0 (84d937c) with checksums and an SBOM, Pages deployed, and the released tarball passed the live suite on the production stack (31 of 31) | 2026-10-29 |
| 11. Milestone v2.0 Close | 1/1 | Complete (2026-10-29): the milestone audit ran against the built and installed product and found five defects the records had marked complete (the MCP server could not be used from Claude Code, its tool results and an exec descriptor did not match the revision and the Anthropic API, both agent surfaces advertised 0.0.0, and the Omp attach probe), all fixed in pull request 7 and released as 0.2.1 (31 of 31 on the live suite); `milestone complete v2.0 --confirm` then archived the milestone with eight requirements carried (FS-02, ANDA-01 to 04, OMP-05, PRD-DRV-01 open; UI-01 an accepted limitation) | 2026-10-29 |
| 12. Scripted-provider harness and Omp enforcement spike | 3/1 | Complete    | 2026-11-14 |
| 13. Quality ratchet | 2/1 | Complete    | 2026-11-15 |
| 14. Crash-safety pack | 2/1 | Complete    | 2026-11-14 |
| 15. Zero-config onboarding and fail-closed default | 17/16 | Complete    | 2026-11-14 |
| 16. Omp runs in the sandbox | 5/4 | Complete    | 2026-11-15 |
| 17. Observability and tamper-evident audit | 6/5 | Complete    | 2026-11-15 |
| 18. Per-project sandboxes | 16/15 | Complete    | 2026-11-15 |
| 19. Resume and checkpoint | 1/1 | Complete    | 2026-11-16 |
| 20. Release pipeline hardening | 4/3 | Complete    | 2026-11-17 |
| 21. Host plugin contract and installer | 4/4 | Complete    | 2026-11-17 |
| 22. Omp plugin on boot | 3/3 | Complete    | 2026-11-17 |
| 23. Boot integration for host plugins | 3/3 | Complete    | 2026-11-17 |
| 24. Host adapters wave 1: Claude Code, OpenCode, Codex, Kimi CLI | 4/4 | Complete    | 2026-11-17 |
| 25. Host adapters wave 2: remaining GSD Core runtimes | 4/4 | Complete    | 2026-11-17 |
| 26. Plugin contract tests, boot tests and author docs | 3/3 | Complete    | 2026-11-17 |
| 27. Anda disposition and v4.0 requirement closure | 2/2 | Complete    | 2026-11-17 |
| 28. Remove the Anda bridge | 3/3 | Complete    | 2026-11-17 |
| 29. MCP tool annotations | 2/2 | Complete    | 2026-11-17 |
| 30. Capability token spike | 2/2 | Complete    | 2026-11-18 |
| 31. Production-stack boot rehearsals for wave 1 hosts | 2/2 | Complete    | 2026-11-18 |
| 32. Capability tokens for stdio hosts | 3/3 | Complete    | 2026-11-18 |
| 33. Cold attach | 3/3 | Complete    | 2026-11-18 |
| 34. Capability tokens enforce by default | 3/3 | Complete    | 2026-11-18 |
| 35. Capability token evidence | 3/3 | Complete    | 2026-11-18 |
| 36. Live re-verification of the v1.0 open items | 3/3 | Complete    | 2026-11-18 |
| 37. Spec update | 1/1 | Complete    | 2026-11-18 |
| 38. Omp responsiveness during cold attach | 1/1 | Complete    | 2026-11-19 |
| 39. Timed-out exec kill proof | 3/3 | Complete    | 2026-11-18 |
| 40. Host ids for Muse Code, Prime Agent and Grok Build | 3/3 | Complete    | 2026-11-18 |
| 41. Daemon teardown flake | 2/2 | Complete    | 2026-11-18 |
| 42. Evidence debt | 3/3 | Complete    | 2026-11-19 |
| 43. Kimi and kimi-code rehearsal | 2/2 | Complete    | 2026-11-18 |
| 44. Omp non-blocking cold attach | 3/3 | Complete    | 2026-11-19 |
| 45. Omp responsiveness, a measurement that can yield a valid verdict | 4/4 | Complete | 2026-11-19 |
| 46. Rapid stop then up (F-41-1) | 4/4 | Complete | 2026-11-19 |
| 47. Legacy kimi production tier and environment forwarding | 3/4 with summaries (47-03 skipped by branch rule) | Complete | 2026-11-19 |
| 48. Grok Build attribution and production tiers for Muse Code, Prime Agent and Grok Build | 4/4 | Complete | 2026-11-19 |
| 49. Omp calibration repeat | 1/1 | Complete | 2026-11-19 |
| 50. Grok harness fix and production re-run | 1/1 | Complete | 2026-11-19 |
| 51. Rapid stop then up repeat (F-41-1) | 1/1 | Complete | 2026-11-19 |
| 52. Legacy kimi cause (GAP-43-03) | 1/1 | Complete | 2026-11-19 |
| 53. Concurrent binding design (HITL, owner-approved scope) | 1/1 | Complete | 2026-11-19 |
| 54. Snapshots design (HITL, owner-approved scope) | 1/1 | Complete | 2026-11-19 |
| 55. Omp plugin health check | 1/1 | Complete | 2026-11-22 |
| 56. F-51-1 cause | 1/1 | Complete (gaps_found carried; 2026-11-27 live window: 33/36 clean, row-absent x3) | 2026-11-27 |
| 57. HTIER-01 attribution retest | 1/1 | Complete (gaps_found carried; 2026-11-27 cold+warm attribution fail evidence) | 2026-11-27 |
| 58. KIMV-02 recorder fix and rerun | 1/1 | Complete (gaps_found; live criterion met 2026-11-27, GAP-43-03 closed) | 2026-11-27 |
| 59. Concurrent binding implementation | 1/1 | Complete | 2026-11-22 |

### Phase 21: Host plugin contract and installer

**Goal:** A shared host plugin contract (manifest, capability grants mapped to the existing policy gates, boot-hook port, installer engine) and a declarative table of Omp plus the 18 GSD Core runtimes, driven by a `realm host` CLI and a doctor check, proven on fixture hosts.
**Depends on:** Phase 20
**Requirements**: HOST-01, HOST-02, HOST-03, HOST-04, HOST-05, HOST-06, HOST-07, HOST-08, HOST-09
**Plans:** 4/4 plans complete

Plans:
- [x] 21-01-PLAN.md: contract types, manifest, capability catalog, runtime table (wave 1)
- [x] 21-02-PLAN.md: boot-hook port, bounds parity, conformance harness (wave 2)
- [x] 21-03-PLAN.md: installer engine, receipts, audit and logging (wave 2)
- [x] 21-04-PLAN.md: `realm host` CLI, doctor check, docs and gates (wave 3)

### Phase 22: Omp plugin on boot

**Goal:** Omp is the reference implementation of the host contract: it consumes `src/host/boot.ts`, passes the boot conformance harness, installs through `realm host install omp`, and opens Realm (daemon, sandbox) when an installed Omp session starts, even for the compiled Bun Omp.
**Depends on:** Phase 21
**Requirements**: OMPB-01, OMPB-02, OMPB-03, OMPB-04, OMPB-05, OMPB-06, OMPB-07, OMPB-08
**Plans:** 3/3 plans complete

Plans:
- [x] 22-01-PLAN.md: Omp onto src/host, plugin view, conformance run (wave 1)
- [x] 22-02-PLAN.md: Omp install recipe and adapters/omp shim (wave 1)
- [x] 22-03-PLAN.md: auto-open under Bun, presence markers, doctor and status, docs, gates, live rehearsal (wave 2)

### Phase 23: Boot integration for host plugins

**Goal:** Every supported host opens Realm on boot through one shared boot contract: a single attach implementation, a production boot driver for the stdio (MCP/ACP) hosts, per-host presence markers, a daemon-side boot report with audit and metrics, per-host failure isolation and teardown that never sends `down`.
**Depends on:** Phase 22
**Requirements**: BOOT-01, BOOT-02, BOOT-03, BOOT-04, BOOT-05, BOOT-06, BOOT-07, BOOT-08, BOOT-09
**Plans:** 3/3 plans complete

Plans:
- [x] 23-01-PLAN.md: shared attach, boot driver, adapter and manifest wiring, presence read side (wave 1)
- [x] 23-02-PLAN.md: daemon-side host-boot control method, audit chain, metrics (wave 1)
- [x] 23-03-PLAN.md: observer, realm mcp|acp boot sequence and teardown, Omp adoption, isolation tests, docs, allowlist, live rehearsal (wave 2)

### Phase 24: Host adapters wave 1: Claude Code, OpenCode, Codex, Kimi CLI

**Goal:** Real install recipes for Claude Code, OpenCode, Codex and Kimi CLI (plus a same-shaped Kimi Code row), built on an engine extended for per-host home roles, a TOML table guard and honest status, proven on fixture hosts, with gated live rehearsals and a stated evidence tier per host.
**Depends on:** Phase 23
**Requirements**: ADPT-01, ADPT-02, ADPT-03, ADPT-04, ADPT-05, ADPT-06, ADPT-07, ADPT-08, ADPT-09
**Plans:** 4/4 plans complete

Plans:
- [x] 24-01-PLAN.md: engine: home roles and env, TOML guard, status unreadable and launch (wave 1)
- [x] 24-02-PLAN.md: recipes and fixture proofs (wave 2)
- [x] 24-03-PLAN.md: gated live rehearsals (wave 3)
- [x] 24-04-PLAN.md: docs, evidence and gates (wave 4)

### Phase 25: Host adapters wave 2: remaining GSD Core runtimes

**Goal:** The remaining GSD Core runtimes get config-only recipes where their config is documented (ten hosts; the owner approved deferring windsurf, trae and zcode), with a shadow guard and a YAML owned-key kind, fixture proofs, gated live validator tiers where a host is available, and docs that state the evidence tier per host.
**Depends on:** Phase 24
**Requirements**: WAVE2-01, WAVE2-02, WAVE2-03, WAVE2-04, WAVE2-05, WAVE2-06, WAVE2-07, WAVE2-08
**Plans:** 4/4 plans complete

Plans:
- [x] 25-01-PLAN.md: eight JSON recipes (wave 1)
- [x] 25-02-PLAN.md: shadows guard, yaml-map kind, codebuddy and hermes recipes (wave 2)
- [x] 25-03-PLAN.md: gated live validator tier (wave 3)
- [x] 25-04-PLAN.md: docs, deferred-hosts, gates (wave 4)

### Phase 26: Plugin contract tests, boot tests and author docs

**Goal:** A cross-host contract checker proven by seeded defects, a real-daemon boot matrix over every stdio host, conformance mutants for the uncovered boot cases, a plugin author guide, a support matrix that a test keeps in step with the runtime table, and one tracked gaps page for the phase 21 to 25 residuals.
**Depends on:** Phase 25
**Requirements**: TEST-HOST-01, TEST-HOST-02, TEST-HOST-03, TEST-HOST-04, TEST-HOST-05, TEST-HOST-06, TEST-HOST-07, TEST-HOST-08
**Plans:** 3/3 plans complete

Plans:
- [x] 26-01-PLAN.md: cross-host contract checker and lifecycle matrix (wave 1)
- [x] 26-02-PLAN.md: boot matrix over every stdio host and conformance mutants (wave 1)
- [x] 26-03-PLAN.md: author guide, support matrix, gaps page, closure checks (wave 2)

### Phase 27: Anda disposition and v4.0 requirement closure

**Goal:** Every open Anda item is closed by a recorded owner decision: ANDA-01 to ANDA-04, the Phase 3 Anda items and OQ-P3-11 are dispositioned as removed, the v2.0 carry list is reconciled, and the replacement research is the published rationale.
**Depends on:** Phase 26
**Requirements**: ANDAX-01, ANDAX-02
**Plans:** 2/2 plans complete

Plans:
- [x] 27-01-PLAN.md: record the Anda disposition and decision (wave 1)
- [x] 27-02-PLAN.md: reconcile the v2.0 carry list (wave 2)

### Phase 28: Remove the Anda bridge

**Goal:** The Anda bridge is removed with a clean cutover: no `andaUrl` key, no `ANDA_UNREACHABLE` or `ANDA_VERSION_MISMATCH` codes, no degraded state, no doctor check or docs for it, and the release carries a breaking-change note.
**Depends on:** Phase 27
**Requirements**: ANDAX-03, ANDAX-04, ANDAX-05
**Plans:** 3/3 plans complete

Plans:
- [x] 28-01-PLAN.md: remove the bridge, andaUrl and the ANDA codes (wave 1)
- [x] 28-02-PLAN.md: remove the degraded state (wave 2)
- [x] 28-03-PLAN.md: documents, closure greps, release note (wave 3)

### Phase 29: MCP tool annotations

**Goal:** `realm mcp` advertises MCP tool annotations (read-only, destructive, idempotent, open-world) for every Realm tool, verified against the protocol revisions it serves.
**Depends on:** Phase 27
**Requirements**: MCPA-01, MCPA-02
**Plans:** 2/2 plans complete

Plans:
- [x] 29-01-PLAN.md: annotation table, pins and mutation tests (wave 1)
- [x] 29-02-PLAN.md: smoke check, docs Q9 and doc tests (wave 2)

### Phase 30: Capability token spike

**Goal:** A bounded spike answers whether a per-session capability token (least privilege and audit attribution for stdio hosts) is worth building, with a recorded build or drop decision; no production code unless the decision is build.
**Depends on:** Phase 29
**Requirements**: CAPT-01
**Plans:** 2/2 plans complete

Plans:
- [x] 30-01-PLAN.md: criteria, prototype and experiments (wave 1)
- [x] 30-02-PLAN.md: results, decision and owner checkpoint (wave 2)

### Phase 31: Production-stack boot rehearsals for wave 1 hosts

**Goal:** The wave 1 hosts that can run on this account's Podman 5.x stack boot Realm through their own CLI against the production stack, with results or named gaps recorded.
**Depends on:** Phase 28
**Requirements**: BOOTP-01, BOOTP-02
**Plans:** 2/2 plans complete

Plans:
- [x] 31-01-PLAN.md: codex session harness, boot matrix, named gaps (wave 1)
- [x] 31-02-PLAN.md: live window on the production stack: claude, opencode, codex (wave 2)

### Phase 32: Capability tokens for stdio hosts

**Goal:** A per-session, per-host capability token minted by the daemon and carried by stdio hosts gives per-host least privilege and verified audit attribution, fails closed together with policy, and is documented with the limits the Phase 30 spike measured (no defence against a same-uid reader of the token); built on the owner's override of 2026-11-17.
**Depends on:** Phase 30
**Requirements**: CAPT-02, CAPT-03, CAPT-04, CAPT-05, CAPT-06, CAPT-07, CAPT-08, CAPT-09
**Plans:** 3/3 plans complete

Plans:
- [x] 32-01-PLAN.md: token, keyring and rotation, mapping and profiles, policy key, redaction (wave 1)
- [x] 32-02-PLAN.md: control frame, gate, audit attribution, client, stdio and Omp hosts, seeded wire matrix (wave 2)
- [x] 32-03-PLAN.md: realm host token, doctor item, recipe guard, docs and decision record (wave 3)

### Phase 33: Cold attach

**Goal:** `realm mcp` answers the MCP handshake (`initialize`, `server/discover`, `tools/list`) before `ensure` and `up` complete and reports the realm as not active, so a host with a 30 s connect timeout connects on a cold start; tool calls fail closed until the session is ready and then work without a reconnect (closes GAP-31-04).
**Depends on:** Phase 32
**Requirements**: COLD-01, COLD-02, COLD-03, COLD-04
**Success Criteria** (what must be TRUE):
  1. A `realm mcp` started against a cold stack answers `initialize`, `server/discover` and `tools/list` while `up` is still running, in well under the host's 30 s connect timeout, and the reported status is not active (existing vocabulary).
  2. A tool call made before the session is ready is refused with the existing not-active refusal and does not touch the sandbox; the same connection serves tool calls once the session is ready, with no reconnect.
  3. The warm path, the status labels and the audit lines are unchanged, shown by the existing contract and smoke tests plus new tests for the not-active window and the transition.
  4. The claude, opencode and codex production tiers pass from a cold start on the live stack with the warm-up removed from the test harness, and `GAP-31-04` is closed with that evidence.

**Plans:** 3/3 plans complete

Plans:
- [x] 33-01-PLAN.md: Make realm mcp answer the MCP handshake and tools/list at once, run ensure, up and the readback in the background, refus (wave 1)
- [x] 33-02-PLAN.md: Write the serve-early contract into the three integration pages that state the boot order and the readiness signal, and  (wave 2)
- [x] 33-03-PLAN.md: Remove the warm-up from the live harness, add a direct cold probe that shows the early handshake, the refusal and the tr (wave 3)

### Phase 34: Capability tokens enforce by default

**Goal:** The default of `capabilityTokens.mode` becomes `enforce` as a recorded breaking change: stale or unlabelled clients are refused with a clear message, a documented policy value opts out, doctor says what to do, and every client shipped in the repository attaches and works.
**Depends on:** Phase 33
**Requirements**: ENF-01, ENF-02, ENF-03, ENF-04
**Success Criteria** (what must be TRUE):
  1. A policy file with no `capabilityTokens` key, and a missing policy file, load with `mode` `enforce`; the schema, the defaults, `docs/policy-reference.md` and the README agree, and the tests that relied on `off` are updated.
  2. The stdio hosts, Omp, ACP and `realm mcp` each attach and complete a tool call under the default, with no policy edit.
  3. A stale or unlabelled client is refused with a message that names the cause and the fix; `"mode": "off"` restores the old behaviour; `realm doctor` shows the guidance.
  4. The change ships under commits whose subjects carry `!`, and the migration notes and release note text are in the docs.

**Plans:** 3/3 plans complete

Plans:
- [x] 34-01-PLAN.md: Make every test that is not about capability tokens independent of the default of capabilityTokens.mode, while the defau (wave 1)
- [x] 34-02-PLAN.md: Flip the default of capabilityTokens.mode to enforce, with the schema, the one shared default, the eager keyring, the do (wave 2)
- [x] 34-03-PLAN.md: Prove that every client the repository ships works under the new default, explain the refusal of the ones that do not, l (wave 3)

### Phase 35: Capability token evidence

**Goal:** The capability token claims are backed by evidence: the token tests pass end to end as a non-root user on a `ptrace_scope` 1 host, the memory-read probe has a recorded result, and enforce is proved live on the production stack with claude through the daemon.
**Depends on:** Phase 34
**Requirements**: EVID-01, EVID-02, EVID-03
**Success Criteria** (what must be TRUE):
  1. The token test suites run end to end as a non-root user on a host whose `ptrace_scope` is 1, and the pass or fail result with the host facts is recorded.
  2. The `/proc/PID/mem` probe runs as a non-root, non-descendant, same-uid process, and its result (read succeeded or refused) is recorded in the limits either way.
  3. A live run on the production stack attaches claude through the daemon under enforce, a tool call succeeds, and the audit lines carry the host and the kid, verified by `realm audit verify` and a read of the lines.
  4. Each piece of live evidence is dated and kept outside the repository, and the phase record cites it.

**Plans:** 3/3 plans complete

Plans:
- [x] 35-01-PLAN.md: Create the evidence page and its guard, then run the capability token tests as a regular user (the realmlive account, ui (wave 1)
- [x] 35-02-PLAN.md: Build the memory probe that can settle the Phase 32 claim, run it as a non-root, non-descendant, same-uid process agains (wave 2)
- [x] 35-03-PLAN.md: Prove enforce mode on the production stack with a real host attached: claude through the daemon, the default policy (enf (wave 3)

### Phase 36: Live re-verification of the v1.0 open items

**Goal:** Each v1.0 live item that this host can run is re-verified with dated evidence outside the repository, or carried with a named reason; the Anda live handshake and licence items are closed as dropped by D-27-01.
**Depends on:** Phase 32
**Requirements**: V1LIVE-01, V1LIVE-02
**Success Criteria** (what must be TRUE):
  1. The doctor and control-socket live modes, the two reaper live checks, Muse Code and Hermes loading, and Omp responsiveness each have a recorded status: re-verified with a dated run, or carried with a named reason.
  2. No item of the v1.0 open list is left without a status; the Anda live handshake and licence items read dropped by D-27-01.
  3. The live evidence is kept outside the repository and the phase verification cites it by date and command.

**Plans:** 3/3 plans complete

Plans:
- [x] 36-01-PLAN.md: Build the checks that do not exist yet for three v1.0 open items and run the two that need no production stack: a Muse C (wave 1)
- [x] 36-02-PLAN.md: Close what needs no production stack and no new code: record the four Anda items as dropped (V1LIVE-02), run the two exi (wave 1)
- [x] 36-03-PLAN.md: Open the live window under the owner's control, run the seven production-stack checks of the v1.0 open list (live closeo (wave 2)

### Phase 37: Spec update

**Goal:** `docs/specs/realm-spec.xml` no longer describes the Anda bridge and no longer requires `andaUrl` or the degraded state; this is an owner-directed edit of the spec (instruction of 2026-11-18; reason: the bridge was removed in v4.0 under D-27-01), and all other spec content is kept.
**Depends on:** Phase 32
**Requirements**: SPEC-01
**Success Criteria** (what must be TRUE):
  1. The spec has no statement that describes the Anda bridge, requires `andaUrl`, or requires the degraded state, and the references to them in the spec's other sections are removed or retired.
  2. A diff of the spec shows only those removals and retirements; every other statement is unchanged.
  3. The pull request body records the owner's instruction of 2026-11-18 and the reason.

**Plans:** 1/1 plans complete

Plans:
- [ ] TBD (run /gsd-plan-phase 37 to break down)

### Phase 38: Omp responsiveness during cold attach

**Goal:** `get_state` is measured across the Omp cold attach on a quiet host (one-minute load per CPU below 0.5) with `test/integration/omp-responsiveness.test.ts`; if the measurement exceeds the harness thresholds, the Omp extension path answers before `up` completes (as `realm mcp` does since Phase 33) and the measurement is repeated; the numbers are recorded either way (OI-11; Linear SPE-34662).
**Depends on:** Phase 37
**Requirements**: OMPR-01, OMPR-02, OMPR-03
**Success Criteria** (what must be TRUE):
  1. A cold-attach run on a quiet host (load per CPU below 0.5 at the start) completes with at least 40 probes over a window of at least 10 s, and the maximum, the 95th percentile and the host facts are recorded in the phase and in `docs/integration/omp.md`.
  2. If the maximum exceeds 1000 ms or the 95th percentile exceeds 500 ms, the Omp extension path is changed so that it answers before `up` completes, no mutation runs before the session is ready, and a repeat run passes; if the first run passes, the phase records that no code change was needed.
  3. The existing status vocabulary, the not-active refusal and the audit lines are unchanged, shown by the existing Omp and contract tests plus a test for the not-active window of the Omp path if the path changed.
  4. The OI-11 row reads closed on the quiet-host evidence, or stays open with the measured numbers and a named reason.

**Plans:** 1/1 plans complete

Plans:
- [x] 38-01-PLAN.md: Measure the Omp cold attach on a quiet host with the existing harness, add the diagnostics that say where a stall sits,  (wave 1)
- [x] 38-02-PLAN.md: Change the Omp path only where the quiet-host evidence says the extension's own work is the cause, prove with hermetic t (wave 2). Superseded by Phase 44, not executed
- [x] 38-03-PLAN.md: Repeat the quiet-host measurement on the build or the harness that plan 38-02 changed, with the same frozen rule, record (wave 3). Superseded by Phase 44, not executed

### Phase 39: Timed-out exec kill proof

**Goal:** A live closeout test where a sleeper outlives the timeout window shows the sleeper dead (not merely finished) after `TOOL_TIMEOUT`, within a bound, by a proof independent of the sleeper's own run time; the kill path is fixed if the sleeper survives (finding F-3; Linear SPE-34663).
**Depends on:** Phase 37
**Requirements**: EXEC-01, EXEC-02, EXEC-03
**Success Criteria** (what must be TRUE):
  1. The live test runs a sleeper longer than its own observation window, receives the retryable `TOOL_TIMEOUT`, and then finds, by a process-state check inside the sandbox, that the sleeper and its children are gone within a stated bound.
  2. If the sleeper survives in a first run, the kill path is fixed so that a timed-out exec's process tree is killed, and a hermetic test fails without the fix and passes with it.
  3. The session stays usable after the kill (a following exec succeeds), and the `TOOL_TIMEOUT` reply, the per-call bound and the audit line are unchanged for callers.
  4. Finding F-3 is closed with the dated live evidence and its limits stated.

**Plans:** 3/3 plans complete

Plans:
- [x] 39-01-PLAN.md: Build the live proof of EXEC-01: a process-state check inside the sandbox, before, during and after a timed-out exec, th (wave 1)
- [x] 39-02-PLAN.md: Fix the kill path (EXEC-02): a timed-out exec's process tree is ended inside the sandbox by a watchdog that does not dep (wave 2)
- [x] 39-03-PLAN.md: Open the live window under the owner's control, run the kill proof twice (on a build without the fix, then on the fixed  (wave 3)

### Phase 40: Host ids for Muse Code, Prime Agent and Grok Build

**Goal:** Muse Code, Prime Agent and Grok Build get host ids and manifests, recipes or launcher labels so that they work under the enforce default (GAP-34-01 closed), with the contract checker, the support matrix and the docs updated; a host with no verifiable config surface stays config-only with a label in its launcher.
**Depends on:** Phase 37
**Requirements**: HOSTID-01, HOSTID-02, HOSTID-03
**Success Criteria** (what must be TRUE):
  1. The three host ids are in the host-id list and the policy `profiles` schema, and a test pins both lists to the host layer so they cannot drift.
  2. Each of the three hosts attaches and completes a tool call under the default `enforce` mode with no policy edit, attributed to its own host id in the audit line (Grok Build no longer reads as `claude`).
  3. The guard test of labelled launchers has no named exception left, and the contract checker, the support matrix and `docs/integration/host-plugin-gaps.md` (GAP-34-01 closed) agree with the registry.
  4. The docs site build and `check:docs` pass, and the migration notes tell an existing install of these hosts what to change.

**Plans:** 3/3 plans complete

Plans:
- [x] 40-01-PLAN.md: Teach the json-merge recipe the two things Muse Code needs to be safe, and teach the contract checker to read the one ar (wave 1)
- [x] 40-02-PLAN.md: Give Muse Code, Prime Agent and Grok Build their host ids, rows, recipes and labelled launchers, update every list and c (wave 2)
- [x] 40-03-PLAN.md: Run the three hosts' own CLIs against what the recipes write, record the dated results, and make every document agree wi (wave 3)

### Phase 41: Daemon teardown flake

**Goal:** The report `daemon.stopped code=REALM_STOPPING failedTeardowns=1` after about 30 s in a stop with a sandbox container is reproduced, its cause found, and the fix or bound proved by a hermetic test and a live run.
**Depends on:** Phase 37
**Requirements**: TEAR-01, TEAR-02
**Success Criteria** (what must be TRUE):
  1. A recorded reproduction (hermetic or live) shows the stop with a sandbox container reaching `failedTeardowns=1` and `REALM_STOPPING`, with the timing and the cause named in the phase record.
  2. The cause is fixed or bounded in the code, and a hermetic test fails without the change and passes with it.
  3. A live run on the production stack stops the daemon with a sandbox container and the `daemon.stopped` line reports `failedTeardowns=0` with no `code`.
  4. The `daemon.stopped` event contract (the `failedTeardowns` count and the first failure code) is unchanged.

**Plans:** 2/2 plans complete

Plans:
- [x] 41-01-PLAN.md: Reproduce the report daemon.stopped code=REALM_STOPPING failedTeardowns=1 after about 30 s hermetically, record its caus (wave 1)
- [x] 41-02-PLAN.md: Prove the fix on the production stack (wave 2)

### Phase 42: Evidence debt

**Goal:** The v5.0 evidence debt is paid: the whole unit suite runs as uid 5002 (EVID-01 Set B) and a script under `scripts/check` reports commit subjects that are breaking but lack the `!` marker on a pull request range, enforcing where the gate conventions allow and report-only where enforcement needs a workflow change.
**Depends on:** Phase 38, Phase 39, Phase 40, Phase 41
**Requirements**: DEBT-01, DEBT-02, DEBT-03
**Success Criteria** (what must be TRUE):
  1. The whole unit suite runs as a non-root user (uid 5002) and its pass and fail counts are recorded with the host facts, failures included as findings.
  2. The guard script has tests that fail on a seeded breaking commit without `!` and pass when the marker is present or the range lands as a merge commit.
  3. The guard is wired into the repository's gate conventions; where enforcement would need a change under `.github/workflows/**` it stays report-only and the needed change is written down for human review.
  4. The `check:docs` and `check:gates` gates pass with the new script.

**Plans:** 3/3 plans complete

Plans:
- [x] 42-01-PLAN.md: Build the breaking-change marker guard and wire it into the repository's gate conventions: a script under scripts/check  (wave 1)
- [x] 42-02-PLAN.md: Pay the second half of the breaking-change debt: show what the guard does on the history that produced the ENF-04 partia (wave 2)
- [x] 42-03-PLAN.md: Run the whole unit suite as a regular user (the realmlive account, uid 5002) on the finished v6.0 code, and record the t (wave 3)

### Phase 43: Kimi and kimi-code rehearsal

**Goal:** Kimi CLI and Kimi Code CLI are installed in a scratch location outside the repository and run through the validator and production tiers as for claude, opencode and codex, with results or named blockers recorded (GAP-24-02).
**Depends on:** Phase 37
**Requirements**: KIMI-01, KIMI-02
**Success Criteria** (what must be TRUE):
  1. Each of the two CLIs is installed outside the repository, and its version and the install source are recorded with the date.
  2. The validator tier and the production tier run for each CLI that can run, and the result is recorded in `docs/integration/wave1-boot-matrix.md` with the evidence label.
  3. Anything that cannot run has a named blocker (for example the archived `kimi` stub), and `GAP-24-02` and the support matrix read the evidence tier reached.
  4. The scratch installs are removed and the production stack is left as found (no leftover container or session).

**Plans:** 2/2 plans complete

Plans:
- [x] 43-01-PLAN.md: Give the two Kimi hosts the live test wiring they lack so Plan 43-02 can run them: add kimi-code to the live table and t (wave 1)
- [x] 43-02-PLAN.md: Install both Kimi CLIs outside the repository, run the validator and production tiers for each one that can run, and rec (wave 2)

### Phase 44: Omp non-blocking cold attach (owner-directed from loaded-host evidence)

**Goal:** The Omp extension answers `get_state` as early in the cold attach as the extension controls (it loads about 42 modules instead of about 98 and starts the attach one event-loop turn after the session handler, fail closed kept), the harness verdict window starts at Omp ready, and the effect is measured by a paired before/after comparison on the loaded host (at least five valid pairs, interleaved, each against its own no-extension control), labelled loaded and paired and never cited as a quiet-host measurement; built on the owner's override of the Phase 38 VOID outcome (2026-11-18/19). OI-11 stays Carried.
**Depends on:** Phase 38
**Requirements**: OMPR-04, OMPR-05, OMPR-06
**Success Criteria** (what must be TRUE):
  1. The responsiveness harness reads its cold-attach verdict over the window that starts at Omp's ready frame, records a control-relative comparison and the host CPU pressure as a labelled secondary measure, and leaves every threshold and the Phase 38 decision constants unchanged; the baseline instability is recorded as a finding.
  2. The static import closure of the Omp extension reaches no CLI, doctor, MCP or ACP module and reaches `node:child_process` only through `src/daemon/launch.ts`; the attach starts through an injected deferral that skips an ended or superseded session; no mutation runs before the session is ready, shown by an attach-window test and the unedited Omp, boot and contract suites.
  3. The paired decision rule exists as code with a passing hermetic test before the first paired run; the window records at least five valid pairs (or the outcome VOID), every number labelled loaded and paired, and the outcome (EFFECT, NO-EFFECT, REGRESSION, NOT-REPRODUCED or VOID) follows the rule.
  4. The records and the OI-11 row state the owner override of the VOID outcome and read Carried with the paired outcome; no document says OI-11 is closed, OMPR-01 is met, or a quiet-host measurement was made.

**Plans:** 3/3 plans complete

Plans:
- [x] 44-01-PLAN.md: supersede 38-02 and 38-03, attribution, harness correction (ready window, control-relative secondary, CPU pressure), the paired arm test and the frozen paired rule as code (wave 1)
- [x] 44-02-PLAN.md: K1 launch module split with full cutover and lint and gate swap, K2 injected deferral, attach-window test, docs (wave 2)
- [x] 44-03-PLAN.md: the paired loaded window (blocking human), the record, the outcome, docs, ledger line and label (wave 3)

### Phase 45: Omp responsiveness, a measurement that can yield a valid verdict

**Goal:** The Omp cold-attach responsiveness is measured under a design that can yield a valid verdict on this shared host: a feasibility record of the isolation primitives, a deterministic in-process stall probe, a live harness that gates validity on scoped contention (not the host load average) and attributes each stall, control and cold attach alternating order, and a baseline validity bound frozen from a calibration. The live window's outcome resolves OMPR-01, OMPR-06 and OI-11 honestly (Linear SPE-34730).
**Depends on:** Phase 44
**Requirements**: OMPV-01, OMPV-02, OMPV-03, OMPV-04, OMPV-05, OMPV-06
**Success Criteria** (what must be TRUE):
  1. A dated feasibility record names each host-isolation and contention-measurement primitive the realm account can use (delegated cgroup or transient scope, `cpuset`, per-cgroup `cpu.pressure`, `taskset`, process run-queue delay, system CPU pressure) with the command or read that showed it, and the measurement design is frozen from that record before any verdict run.
  2. The in-process stall probe is a hermetic test that drives the real extension attach path with a scripted control socket and scripted `up` latencies, fails on a seeded blocking attach (red first), passes on the current extension, and returns the same verdict when a CPU burner runs beside it.
  3. The live harness decides validity from the contention the Omp process tree experienced and not from the one-minute load average, attributes each unanswered-probe interval to on-CPU time, run-queue delay or sleep, alternates the order of control and cold attach inside each pair, and keeps every verdict threshold and the Phase 38 constants unchanged; the validity constants, the recalibrated baseline bound and the decision table are code with a hermetic test written before the first live run.
  4. A live window on the production stack ends in exactly one of PASS, FINDING with a named cause, NOT-REPRODUCED or VOID by that rule; every number is labelled with its tier, the host facts, commit, Omp version and isolation are recorded in the phase and in `docs/integration/omp.md`, and the stack is left with zero containers, sandboxes, workspace entries and daemons.
  5. OMPR-01, OMPR-06 and OI-11 read the outcome: closed with the evidence on PASS or FINDING (OMPR-06 on the valid pairs the rule needs), carried with the owner's options on VOID, and never closed on VOID or on the hermetic probe alone; if the finding names the extension, the fix keeps fail closed, is shown red first, and any growth beyond the `src/omp/plugin.ts` ceiling goes to a new module; the status of UI-01 stays the owner's call.
**Plans:** 4/4 plans complete

Plans:
- [x] 45-01-PLAN.md: the dated feasibility record of the isolation and contention primitives as the realm account (human), and the design frozen from it (wave 1)
- [x] 45-02-PLAN.md: the hermetic in-process stall probe, red first on a seeded blocking attach and load invariant (wave 1)
- [x] 45-03-PLAN.md: the harness: scoped runs, contention validity, stall attribution, alternating order, calibration derivation, the verdict table and the paired validity cutover, as code with hermetic tests (wave 2)
- [x] 45-04-PLAN.md: the calibration and its freeze, the live verdict window (blocking human), the record, the resolution of OMPR-01, OMPR-06 and OI-11, and the conditional fix (wave 3) — outcome VOID (calibration) twice; no frozen bound

### Phase 46: Rapid stop then up (F-41-1)

**Goal:** `realm up` right after a rapid stop, which failed once with `OPENSHELL_START_FAILED` in Phase 41 (finding F-41-1), is reproduced live, its cause is established, and the fix or bound is proved by a hermetic test and a live loop (Linear SPE-34731).
**Depends on:** Phase 44
**Requirements**: STOP-01, STOP-02, STOP-03, STOP-04
**Success Criteria** (what must be TRUE):
  1. A live loop on the production stack stops a daemon that holds a sandbox and starts `realm up` at once on the same sandbox name, with no settle and also under CPU load, and either reproduces the failure with the timeline of every component kept outside the repository or records 50 consecutive non-failing iterations per variant and carries F-41-1 with that evidence and a hermetic pin of the suspected mechanism.
  2. The cause is recorded in `docs/integration/runtime-decision.md` in place of the INFERENCE paragraph: the component whose late teardown or missing wait reaches the new sandbox, with timestamps and the cause code of the refusal.
  3. The cause is fixed or bounded in the code with an explicit timeout on every wait, fail closed and the no-orphan guarantee kept, the `daemon.stopped` contract and the 29-code error catalogue unchanged, and a hermetic test that fails without the change and passes with it.
  4. A live run does at least 20 consecutive stop-then-up iterations on one sandbox name with zero `OPENSHELL_START_FAILED`, `failedTeardowns` 0 in every `daemon.stopped` row and zero residue; the variant c stop of Phase 41 that wrote no `daemon.stopped` row is explained or recorded as a finding.
**Plans:** 4/4 plans complete

Plans:
- [x] 46-01-PLAN.md: Rapid stop-then-up live harness, hermetic helpers, the timeline of every component (STOP-01, STOP-04) (wave 1)
- [x] 46-02-PLAN.md: HUMAN-NEEDED live reproduction window, 50 consecutive iterations per variant, frozen outcome word (STOP-01, STOP-02) (wave 2) — outcome OTHER-FAILURE (F-46-1)
- [x] 46-03-PLAN.md: Cause record, red-first hermetic test, fix or bound, runtime-decision paragraph (STOP-02, STOP-03) (wave 3) — F-46-1 containerConfirm fix
- [x] 46-04-PLAN.md: HUMAN-NEEDED 20-iteration live verification and the variant c row explanation (STOP-04) (wave 4) — outcome VOID; 20/20 per variant but VOID by rule

### Phase 47: Legacy kimi production tier and environment forwarding

**Goal:** The legacy kimi-cli 1.51.0 production-tier failure (GAP-43-03) is reproduced with its logs kept and its cause established, and the environment forwarding of GAP-43-01 is closed by live evidence, with the recipe, the docs and the support matrix agreeing (Linear SPE-34732).
**Depends on:** Phase 44
**Requirements**: KIMV-01, KIMV-02, KIMV-03, KIMV-04
**Success Criteria** (what must be TRUE):
  1. The legacy kimi-cli 1.51.0 is installed in a scratch location outside the repository and its production tier is rerun with the wire recorder log and the full output of `kimi mcp test realm` kept outside the repository; the dated result tells apart a `tools/list` response never written, one written after the client closed, and an error response.
  2. The cause is recorded as the legacy client, `realm mcp` or the stack; a cause in `realm mcp` is fixed with a hermetic test that fails without the fix and the production tier passes, and a cause in the client leaves the tier passing in a documented variant or the owner's decision to retire the archived row recorded (OQ-24-01).
  3. Which of `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` and `REALM_DRIVER_SOCKET` a legacy kimi user needs to reach a non-default stack is shown live with no names restored by the recorder; if any is needed the `kimi` recipe writes an `env` block of those names only, equal to what the host's own writer produces, with a migration note; if none is needed GAP-43-01 closes as not needed, or the owner retires the row (OQ-43-03).
  4. `GAP-24-02`, `GAP-43-01`, `GAP-43-03`, the support matrix, `docs/integration/wave1-boot-matrix.md`, the host registry note and the contract checker agree; the scratch installs are removed and the stack is left as found.
**Plans:** 4/4 plans complete (47-03 skipped by its own branch rule, no summary)

Plans:
- [x] 47-01-PLAN.md: Timeline recorder, frozen classification and attribution rules as code, evidence and reach support, variant switches, the two probes and the early-close characterization (test support only) (wave 1)
- [x] 47-02-PLAN.md: Scratch reinstall of kimi-cli 1.51.0 and the owner-supervised window: controls, reproduction with the logs kept, cause attribution, environment ablation and probes (the dated record 47-WINDOW.md) (wave 2) — NOT-REPRODUCED / NOT-ESTABLISHED
- [x] 47-03-PLAN.md: Act on the cause and the environment result: the realm mcp fix with a red-first test, a documented variant, the recipe env block or the accepted-residual, and the live re-run where something changed (wave 3) — Branch D + E-B only; no change exercised, live re-run skipped by rule
- [x] 47-04-PLAN.md: Registry, gap rows, support matrix, wave 1 page, snippet, contract page and checker agree; migration note; scratch removal; stack as found (wave 4) — GAP-43-01 accepted-residual

### Phase 48: Grok Build attribution and production tiers for Muse Code, Prime Agent and Grok Build

**Goal:** A Grok Build session is attributed `grok-build` even beside the shared Claude files (GAP-40-01), and Muse Code, Prime Agent and Grok Build each have a production tier on the production stack, or a named blocker, with the registry, the support matrix and the docs agreeing (Linear SPE-34733).
**Depends on:** Phase 44
**Requirements**: HTIER-01, HTIER-02, HTIER-03, HTIER-04, HTIER-05
**Success Criteria** (what must be TRUE):
  1. A live Grok Build session with a `realm` server present in both `config.toml` and the shared Claude files writes an audit line attributed `grok-build`, through an entry or bundle of its own or a launcher label that wins; if Grok Build offers no such seam, GAP-40-01 stays accepted-residual with the missing host feature named and the verified workaround documented.
  2. For each of Muse Code, Prime Agent and Grok Build, a cold attach on the production stack with no warm-up and a new project directory shows the host launching `realm mcp --host ID`, the handshake, `tools/list` and the six tools on the wire, with the installed version and the date recorded and the registry tier updated; or a named blocker is recorded.
  3. The registry rows, the support matrix, `docs/integration/host-plugin-contract.md` (the statement that no wave 2 host has a production tier and the Phase 40 evidence table), `docs/integration/host-plugin-gaps.md`, the host pages and the pinning tests agree with each other.
  4. `test/integration/enforce-default.test.ts` still attaches and completes a call for every host id under the default, and any launcher the attribution mechanism adds is covered by the labelled-launcher guard test.
**Plans:** 4/4 plans complete

Plans:
- [x] 48-01-PLAN.md: Probe matrix of what the three hosts do without a credential and which Grok Build source wins; the GAP-40-01 attribution outcome by the rule of D-48-05; a gated validator step; a Grok-owned launcher only if the matrix shows a cell it fixes (wave 1) — Outcome A
- [x] 48-02-PLAN.md: Production-tier tests for Muse Code, Prime Agent and Grok Build (or registry blockers), hermetic helper rows, registry T3 entries, regenerated matrix block (wave 2)
- [x] 48-03-PLAN.md: HUMAN-NEEDED live window as the realmlive account: Grok Build attribution attach with its Claude-alone control and the three production tiers, evidence outside the repository, stack as found (wave 3) — Muse passed, Grok failed at install (GAP-48-03)
- [x] 48-04-PLAN.md: Registry, matrix, wave 1 page, contract page, gap rows, host pages and pinning tests agree with the window results only (wave 4) — Muse `proven`

### Phase 49: Omp calibration repeat

**Goal:** The Omp cold-attach measurement gets a frozen bound on this host: the bracket-arithmetic fix lands red-first, a recalibration freezes `CALIBRATED_BOUNDS`, and a live window under the frozen design re-resolves OMPV-04 with OMPR-01, OMPR-06 and OI-11 carried honestly.
**Depends on:** Phase 48
**Requirements**: OMPV-04
**Success Criteria** (what must be TRUE):
  1. The bracket-arithmetic fix in the calibration harness is shown red first by a hermetic test and passes after the fix, with the counted numbers recorded.
  2. A recalibration on this host freezes `CALIBRATED_BOUNDS` in code before the first verdict run, from recorded runs only, and no constant changes after a verdict is seen.
  3. A live window on the production stack under the frozen design ends in exactly one of PASS, FINDING, NOT-REPRODUCED or VOID by a rule that is code with a hermetic test before the first live run; every number is labelled with its tier and host facts, commit, Omp version and isolation.
  4. OMPV-04 is met on the frozen bound or carried with a stated, tested reason; OMPR-01, OMPR-06 and OI-11 close only on PASS or FINDING with the valid pairs the rule needs, never on VOID or on the hermetic probe alone.
**Plans**: TBD

### Phase 50: Grok harness fix and production re-run

**Goal:** The Grok Build install reaches the host: `productionOverrides` creates `<grok-home>/.grok`, and the live Grok attach and production tier rerun with registry, matrix and docs agreeing.
**Depends on:** Phase 48
**Requirements**: HTIER-01, HTIER-04
**Success Criteria** (what must be TRUE):
  1. The harness fix is covered by a hermetic test: `productionOverrides` creates `<grok-home>/.grok` so install runs instead of failing with `config-home-missing` (GAP-48-03).
  2. A live Grok Build session on the production stack writes an audit line attributed `grok-build` with the host launching `realm mcp --host grok-build`, the handshake, `tools/list` and the six tools on the wire; or a named blocker replaces the pass with the missing host feature named.
  3. Grok Build has a production tier by the HTIER-02 standard, or a named blocker; the registry row, support matrix, `docs/integration/host-plugin-gaps.md` and host pages agree with the result.
  4. `test/integration/enforce-default.test.ts` still attaches and completes a call for every host id under the default.
**Plans**: TBD

### Phase 51: Rapid stop then up repeat (F-41-1)

**Goal:** `realm up` right after a rapid stop is retested live to the iteration bar: 50 consecutive stop-then-up iterations per variant, or the suspected mechanism is pinned hermetically and F-41-1 stays carried with that evidence.
**Depends on:** Phase 48
**Requirements**: STOP-01, STOP-02, STOP-03, STOP-04
**Success Criteria** (what must be TRUE):
  1. F-41-1 is reproduced live (`OPENSHELL_START_FAILED` on an immediate up after a stop, with no settle, also under CPU load) with iteration count and the timeline of daemon, gateway, driver, supervisor and Podman kept outside the repository; if 50 per variant do not reproduce it, the non-reproduction is recorded and the suspected mechanism pinned hermetically.
  2. The cause is established from that evidence and recorded in `docs/integration/runtime-decision.md`, or carried with the hermetic pin and a stated reason.
  3. The cause is fixed or bounded with every wait bounded, and a live run does at least 20 consecutive stop-then-up iterations with no `OPENSHELL_START_FAILED`; a fix never weakens teardown bounds or the no-orphan guarantee.
**Plans**: TBD

### Phase 52: Legacy kimi cause (GAP-43-03)

**Goal:** The narrowed legacy kimi cause is established or narrowed further: live evidence names the component that fails (client, `realm mcp` or stack), or the narrowed cause is recorded with the evidence that bounds it.
**Depends on:** Phase 48
**Requirements**: KIMV-02
**Success Criteria** (what must be TRUE):
  1. A live rerun keeps the logs and names the failing component, or records which ablation step bounds the narrowed cause, with version and date recorded.
  2. KIMV-02 is met with the cause established and recorded in the phase and the gap rows, or carried with a stated, tested reason; GAP-43-03 is not relabelled.
  3. Any `realm mcp` fix keeps fail closed and is shown red first; recipe, docs and matrix agree with the result.
**Plans**: TBD

### Phase 53: Concurrent binding design (HITL, owner-approved scope)

**Goal:** A frozen design for concurrent binding of sandboxes exists and the owner has approved it: the binding semantics, the conflict rules and the failure modes are decided, and no code is written until they are.
**Depends on:** Phase 48
**Requirements**: CBIND-01, CBIND-02
**Success Criteria** (what must be TRUE):
  1. A dated design record states the concurrent-binding semantics (what binds, what conflicts, what waits), the identity of a binding, and the failure modes, each with the owner decision that settled it; the HITL owner decisions are listed as owner-approved scope.
  2. The design names the code surfaces it would touch and the contract changes it would need, with a migration note where an existing contract changes; no compatibility shims are left in the design.
**Plans**: TBD

### Phase 54: Snapshots design (HITL, owner-approved scope)

**Goal:** A frozen design for durable workspace snapshots exists and the owner has approved it: the snapshot contents, durability guarantees and restore semantics are decided on top of the RES-04 checkpoint mechanism, and no code is written until they are.
**Depends on:** Phase 48
**Requirements**: SNAP-01, SNAP-02
**Success Criteria** (what must be TRUE):
  1. A dated design record states the snapshot contents, the durability guarantee (what survives a daemon restart and a crash), and the restore semantics (byte-for-byte return to prior content), each with the owner decision that settled it; the HITL owner decisions are listed as owner-approved scope.
  2. The design states how it composes with RES-04 checkpoint create/restore, the scratch volume and the no-orphan guarantee, and the code surfaces and contract changes it would need; no compatibility shims are left in the design.
**Plans**: TBD

### Phase 55: Omp plugin health check

**Goal:** `realm doctor` reports the Omp plugin install and health state with its fix text, and the Omp lifecycle runbook documents the failing cases and their remedy, so an operator can diagnose a missing or broken plugin without reading source.
**Depends on:** Phase 54
**Requirements**: HEALTH-01, HEALTH-02
**Success Criteria** (what must be TRUE):
  1. A doctor check (pinned by an enumerating hermetic test over injected fakes) reports pass when the Omp plugin is installed and healthy, and warn or fail with a fix text naming the remedy for each failing case (not installed, wrong version, not loaded); the check is read-only and never installs or removes anything except through `doctor --fix`.
  2. The check is bounded like every other doctor probe (a timeout on every read), carries no host-local absolute path, and the enumerating tests and doctor docs list the new check in the same pull request.
  3. The Omp lifecycle runbook gains a section that maps each failing doctor outcome to its remedy steps, with the live evidence or dated receipt cited, and no step that signals a process the operator did not start.
**Plans**: TBD

### Phase 56: F-51-1 cause

**Goal:** The F-51-1 dirty variant-c stop cause is established from a captured failed-step cause code and recorded in `runtime-decision.md`, and the cause is fixed or bounded with a clean 20-iteration run.
**Depends on:** Phase 54
**Requirements**: STOP-05, STOP-06
**Success Criteria** (what must be TRUE):
  1. A live window captures the failed step and its cause code for every dirty stop (the Phase 51 gap: AGENTOS_STOP_FAILED with no failed-step code), with the timeline of daemon, gateway, driver, supervisor and Podman kept outside the repository.
  2. STOP-05 is met with the cause established and recorded in `docs/integration/runtime-decision.md` (which step fails and why), or carried with a stated, tested reason; F-51-1 is not folded into F-41-1.
  3. The cause is fixed or bounded with every wait bounded, and a live run does at least 20 consecutive variant-c stop-then-up iterations with `failedTeardowns` 0; a fix never weakens teardown bounds or the no-orphan guarantee.
**Plans**: TBD

### Phase 57: HTIER-01 attribution retest

**Goal:** The Grok Build both-files audit line is retested live with the Phase 50 harness fix in place: a Grok session beside the shared Claude files is attributed `grok-build` in the audit log, or GAP-40-01 stays accepted-residual with the missing host feature named.
**Depends on:** Phase 54
**Requirements**: HTIER-01
**Success Criteria** (what must be TRUE):
  1. A live Grok Build session on the production stack writes an audit line attributed `grok-build` with the host launching `realm mcp --host grok-build`, the handshake, `tools/list` and the six tools on the wire; the warm variant runs if the cold mandatory audit is the blocker, and the outcome is recorded either way.
  2. HTIER-01 is met on that live line or carried with GAP-40-01 accepted-residual, the missing host feature named and the verified workaround documented; GAP-48-01 stays accepted-residual unless the line proves otherwise.
  3. The registry row, support matrix, gap rows and host pages agree with the result; `test/integration/enforce-default.test.ts` still passes unedited.
**Plans**: TBD

### Phase 58: KIMV-02 recorder fix and rerun

**Goal:** The wire recorder logs before forwarding (fixing the indicted instrument), and the deciding live rerun closes GAP-43-03: the response the log-after-forward recorder missed is shown, or the client's close-after-response race is established as the narrowed cause.
**Depends on:** Phase 54
**Requirements**: KIMV-02
**Success Criteria** (what must be TRUE):
  1. A hermetic test shows the recorder log-before-forward change red-first (a response visible after the fix that the old code dropped) and the fixed recorder in use by every live harness that asserts the wire summary.
  2. A live rerun with the fixed recorder keeps the wire log and the full `kimi mcp test realm` output: if the response appears, the recorder was the cause; otherwise the client's close-after-response race is recorded; version and date recorded.
  3. KIMV-02 is met with the cause established and recorded in the phase and the gap rows, or carried with a stated, tested reason; GAP-43-03 is not relabelled and the recorder inference is no longer inference once the rerun runs.
**Plans**: TBD

### Phase 59: Concurrent binding implementation

**Goal:** The concurrent binding lock from the frozen `53-DESIGN.md` is implemented on its §4 surfaces only after the owner ratifies the design: one live binder per workspace, bounded FIFO wait with existing codes, stale-binder takeover, nested roots refused.
**Depends on:** Phase 54, and the owner ratification of `53-DESIGN.md` (gates all code, D-v9-6)
**Requirements**: CBIND-01, CBIND-02, CBIND-03
**Success Criteria** (what must be TRUE):
  1. CBIND-01..02 close on the recorded HITL owner ratification of `53-DESIGN.md` (§5 gate); no code lands before it, and the ratification is cited by date in the phase record.
  2. The implementation follows §4 exactly: new `src/session/workspace-binding.ts` modeled on `checkpoint-lock.ts`, `bindingsDirOf`/`bindingLockPathOf` in `src/session/paths.ts`, acquire before create and release on destroy in `src/lifecycle/controller.ts`, `src/fs/locks.ts` untouched, no new catalogue code, no contract change, no shims.
  3. Hermetic tests prove the binding semantics (alias contention, stale takeover capped at 3, live-owner refusal `LOCK_CONFLICT`, expired wait `TOOL_TIMEOUT`, nested roots `POLICY_DENIED`, grant-then-swap refused) red-first where new behaviour is added, and the single-daemon precondition (D-87) still holds.
**Plans**: TBD

### Phase 60: Containment proof or narrowed claim, with live receipts

**Goal:** The fail-closed containment guarantee is proven by a Podman-gated escape suite that enumerates every brief attempt (outside write via symlink and absolute path, inside write via every transport, outside read, spike-transport replay) in ACTIVE and INACTIVE states with honest outcome recording, or the README guarantee is narrowed to exactly what the receipts show. Threat-model transport rows (§7) name each crossing with its policy-should and guard-today evidence.
**Depends on:** Milestone v9.0 shipped
**Requirements**: none new (reuses existing policy, dispatcher, daemon-gate and guard surfaces)
**Success Criteria** (what must be TRUE):
  1. The escape suite (`test/integration/containment-escape.test.ts`) enumerates every brief attempt in both states, records each outcome as `blocked-by-policy`, `blocked-by-transport-absence` or `ALLOWED`, and asserts no file lands outside the bound root; the README guarantee paragraph matches the receipts word for word.
  2. An adversarial review refutes each coverage claim once; survivors carry file:line evidence, and genuine gaps (guard-level bash proof, Realm-wire `..` case) are closed in the same phase while live-only gaps (real exec containment) are carried with a named reason.
  3. Dated live receipts (Realm version, Podman version, image digest) back the claim; a failed live step is recorded as failed, never relabelled.
**Plans**: delivered in the v10 bootstrap + Phase 60 pull request (green CI, Greptile skipped per standing owner order)

### Phase 61: Cold-attach latency measured, with SLO and regression check

**Goal:** Omp cold-attach latency is measured on a quiet host (cold = daemon down, no sandbox; warm = active session; n>=20, median + p95, never a blended number), a budget SLO the owner accepts is encoded as an informative doctor row (warn-only), and a CI step enforces the hermetic timings while live wall-clock numbers stay as recorded evidence.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Cold and warm definitions with preconditions (zero `realm-<session>` containers for cold, `status=active` for warm) are recorded with n>=20 median/p95.
  2. The doctor SLO row warns without failing; the CI perf check fails only on hermetic-timing regression.
**Plans**: #278 (open, human review: release/**); live receipts recorded

### Phase 62: Disk and state inventory, quotas, eviction, visibility

**Goal:** What Realm retains per project (sandbox fs bytes, snapshot count/bytes, checkpoint retention, state-dir contents) is inventoried on live realms, quotas with measured defaults cap growth without evicting the only checkpoint of an active session, and per-project usage is visible in status/doctor.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. A live inventory with per-stack breakdowns is recorded; quotas refuse-plus-advise past the cap and never corrupt.
  2. Status/doctor surfaces show per-project usage against quota with projected-exhaustion visibility.
**Plans**: #274 (merged)

### Phase 63: Automated recovery drills, with sabotage detection

**Goal:** Crash recovery is drilled on a schedule (daemon kill mid-exec, host reboot simulation, clean re-up of every bound project): the process tree dies by watchdog, workspace state matches the last checkpoint, and a sabotage variant (corrupted checkpoint) is detected — refused with SCHEMA_INVALID, workspace left intact — never silently repaired. Quarantine routing is a recorded open product decision (decision B), not implemented here.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Drills run on the release line with versioned receipts per run; two consecutive scheduled runs are on record with detection proven.
**Plans**: #281 (merged)

### Phase 64: Correlation id end to end

**Goal:** Sandbox actions trace to the authorising Graph node: the MCP surface accepts a caller correlation id (validated, else minted), every dispatcher exec records it in the audit line, denial records carry it, and id-less sessions are never inventively labelled.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. One live run shows a caller id flowing host → daemon → audit with denial records joined on it.
**Plans**: #275 (merged)

### Phase 65: Verification template export, with sibling review

**Goal:** The stack's best gates (coverage floors, mutation workflow, rollback, breaking-change guard) are extracted into a documented template, reviewed against a sibling program's real adoption notes, and the template's worked failure examples (floor failure, mutation survivor, breaking change caught) are fixed in the template before merge.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The merged template is referenced from the README and at least one sibling adoption confirms the template applied to a real gate.
**Plans**: #276 (code, merged) + #279 (BLOCKED verdict, merged); sibling adoption BLOCKED, carried

### Phase 66: Multi-worktree reconciliation stress harness

**Goal:** Concurrent phase transitions across N worktrees of one fixture project in one sandbox reconcile against the FSM record: no transition runs twice, refused transitions leave a refusal record (never a silent drop), and scaling numbers (latency vs N) show where behaviour degrades.
**Depends on:** Phase 60
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The harness runs in nightly CI with seeded determinism, and its SUMMARY states the largest N verified with receipts.
**Plans**: #276 (code, merged) + #280 (live, open human review: .github/**)

### Phase 70: RDP desktop image proof

**Goal:** A reproducible Ubuntu LTS + xrdp + Xorg sandbox image builds from the digest-pinned workflow, and a headless screenshot proves pixels — no product claims beyond the proof.
**Depends on:** Milestone v10.0 shipped
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The image builds reproducibly from pinned digests (no floating tags), verified by rebuild.
  2. A headless screenshot receipt shows the desktop rendered; the receipt is dated with image digest.
  3. Persistent volume layout is declared (orphan cleanup + quota approach stated, enforced in Phase 75).
**Plans**: TBD

### Phase 71: Display transport

**Goal:** The RDP channel leaves the sandbox through the daemon/control path or a declared port, with policy, tokens and timeouts; one live attach produces a versioned receipt.
**Depends on:** Phase 70
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. One live attach from the loopback stack completes with a versioned receipt (policy decision + token + timeout recorded).
  2. Denied attach (no/invalid token) is refused with a catalogue code and audited.
**Plans**: TBD

### Phase 72: Input path

**Progress:** hermetic complete (tool wrapper + queue/apply + deterministic-clock hermetic suite green); live proof deferred to merged tree. Tracked SPE-41496.

**Goal:** Keyboard/mouse injection as capability-gated tools; injected input lands in the session, refused without token.
**Depends on:** Phase 71
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Hermetic + live tests prove input lands with a valid capability and is refused (POLICY_DENIED) without one.
  2. Every injection is audited with session id.
**Plans**: TBD

### Phase 73: Autonogrammer interface

**Progress:** hermetic complete (screenshot/input/launch writers + audit-per-call + hermetic join suite green); live proof deferred to merged tree. Tracked SPE-41497.

**Goal:** The MCP contract (screenshot, input, app launch) is agreed and documented in-repo; the consumer side stays out of scope.
**Depends on:** Phase 72
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Contract doc merged + hermetic join tests proving the tools round-trip through the dispatcher with audit lines.
  2. No Autonogrammer-side code in this repo.
**Plans**: TBD

### Phase 74: Human viewer

**Goal:** An operator opens the desktop through a browser/client with a named credential flow.
**Depends on:** Phase 71
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The viewer flow is documented and exercised once against the live stack with a named credential (no shared secrets in logs).
  2. Session lock/timeout behavior is demonstrated.
**Plans**: TBD

### Phase 75: Hardening and audit redaction

**Goal:** Threat-model desktop rows merged, screen content redacted from audit/logs, no-clipboard-exfil default enforced, persistent-volume orphan cleanup + quota proven.
**Depends on:** Phase 74
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Desktop threat-model rows merged with per-row evidence.
  2. Redaction tests prove screen pixels/content never land in audit lines or logs.
  3. Orphan cleanup + quota proof runs green; A10 verdict recorded.
**Plans**: TBD

### Phase 76: Docs and verification export

**Goal:** Runbook, receipts and a verification export merged and referenced; sibling review of the template.
**Depends on:** Phase 75
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. Runbook + dated receipts merged and linked from the README.
  2. Sibling review recorded (or BLOCKED with reason, per v10 precedent).
**Plans**: TBD

### Phase 77: The graph dialect, published

**Goal:** Realm's per-worktree GSPL dialect is legible to the fabric loop: hosts bind sessions to graphs at attach, anchor records carry the graph id, and the state-to-phase mapping is published as data.
**Depends on:** Phase 76
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. A bound session's anchor is on devnet with its graph id in the record; mapping doc merged; unbound sessions behave as today.
  2. Anchor v2 records verify through the existing verifier; v1 records still verify.
  3. Mapping table fixture covers every GraphState and RootState value — an unmapped state fails the test.
**Plans**: TBD

### Phase 78: Live proof, scheduled

**Goal:** Deferred live proofs have a register with owner-visible totals and cold-attach latency is a measured SLO.
**Depends on:** Phase 77
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The live-debt register exists with v11's real debt (Phases 71/72/73 live halves) listed with needs and age.
  2. The cold-attach SLO is a number with p50/p95 measurements (cold vs warm, with/without desktop) under it, produced by a repeatable drill.
  3. Register updates from receipt-shaped records, not manual memory.
**Plans**: TBD

### Phase 79: Tenants in the records

**Goal:** Sessions record WHO they serve and WHAT WORK: tenancy kinds with structured refusals and per-tenancy quotas.
**Depends on:** Phase 77
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. One real lane-shaped and one real GSD-shaped session have run with tenancy in their records, produced by the hosts' actual attach paths (or host fixtures, labelled).
  2. Refusals parse to a typed shape without changing refusal semantics.
  3. A runaway tenant is capped without starving the sibling tenant.
**Plans**: TBD

### Phase 80: Three FSMs, one conformance

**Goal:** Machine, session and graph FSMs conform to one versioned table; illegal combinations are refused at the mutation gate with the table cited.
**Depends on:** Phase 79
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The cross-FSM mapping table is merged; the conformance suite runs under the existing floors.
  2. Random legal/illegal walks never reach a forbidden combination; orphaned-reaped is a first-class walk.
  3. One forced illegal combination is refused at the mutation gate citing the table.
**Plans**: TBD

### Phase 81: Coordinated checkpoints

**Goal:** Substrate checkpoints and Realm snapshots are one findable lookup.
**Depends on:** Phase 77
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. One real graph-bound session has a checkpoint pair on record; the lookup prints it.
  2. Pair fixtures recorded in both orders; a gate-failed snapshot never pairs.
  3. The lookup returns the complete pair set for a graph with three checkpoints.
**Plans**: TBD

### Phase 82: Containment: proof or a narrower claim

**Goal:** The containment claim equals the evidence: an escape suite passes, or the claim narrows by name.
**Depends on:** Phase 77
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The README's containment paragraph is replaced by the suite's verdict; the suite runs from the docs alone.
  2. The suite runs in the live lane on a schedule with results checked in as receipts.
  3. Every escape that ever succeeded is a permanent regression fixture.
**Plans**: TBD

### Phase 83: Capacity economics for the desktop era

**Goal:** A planner can know whether a machine can exist before asking: measured capacity, enforced orphan reaping, honest admission refusals.
**Depends on:** Phase 79
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The capacity record exists with real numbers (binding resource named with headroom).
  2. Young orphans survive, old ones reap, audit shows both.
  3. Exhaustion refuses with the capacity payload in the structured refusal.
**Plans**: TBD

### Phase 84: The verification template, exported as a kit

**Goal:** The verification discipline is an adoptable kit with a conformance check, and this repo runs on its own kit.
**Depends on:** Phase 78
**Requirements**: none new
**Success Criteria** (what must be TRUE):
  1. The kit exists at a version (floors + mutation + drills + receipts + agent adoption guide).
  2. The conformance check passes here and fails on a fixture repo with floors present-but-unenforced.
  3. One other stack repo's adoption is at least fixture-proven.
**Plans**: TBD

### Phase 117: Omp subagents work under Realm

**Goal:** Omp subagent sessions work under Realm: they return results, run commands in the realm or natively when the sandbox is off, and reach workspace files by relative or absolute path. Complete: merged as #470 and deployed.
**Requirements**: TBD
**Plans:** 0 plans

Plans:
- [ ] TBD (run /gsd-plan-phase 117 to break down)

### Phase 118: Realm hardening pull requests to 5/5

**Goal:** Every open hardening pull request reaches main through the review gate at 5/5, or the owner records a decision for it.
**Requirements**: TBD
**Plans:** 0 plans

Plans:
- [ ] TBD (run /gsd-plan-phase 118 to break down)

### Phase 119: Isolation tiers

**Goal:** Realm policy names an isolation tier per session: `workspace` keeps today's pinned-root confinement, `standard` grants the sandbox the whole air-gapped Dedicated Server while the Substrate MCP bridge is its only network door. The tier is validated at load, printed by status and doctor, and every refusal is a catalogue code.
**Depends on:** Nothing (first phase of the fabric milestone)
**Requirements:** FAB-01, FAB-02, FAB-03
**Success Criteria** (what must be TRUE):
  1. `policy.json` accepts `isolation.tier` of `workspace` or `standard`; an unknown value fails closed with SCHEMA_INVALID and a missing key resolves to `workspace`.
  2. A `standard` session records its tier on the session record, `realm status` prints it, and `realm doctor` names the tier in effect; egress stays default-deny except the operator-configured loopback Substrate MCP bridge, so `standard` never implies public network access.
  3. A test shows `standard` admits the configured server roots and refuses a path outside them with PATH_ESCAPE, and a test shows `workspace` still refuses a root outside the pinned workspace.
**PRD:** `.planning/phases/119-isolation-tiers/119-PRD.md`
**Plans**: TBD


### Phase 120: Delta threads

**Goal:** One Realm sandbox per project folder serves several concurrent agents, each working in its own git worktree (a delta thread): a thread registry entry binds worktree to graph, session and sandbox; the one-live-sandbox-per-pinned-root refusal is lifted for threads in a shared project; each Realm file write is attributed to the thread that made it.
**Depends on:** Phase 119
**Requirements:** FAB-04, FAB-05, FAB-06
**Success Criteria** (what must be TRUE):
  1. With `threads.mode` set to `shared`, two sessions attached to two worktrees under one project open two threads against the one project Realm; with the default (`exclusive`) the existing one-live-sandbox-per-pinned-root refusal is unchanged.
  2. `realm thread list` and `realm thread status` print each thread's worktree id, graph id, session id and state from the worktree registry, and the claim lock still allows one live claimant per worktree.
  3. Every file write on a shared-project Realm is audited with the thread id that made it, and a write from a thread whose claim was taken over is refused with LOCK_CONFLICT.
**PRD:** `.planning/phases/120-delta-threads/120-PRD.md`
**Plans**: TBD


### Phase 121: Continuum reconciliation

**Goal:** When two delta threads edit the same file, Realm's Continuum reconciles the edits: disjoint edits all land, overlapping edits combine (each thread's codeblock is added to the source in arrival order), and every reconciliation emits one notice record on the ledger. A concurrent edit is never refused.
**Depends on:** Phase 120
**Requirements:** FAB-07, FAB-08, FAB-09
**Success Criteria** (what must be TRUE):
  1. A pure `reconcileDeltas(base, edits)` core returns the merged text, the applied edits and the notices for disjoint edits, overlapping edits, two inserts at one point and malformed input (SCHEMA_INVALID); it is deterministic and lossless (every edit's text is present in the result).
  2. The dispatcher's write path reconciles overlapping thread edits on a shared-project Realm instead of refusing the second writer, and appends one continuum notice for each reconciliation.
  3. A two-thread test against a real workspace writes the same file through Realm twice, sees both codeblocks in the result and one notice in the ledger; a property test over random edits holds the lossless and determinism invariants.
**PRD:** `.planning/phases/121-continuum-reconcile/121-PRD.md`
**Plans**: TBD


### Phase 122: Live steering notices

**Goal:** When a reconciliation changed a file another thread is working on, Realm sends that thread's session a live steering notice through Substrate's Live Session Steering (Anda Brain): the agent learns it will see other agents' updates, without its write being refused.
**Depends on:** Phase 121
**Requirements:** FAB-10, FAB-11
**Success Criteria** (what must be TRUE):
  1. An opt-in daemon-side Substrate steering client (loopback URL + bearer + explicit acknowledgement, the v15 knowledge-bridge configuration shape) posts a steering notice naming the file and the editing thread; failures are degraded and never fail the write.
  2. Each notice is audited (`thread.reconcile.notice`), delivered once per affected session, and a session with no steering configuration receives no network call.
  3. A two-session test against a fake Substrate endpoint shows the other thread's session receives the steering notice for the changed file.
**PRD:** `.planning/phases/122-live-steering/122-PRD.md`
**Plans**: TBD


### Phase 123: Nomad/Kata project runtime

**Goal:** Realm can run a project's sandbox as a Kata guest scheduled by the Nomad cluster instead of rootless Podman/OpenShell: `runtime.backend: nomad-kata` dispatches one job per project folder, the project folder is the guest's only workspace, and the existing controller lifecycle (create, start, stop, destroy, status) is preserved with fail-closed refusals and no silent fallback.
**Depends on:** Phase 119
**Requirements:** FAB-12, FAB-13, FAB-14
**Success Criteria** (what must be TRUE):
  1. A Nomad/Kata backend implements the controller lifecycle against the Nomad HTTP API (TLS + ACL token from the state dir), with a job spec for one Kata guest whose only mount is the project folder and no bridge networking; `runtime.backend` defaults to today's `podman`.
  2. Backend unavailable (no Nomad, no token, no Kata runtime) refuses with a catalogue code and never falls back to Podman; destroy/reap removes the guest job and its alloc.
  3. Unit tests pass against a fake Nomad HTTP server for create/start/status/stop/destroy and refusal paths; deploy assets live under `deploy/nomad/` and the live proof is Phase 125.
**PRD:** `.planning/phases/123-nomad-kata-runtime/123-PRD.md`
**Plans**: TBD


### Phase 124: Public MCP gateway

**Goal:** A public, authenticated MCP endpoint at https://realm.swcstudio.space/mcp lets bots connect from outside, lists the Realm tools for the projects they may use, and hands each bot a short-lived, workspace-scoped credential (a binding receipt) to connect to those Realms; every refusal is audited and the gateway never logs a credential.
**Depends on:** Phase 120
**Requirements:** FAB-15, FAB-16, FAB-17
**Success Criteria** (what must be TRUE):
  1. An HTTPS streamable-HTTP MCP listener serves initialize, tools/list and tools/call behind a per-bot token; a missing or unknown token is 401 with no tool detail, and a bot's token grants only the workspaces (projects) assigned to it.
  2. On connect the gateway returns the Realm tool list and issues one binding receipt scoped to the bot's workspace and session (reusing the binding-receipt contract), never a raw daemon admin token; receipt expiry and tampering are refused.
  3. Every issuance and refusal is an audit line with no token or receipt content, per-bot rate limits apply, and a test proves bot A cannot reach bot B's project (structured refusal).
**PRD:** `.planning/phases/124-public-mcp-gateway/124-PRD.md`
**Plans**: TBD


### Phase 125: HashiCorp deployment and live multi-agent proof

**Goal:** The Dedicated Server runs the supported HashiCorp set for Realm (Nomad, Consul, Vault, Terraform, Packer; Boundary and Waypoint pinned, private, never the only way in), deployed from checked-in assets, and a live proof shows two agents on the same project editing one file through Realm with both edits landing, a steering notice observed and dated receipts recorded.
**Depends on:** Phases 121, 122, 123 and 124
**Requirements:** FAB-18, FAB-19, FAB-20
**Success Criteria** (what must be TRUE):
  1. Terraform, Packer and job/policy assets under `deploy/hashicorp/` deploy the Realm pieces idempotently (Nomad jobs and namespace, Vault policies and credential paths, Consul service registration, guest image build); the installer refuses without owner approval and never exposes Nomad, Consul, Vault, Boundary or Waypoint publicly.
  2. A dated live receipt shows two agents connected to one project (one over SSH, one over the public MCP gateway) editing the same file through Realm on the Nomad/Kata backend: both codeblocks present, the steering notice observed, the continuum notice on the ledger, and the gateway receipt verified.
  3. `realm doctor` reports the suite's health (Nomad, Vault, Consul reachability and token validity) and fails closed when one is unreachable; docs and the verification record are updated with the receipts referenced outside the repository.
**PRD:** `.planning/phases/125-hashicorp-live-proof/125-PRD.md`
**Plans**: TBD
