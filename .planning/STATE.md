---
gsd_state_version: "1.0"
milestone: v18.0
milestone_name: Remote Muse connector (SSH+Tailscale, per-folder activation)
current_phase: 116
status: in_progress
milestone_status: not_completed_awaiting_owner_approval
# progress counts roadmap phases 101-111 as shipped (with accepted limitations); Phases 112-116 are not counted complete: their code is merged but reviewed partial (15 High fix-forward findings open), not deployed and not live-proven. v18.0 is not completed or archived (see milestone_status and .planning/v18.0-MILESTONE-AUDIT-DRAFT.md)
stopped_at: "Realm 20 fix-forward (Phase 116) merged on main: all 66 Deliverable B findings addressed in PRs #430-#445, nine still partial with reasons (see 116-SUMMARY.md); deploy of the resident daemon and live proofs owed; v18.0 milestone audit remains a DRAFT, milestone NOT completed or archived (completion awaits owner approval)"
last_updated: "2026-12-28T00:20:00.000Z"
last_activity: 2026-12-28
last_activity_desc: "SI Waves W4 write-back (2026-12-28): the nine Phase 116 partial findings dispositioned against current code in 116-SUMMARY.md (W4 addendum); FF-K-5 closed by PR #490 merged at genuine 5/5 (merge a593606b) and the FF-L-4 fence boundary documented by PR #489 merged at genuine 5/5; owner ruling stands: findings only, no deploy, no live proof, Realm OFF, v18.0 completion owner-held and the audit still a DRAFT"
state_head: b12b7bb8
progress:
  total_phases: 16
  completed_phases: 11
  total_plans: 0
  completed_plans: 0
  percent: 69
---

# Project State

## Project Reference

See: .planning/PROJECT.md (updated 2026-11-20)

**Core value:** Every file mutation by an agent either lands inside the realm under policy or fails closed, and the user can always see whether the realm is active or disconnected.
**Current focus:** Realm 20 fix-forward is merged: all 66 Deliverable B findings are addressed on main in fix-forward PRs #430-#445 (every PR merged on green CI; Muse Code Review waived by the owner, a waiver not recorded in this repository); nine findings stay partial with their reasons in 116-SUMMARY.md (FF-C-1, FF-C-5, FF-C-7, FF-K-5, FF-K-10, FF-L-4, FF-L-5, FF-L-10, FF-R-11 and their reasons are listed there) and remain In Progress in Linear; deploy and live proof still owed (owner operation); the v18.0 audit stays a DRAFT awaiting owner approval. Before it: Realm 20 Phases 112-116 code is merged on main (PR #425: E4, E5, E7, E10, E11, E12, E14, E18; #418: E9; #416: E17; #417: E2, E8; #419: E15, E19; #427: E16, E20; #428: E13; each reported CI-green by the merging sessions (unverified here: no check-run link is cited); no Muse Code Review 5/5 was reached, and the owner waiver the merging sessions reported is not recorded in this repository, so it is unverified here and not relied on). Nothing is deployed and no enhancement is live-proven: the resident daemon serves the new code only after the live checkout is ff'd to main, rebuilt and the daemon restarted (an owner operation). Phase 116's whole-Realm review (Deliverable B, `.planning/phases/116-realm20-review-fix-forward/116-DELIVERABLE-B.md`) accounts for the enhancements as 1 landed / 16 partial / 0 not-landed per its section 3 (E13, E16 and E20 were not on the reviewed tree; E16+E20 merged in #427 afterwards, E13 merged afterwards in #428, squash `b12b7bb8`) and proposed 66 fix-forward findings (15 High; reported filed as SPE-52462..SPE-52527, not verifiable from this repository). The v18.0 milestone audit is written (`.planning/v18.0-MILESTONE-AUDIT-DRAFT.md`); the milestone is NOT completed or archived (owner decision). Earlier focus (to 2026-12-17): Milestone v18.0 phases 101-106 shipped 2026-12-15/16; 0.18.x follow-ons landing through the review gate (latest: Phase 109 bun bake-in, #407, merged 2026-12-17). Combined deploy executed 2026-12-17: #405/#406/#407/#408 live (daemon+driver on eba62cae); status-latency fix proven live (ultrathink statusLatency slow 0, maxMs 352); reconcile event path proven live, startup-seed proof still owed (SPE-51270 In Progress). Phase 109 image deploy REVERTED: creates on the bun image fail OPENSHELL_START_FAILED in the start phase on identical code (A/B-proven); bun stays absent in-sandbox until the start-path failure is diagnosed and fixed. Next: diagnose the bun-image start failure (in-sandbox mechanism undetermined; logs die with the sandbox); demonstrate the reconcile startup seed on a controlled restart; sandbox image rebuild + live OpenShell check for the Phase 106 git credential broker; v18.0 milestone audit.

## Current Position

Plan: Phase 116 review delivered and fix-forward merged on main (PRs #430-#445); nine findings partial, deploy and live proof owed (not complete)
Plan: Phase 116 review delivered; fix-forward not started (not complete)
Status: Milestone v18.0 phases 101-111 shipped with accepted limitations; Realm 20 Phases 112-116 code merged on main (#416-#419, #425, #427, #428) and the 66 review findings addressed by fix-forward PRs #430-#445 (nine still partial, see 116-SUMMARY.md); deploy and live proofs owed; audit remains a DRAFT, completion/archival awaits owner approval
Last activity: 2026-12-19 — Realm 20 fix-forward write-back (planning records only): all 66 Deliverable B findings are addressed on main in fix-forward PRs #430-#445 (every PR merged on green CI; Muse Code Review waived by the owner, a waiver not recorded in this repository); nine findings stay partial with their reasons in 116-SUMMARY.md (FF-C-1, FF-C-5, FF-C-7, FF-K-5, FF-K-10, FF-L-4, FF-L-5, FF-L-10, FF-R-11 and their reasons are listed there) and remain In Progress in Linear; deploy and live proof still owed (owner operation); the v18.0 audit stays a DRAFT awaiting owner approval. Earlier: Realm 20 Phases 112-116 write-back: per-phase summaries (112-SUMMARY to 116-SUMMARY), ROADMAP lines and the v18.0 milestone audit recorded. Accounting per Deliverable B section 3: 1 landed (E3) / 16 partial / 0 not-landed, with E13, E16 and E20 not on the reviewed tree (E16+E20 merged in #427 afterwards, code with live proof owed; E13 merged in #428 (squash b12b7bb8), no crash-recovery journal in v1). 15 High fix-forward findings are open debt. Earlier: 2026-12-19 — Phase 111 binding receipts and pre-flight as a service (#414) merged (squash c777ced5): the binding-receipt contract (realm-binding-receipt v1.0) and the realm preflight issue/verify service, live-proven on the final head against the live daemon (issue → verify accepted; a 30-second receipt refused as expired at the seam). Merge basis as reported by the merging session: an owner ruling of 2026-12-19 (Code Review score skipped where CI is fully green), said to be recorded on the PR; no record of it is in this repository, so it is unverified here; the review hierarchy produced no score for the final head (quota), and the last computed score (4/5, its one major F-1 fixed and regression-tested) stands un-re-scored. NOT yet live: the resident daemon serves the new CLI only after the live checkout is ff'd to main, rebuilt and the daemon restarted — that deploy is a separate commission.

## Current Recovery Boundaries

The following recovery-boundary entries are historical snapshots, not current work assignments or fresh verification results.

- Parent alone verifies the joined union after all three disjoint owners settle. Specialists run no tests, builds, typecheck, lint, formatters, docs checkers, gates, smokes, commits, git mutations, services or live actions. `docs_bundle` twins and GSD checker/executor/verifier are NOT RUN here. No SUMMARY/VERIFICATION passing report, milestone transition, archival, cleanup, gate dispatch or original downstream code is authorized by this unit.
- Workflow provenance retained: the original GSD discovery reported nine phases, zero completed, five existing plans; four missing context/plan pairs were authored in the accepted records task. This unit reads the matching GSD-autonomous skill/workflow and uses the already invoked flat workflow; it does not restart discovery, mark a plan complete or claim a Skill/checker execution. All nine phases and all nine plans remain incomplete.
- Actual parent first-wave verification (`firstWaveVerification`, `artifact://8723`): typecheck/lint passed; 2380 tests, 2351 passed/0 failed/29 skipped; 282 script tests passed; gate-closure4 modules/0 violations; build/pack/MCP passed. That MCP smoke is disconnected catalogue proof, not live sandbox proof. These results precede later network changes, and no aggregate total promotes unrelated requirements. Historical coverage, deliberate canonicalizer break/restoration, one-CPU and earlier production receipts remain dated historical evidence.
- Latest parent union (`lastJoinedAttempt`, lint `artifact://8741`): typecheck PASSED, lint FAILED exactly two `no-unnecessary-condition` optional chains in `test/integration/omp-spike.test.ts` at955:43/960:55. Chained tests/scripts/docs/gates/build/pack/MCP did NOT RUN. The original HARN owner is renewed only for those two causes, without suppression; this A15 edits no harness file. A repair being authored is not a parent pass, and the previous first-wave pass does not verify current or future edits.
- Current supplied C1–C3 pass remains scoped to registered read/write shadowing. Parent then actually passed native patch-mode C4 CREATE1/1,0skips on Omp18.12.6 (`firstWaveVerification.realC4`); the unissued-tag failure is superseded for C4, not erased historically. Realm read never issues an Omp native edit snapshot. HARN-02/HARN-04 and OMP-05 original native-write receipts remain historical; fake-backed guard/control proof is not production OMPX-05.
- HARN-03 chronology: original warm38external+6DNS=44offenders; coldskip49 separate; refusing LOOPBACK PROXY LEVER0external/0DNS/7CONNECTrefusals narrower than the requirement. The original spike repair is now implemented-unverified, not NOT QUEUED. A separate signed built-Realm prerequisite authors the measured warm registered-write case against `dist/src/omp/extension.js`, with unchanged stub+three-discovery allowlist, no extra proxy port, zero external/DNS/offenders, same-profile coldskip separation and retained raw trace/version/tool-result/bytes/continuation. Its actual parent execution remains pending; a spike/text-only pass cannot substitute.
- Fresh actual parent lifecycle (`freshLiveVerification`, separate private capture read in full): compiled Realm0.3.26, Linux uid5002, Podman5.7.1, public local image pin `localhost/realm-agentos@sha256:9511929b0b1a23120c30c04d2383317c7b8108ec8ee915e9a1538920e1c9596b`. Fresh generated config, no legacy root environment and no manual JSON edits: init fail-closed → up/status active, exactly1actualrootlesscontainer → down unbound. Driver/daemon selected the same physical generated config. Existing production live5 crash/reap/reattach and live6 actual MCP exec/write/read both passed (2 passed,0failed,0skipped). Original service restored active,0containers,owned temporary config removed; no permanent unit/package changes. The stale6632image failure is historical, not a current live blocker. This was a temporary matching rebuilt driver deployment, not released-installer provisioning proof.
- Individual requirement reconciliation only: ONB-01/03 now checked on first-wave safety and actual generated-config driver/daemon proof; ONB-02 checked on31nonrootpasses/0skips and actual CLI dry-run/apply/idempotence (`firstWaveVerification.unprivilegedDoctor`). ONB-05/06 docs are authored with a historical local-link Omp18.12.6/package0.3.24 receipt and normalized actual lifecycle stdout; they stay unchecked pending parent docs checks. CRASH-04 stays unchecked: live5 asserts crash/status notice/counts and logged container id, but `startupReapLineFor` does not assert the logged `recordsDeleted` field. Emission in daemon source is not that missing runtime assertion.
- README/snippet normalize actual private paths to explicit `WORKSPACE`, `STATE_DIR`, `CONFIG_HOME` and explain rootless Podman/OpenShell gateway/supervisor/matching-driver prerequisites, current safe `doctor --fix --dry-run`, no global CLI assumption and local-link install limits. No private transcript path, credential or registry-publication claim is published. The raw parent evidence stays private and unchanged. Current docs still need parent link/path/AGENTS-sync/default-mode checks; no self-gate pass is invented.
- Control-plane limitation retained: `swarm_tool_call.input` exposes only an empty object here; two `shared_handover_verify` attempts returned `INVALID_INPUT`, missing `task_id`. No receipt or stored handover is claimed. This is a fresh root task with no upstream tasks, so missing own handover is expected; the supplied canonical signed assignment and parent continuation authorize the bounded edits. A01 retains responsibility for genuine result/handover preservation and canonical file ingestion; no raw task-store writes, synthetic results/gates or signing bypass.
- The independent approved AgentSwarm npm/node:test QA prerequisite belongs to its correctly rooted controller, not this unit. Realm's `npm test` is compiler plus `node --test "dist/test/**/*.test.js"`; no direct-node shortcut, duplicate adapter work or sibling runtime/worktree edits here.
- PR36 decisions and PR40 chronology remain unchanged. A15 never merges, deploys or releases. Main user edits in audit/log and runtime/config are untouched. Only the five signed docs/state paths are writable; absolute realpath containment is rechecked before writes. Spec/LICENSE/NOTICE/CHANGELOG/version, all other planning records and original accepted snapshots remain unchanged. FS-02, ANDA-01..04, UI-01, TD-06 and TD-10 settings retain their exclusions/owner statuses; PRD-DRV-01 remains only as MULTI-04 needs.

The accumulated context and older run sections below are historical records,
not a fresh instruction to restart discovery, install a runtime or close a phase.

## Performance Metrics

**Velocity:**

- Total plans completed: 129
- Average duration: N/A
- Total execution time: 0 hours

**By Phase:**

| Phase | Plans | Total | Avg/Plan |
|-------|-------|-------|----------|
| 15 | 17 | - | - |
| 14 | 2 | - | - |
| 12 | 3 | - | - |
| 16 | 5 | - | - |
| 13 | 2 | - | - |
| 17 | 6 | - | - |
| 18 | 16 | - | - |
| 19 | 1 | - | - |
| 20 | 4 | - | - |
| 21 | 4 | - | - |
| 22 | 3 | - | - |
| 23 | 3 | - | - |
| 24 | 4 | - | - |
| 25 | 4 | - | - |
| 26 | 3 | - | - |
| 27 | 2 | - | - |
| 29 | 2 | - | - |
| 28 | 3 | - | - |
| 30 | 2 | - | - |
| 31 | 2 | - | - |
| 32 | 3 | - | - |
| 33 | 3 | - | - |
| 36 | 3 | - | - |
| 37 | 1 | - | - |
| 34 | 3 | - | - |
| 35 | 3 | - | - |
| 39 | 3 | - | - |
| 40 | 3 | - | - |
| 41 | 2 | - | - |
| 43 | 2 | - | - |
| 42 | 3 | - | - |
| 38 | 1 | - | - |
| 44 | 3 | - | - |
| 77 | 1 | - | - |
| 78 | 1 | - | - |
| 79 | 1 | - | - |
| 80 | 1 | - | - |
| 81 | 1 | - | - |
| 82 | 1 | - | - |
| 83 | 1 | - | - |
| 84 | 1 | - | - |

**Recent Trend:**

- Last 5 plans: none yet
- Trend: N/A

*Updated after each plan completion*
**Per-Plan Metrics:**

| Plan | Duration | Tasks | Files |
|------|----------|-------|-------|
| Phase 15 P01 | 15min | 4 tasks | 3 files |
| Phase 15 P02 | 5min | 2 tasks | 1 files |
| Phase 15 P03 | 10min | 3 tasks | 2 files |
| Phase 15 P04 | 20min | 3 tasks | 4 files |
| Phase 15 P05 | 20min | 2 tasks | 1 files |
| Phase 15 P06 | 75min | 4 tasks | 7 files |
| Phase 15 P08 | 15min | 2 tasks | 2 files |
| Phase 15 P07 | 25min | 3 tasks | 4 files |
| Phase 15 P09 | 15min | 4 tasks | 5 files |

## Accumulated Context

### Decisions

Full log lives in PROJECT.md Key Decisions table. Recent decisions affecting current work:

- [Roadmap]: Fixed 7-phase order; vertical slice (up, down, status, doctor on core and runtime) before plugin, MCP, and ACP
- [Roadmap]: Podman-gated integration tests skip with a stated reason while Podman is below 5.x; no packages installed or upgraded
- [Historical Roadmap; superseded by D4, 2026-10-29]: Policy defaults to advisory mode; fail-closed is opt-in per project. Current v3.0 default is fail-closed, advisory explicit opt-in.
- [2026-10-22 user decision]: Continue without live validation; resume deferred live checks with /gsd:verify-work on a Podman 5.x host
- [2026-10-22 user decision]: Anda consumes Realm over MCP (Anda boundary resolved as MCP consumer)
- [2026-10-22 user decision]: S-08 launch layering confirmed
- [2026-10-22 user decision]: Enterprise-Ready means repo conventions only, with no named external regime
- [2026-10-22 user decision]: AgentOS: spike an in-sandbox runner first. Result: no-go as designed (docs/integration/agentos.md, "Spike result")
- [2026-10-22 user decision]: AgentOS path: defer to a follow-up milestone. v1.0 ships fail-closed; RT-04 and CLI-01 are deferred
- [2026-10-22 user decision]: The daemon owns sessions. Surfaces attach by connecting and calling the idempotent up. There is no attach or detach protocol; the sandbox persists until realm down (docs/integration/runtime-decision.md, "Closure decisions")
- [2026-10-22 user decision]: Phase 3 live items are deferred as human verification, as Phases 4 to 7 are. The milestone name v1.0 is provisional; archive still needs approval
- [2026-10-22 user decision]: QUAL-01 amended with a named exception list (nine sites in eight exceptions; the rule is no silent catch blocks, except those exceptions)
- [Historical 2026-10-22 user decision; superseded by D4, 2026-10-29]: Containment default stays advisory; fail-closed is the documented opt-in for containment deployments. This is retained history, not the current default.
- [2026-10-22 user decision]: OMP-03 accepted as an approximation: one status item, detail in its text, no tooltip API on this host
- [2026-10-22 default, not answered]: Scope is roadmap phases only; a codebase-wide typed-lint pass is a follow-up
- [2026-10-22 default, not answered]: No new test framework; a blocked item pauses the run
- [2026-10-22 gap closure]: MCP and ACP keep the RealmError code and message; `realm acp` is the production ACP entry (TOOL-05)
- [2026-10-22 gap closure]: One state-directory resolver, readHostRuntime, serves the CLI, the daemon, and the Omp entry (CLI-01, RT-06, OMP-01)
- [2026-10-22 gap closure]: The Omp status is one item, refreshed on a 2 s bounded interval, and every timer clears on shutdown (OMP-02, OMP-03)
- [2026-10-22 gap closure]: The controller rebinds through verifyPinnedAt, which checks dev and ino and the /proc/self/fd real path, not a string path (FS-02, partial)
- [2026-10-22 gap closure]: Catalogue has 27 codes; new are MCP_INPUT_FAILED and CLEANUP_FAILED
- [Phase Pre-edit pause]: Pre-edit pause resolved by owner. (1) ROADMAP text rule amended for this run: phase 8-11 detail blocks derived from REQUIREMENTS, and the v1 reorganise through the sanctioned step; the audit allows those two changes plus status and progress fields. (2) Kickoff runs with tracker writes: Linear and Notion rows created or finished, Task status set to Implementing; duplicate risk with SPE-18512 to SPE-18519 accepted by owner. (3) Quality-bar scope: touched code, plus deletion of the wording-pin tests that AGENTS.md forbids in four files. — Owner answers at the pre-edit pause. Conflicts recorded: (a) spec serial phases versus kickoff parallel wave dispatch: writes stay serial and only read-only work runs in parallel; (b) ROADMAP text rule versus owner decisions: amended by decision (1); (c) kickoff Task status change versus the earlier Backlog decision: accepted by decision (2).
- [Phase Discovery]: Discovery (wave 2). Active milestone: v2.0. Remaining phases in ROADMAP order: 8, 9, 10, 11. Declared dependencies: none in ROADMAP (phases 8-11 have no detail blocks yet); default is ROADMAP order. Start HEAD: dcb11dc67e20da99d4c7901133a63af12820cfe4. Tree before this record:  M .planning/STATE.md  (only run-recorded STATE changes). Start copy: gsd-start-roadmap-2026-10-24.md, SHA-256 4785d11f1b1325c98a21357ffc89279adee60750067c5c159dfac7f32965d6b9 (kept outside the repo; recorded by name and hash only). Gate commands from package.json: typecheck, lint, build, test, test:integration, test:scripts, check:docs, check:gates, check:pack, check:mcp, and the site build. TODO sources: none in src, test, scripts, docs, or adapters, and no referenced TODO document. Status convention: checkbox lines and the ROADMAP progress rows. — Start record for the ultrathink run; resumes must verify this hash rather than rewrite it. Conflicts pre-recorded: serial phases versus parallel wave dispatch (writes serial); ROADMAP text rule amended by owner decision; kickoff tracker writes accepted by owner decision.
- [Phase Baseline]: Baseline (wave 3) at dcb11dc with Podman 4.9.3 on the default path: typecheck 0, lint 0, build 0, test 0 (1129 total, 1120 pass, 0 fail, 9 skipped), integration 0 (9 skipped), scripts 0 (80 pass), docs 0, gates 0, pack 0, mcp 0, site 0. The gate runs left the working tree unchanged. Raw logs are outside the repo. — Baseline captured before any edit, after the owner pre-edit answers. Integration is 9 skipped on Podman 4.9.3, matching the original baseline; the live 5.x gate needs the isolated runtime.
- [Phase Phase 8]: Phase 8 complete on evidence: HOST-01 and HOST-02 passed in the isolated validator logs (Claude Code with warnings, Grok valid, Muse valid, Hermes passed, Prime install and list exit 0). Phase artifacts CONTEXT, PLAN, SUMMARY, and VERIFICATION were written by hand for this run; VERIFICATION is an orchestrator evidence check, not a gsd-verifier run. Flagged for owner ratification. — Phase 8 records validated by evidence, not a discuss, plan, and execute cycle, per the owner closure decision.
- [Phase Phase 9]: Owner decision (phase 9 pause): fix the libpod route defect now as an accepted expansion of the active milestone. Scope: versioned libpod routes derived from the server's reported API version; a 404 counts as absence or success only when the body is Podman's no-such-container error; unit tests with a fake socket; a live check as the dedicated live user. — Accepted expansion into v1 runtime code, because the defect makes every libpod call fail on Podman 5.x. Recorded per the spec's pause rules.
- [Phase Phase 9 checkpoint]: Phase 9 libpod fix, in progress under the owner's accepted expansion. Verified on Podman 5.7.1: GET /_ping returns 200 with a Libpod-Api-Version header; a missing container returns 404 with a JSON body whose cause is 'no such container' (inspect and remove); an unknown route returns 404 with plain text 'Not Found'; the versioned paths return 200. Remaining steps, in order: (1) libpod-routes: matchLibpodRoute accepts only a /v<semver> prefix, and routeTarget takes the API version; (2) libpod-client: discover the version from /_ping and validate it, otherwise fail with SCHEMA_INVALID; cache it per client and prefix every route; exchange returns headers; inspect and remove accept a 404 only when the JSON cause is 'no such container'; (3) test/support/fake-libpod: answer /_ping with the version header, and give the 404 body its cause and response fields; (4) new unit tests for versioning, the plain 404 failing closed, and the cause 404 accepted; (5) typecheck, lint, unit tests, and build, all green before any further step; (6) rebuild the dedicated user's copy and rerun the daemon, expecting the reaper to pass; (7) record phase 9 evidence, then start phase 10. No source edits were made in this checkpoint. — Resume plan for the libpod fix (see the phase 9 decision in STATE for the verified facts and the ordered steps).
- [Phase Run start]: Ultrathink run for graph ut-mvlt86oy-3817dec5 on the v2.0 milestone: phases 9 to 11 outstanding; phase 8 complete on evidence. Defaults applied: unclear TODOs stay UNSCHEDULED; an AWAITING_USER phase holds later phases in its milestone unless ROADMAP documents independence; per-phase local commits, nothing pushed; accepted decisions recorded in STATE carry forward; the quality bar applies to produced code only; the full verification set runs at each phase exit and is diffed against the recorded baseline. Clarifications q1 to q4 are non-blocking and take their recommended defaults: bar for produced code, large TODOs left open, repository sources only, ask before upgrading. The planning pass's n7 wave plan is fallback content and unverified, so the wave plan is written from n1 to n6. Ship is not invoked: the owner's hold of 2026-10-24 stands, and the spec's own OUT_OF_SCOPE list excludes pull requests. — Start-of-run assumptions from the planning spec, recorded so later steps cite them rather than re-decide them.
- [Phase 7]: Phase 9 closed on evidence: libpod routes versioned from /_ping Libpod-Api-Version; live daemon on Podman 5.7.1 passes startup reaping; realm status disconnected with reason no workspace; OMP-LIVE-02 refreshed; OMP-LIVE-01/03/04 remain descoped; UI-01 accepted limitation
- [Phase 15]: D-1503: default-mode guard scan lists verified; wiring and repo-tree tests added (15-02)
- [Phase ?]: 15-04 D-1504: explicit secretRoot/sandboxStateRoot/workspaceRoot overlap refused lexically at load; describeRuntimeConfigProblems names keys without values
- [Phase 15]: 15-05 D-1505: allowlist names held in one constant at the top of test/daemon/spawn-env.test.ts; plan 15-06 edits that constant when it removes the gateway names
- [Phase ?]: 15-06: driverSocketPath wins over REALM_DRIVER_SOCKET with no stateDir fallback; the gateway item parses only the string status of openshell status -o json and never echoes command output
- [Phase ?]: 15-06: REALM_DRIVER_GATEWAY_ENDPOINT and REALM_DRIVER_GATEWAY_CA removed from the daemon allowlist together with the TLS dial
- [Phase ?]: 15-07: plain doctor reports an absent or invalid config.json as one runtime-roots item naming keys only; ENOENT/ENOTDIR is absent

### Parked

- SWARM PARKED (2026-10-22): the AgentSwarm control plane (sibling checkout agent-swarm) is parked as a known issue, not fixed here. Its checkout reports one modified file (Cargo.lock) at HEAD d87bb8f. Swarm paths are not modified by this milestone. Realm wave 1 used the swarm task store only for leasing and signed assignments.

### Pending Todos

Open follow-ups: the AgentOS sandbox runner in the follow-up milestone (RT-04, CLI-01); deterministic ordering seams for the lifecycle timing tests (widened to 1 to 4 s windows on this loaded host); a containment-default migration note if the default ever changes; an Omp status-refresh cost check on a real host; the FS-02 confirmation. Fixed in the four-defect wave (2026-10-22): the ensure expiry code is DAEMON_START_TIMEOUT; the detached daemon's output goes to <stateDir>/daemon.log; client replies are capped at 1 MiB; missing ancestors of the state directory take the default mode. Known inconsistency, documented: up does not print the daemon log hint on a daemon refusal, while mcp and acp do.

### Blockers/Concerns

- Approvals: ship done (PRs #1 to #3 merged through ultrathink-ship, PR #4 archives v1.0; the ship CLI ran with --ignore-gsd while the GSD roadmap was incomplete); licence done (AGPL-3.0-only); CI done (verify and release on main, and the docs site built on pull requests); README done. FS-02 accepted approximation: confirmed by the owner on 2026-10-23 (refusal tests kept; the read and write check-to-use windows recorded in REQUIREMENTS).
- Host Podman is 4.9.3, below OpenShell's 5.x requirement. Podman-gated checks are deferred to a Podman 5.x host.
- v2.0 live Omp (OMP-LIVE-01 to 04, UI-01): OMP-LIVE-02 met on this host with the daemon's own reason. OMP-LIVE-01 and -04 are descoped to the follow-up milestone by the owner (2026-10-23): an active daemon needs Podman 5.x and an AgentOS driver. OMP-LIVE-03 is partial. UI-01 non-blocking is a stated limitation: get_state was delayed about 6 s during the attach, and the cause is not isolated.
- v2.0 host validators (HOST-01, HOST-02): Claude Code, Grok Build, Muse Code, and Hermes Agent pass their validators in isolated directories. Prime Agent has no validator; its isolated install and list pass. Hermes uses a portable package, so no Python shim is needed.
- v2.0 ship (HOST-03, release 0.2.0): held by the owner (2026-10-23) until the archived v1.0 gaps are verified on a Podman 5.x host. The last assess reported not done: the GSD roadmap counts 0 of 7, and archived v1.0 verifications are 03 and 06 gaps_found, 04, 05, and 07 human_needed. assess was not re-run in the 2026-10-23 pass: the ship CLI path was not located.
- Omp host write and edit interception is not documented (OQ-P5-02). The guard blocks writes while the policy mode is unknown. Audit G-09 part 5.4 stays open for this reason.
- The Anda licence conflict still blocks vendoring Anda code.
- Test timing: the lifecycle tests use wall-clock windows, widened to 1 to 4 s on this loaded host. Deterministic seams are a follow-up.
- Run ut-mvlvx860 paused at phase 9: open blockers B-001 to B-005 (AgentOS unbound, live image and workload, Anda Engine, Podman 5.x on PATH, Linear free-issue limit). Detail in the Run ut-mvlvx860 section of STATE.

### Roadmap Evolution

- Phase 117 added: Omp subagents work under Realm (complete, #470)
- Phase 118 added: Realm hardening pull requests to 5/5
- Phase 9.7 inserted after Phase 9.6: Review-finding remediation: A10 boundary findings, A18 supply chain, truthful runner status, live-gated requirement evidence (URGENT)

### Quick Tasks Completed

| # | Description | Date | Commit | Directory |
|---|-------------|------|--------|-----------|
| 261029-g7m | Lifecycle and persistence findings: Omp sandbox attach, abrupt-end persistence, live verification and eight proposals | 2026-10-29 | 85cb740 | [261029-g7m-lifecycle-and-persistence-findings](./quick/261029-g7m-lifecycle-and-persistence-findings/) |
| 261108-nc7 | Cap policy startupBudgetMs at the client up bound in the schema (Phase 18 owner item b) | 2026-11-08 | a7b765c | [261108-nc7-cap-policy-startupbudgetms-at-the-client](./quick/261108-nc7-cap-policy-startupbudgetms-at-the-client/) |
| 261108-nc8 | realm checkpoint pins the workspace itself for a stopped project (RES-04 owner decision) | 2026-11-08 | 455671a | [261108-nc8-realm-checkpoint-pins-the-workspace-itse](./quick/261108-nc8-realm-checkpoint-pins-the-workspace-itse/) |
| 261108-ncg | Finish the QR-05 timing migration: caps and the two blind sleeps (Phase 13) | 2026-11-08 | 26e9470 | [261108-ncg-finish-the-qr-05-timing-migration-caps-a](./quick/261108-ncg-finish-the-qr-05-timing-migration-caps-a/) |
| 261108-nca | Commands that cannot load the config name the failing key and point at realm doctor | 2026-11-08 | eb056f1 | [261108-nca-commands-that-cannot-load-the-config-nam](./quick/261108-nca-commands-that-cannot-load-the-config-nam/) |
| 261108-ncf | Pin the daemon invalid log level warning in test/daemon/main.test.ts (Phase 17 gap 2) | 2026-11-08 | 94590fd | [261108-ncf-pin-the-daemon-invalid-log-level-warning](./quick/261108-ncf-pin-the-daemon-invalid-log-level-warning/) |
| 261108-ncd | Close the offline Phase 17 gaps: rotation-aware startup reader, anchor export, audit tests | 2026-11-08 | 6735d4b | [261108-ncd-close-the-offline-phase-17-gaps-rotation](./quick/261108-ncd-close-the-offline-phase-17-gaps-rotation/) |
| 261108-nch | Phase 20 offline release-script coverage: rollback script and changelog fixtures (REL-03, REL-04) | 2026-11-08 | 27c9782 | [261108-nch-phase-20-offline-release-script-coverage](./quick/261108-nch-phase-20-offline-release-script-coverage/) |
| 261108-ovn | Pin the in-place truncation branch of the start-failure reader (Phase 17, OBS-02): a test-only change | 2026-11-08 | b9cd28c | [261108-ovn-pin-the-in-place-truncation-branch-of-th](./quick/261108-ovn-pin-the-in-place-truncation-branch-of-th/) |
| 261108-nci | Drop actions write from the mutation workflow by cherry-picking 33dd980 (QR-08, D-1308) | 2026-11-08 | 9e2142f | [261108-nci-drop-actions-write-from-the-mutation-wor](./quick/261108-nci-drop-actions-write-from-the-mutation-wor/) |
| 261108-ncb | Rewrite live scenario 5 to the startup re-adoption behaviour (Phase 14 and 17 live suite) | 2026-11-08 | a833ece | [261108-ncb-rewrite-live-scenario-5-to-the-startup-r](./quick/261108-ncb-rewrite-live-scenario-5-to-the-startup-r/) |
| 261108-ncc | Live scenarios 5b and 5c and the audit-pair validator (Phase 14 and 17 live suite) | 2026-11-08 | 9cdbe8e | [261108-ncc-live-scenarios-5b-and-5c-and-the-audit-p](./quick/261108-ncc-live-scenarios-5b-and-5c-and-the-audit-p/) |
| 261108-qkn | Fix gateway live scenario metrics workspace selection and stale log rotation comment | 2026-11-08 | e9e0c39 | [261108-qkn-fix-gateway-live-scenario-metrics-worksp](./quick/261108-qkn-fix-gateway-live-scenario-metrics-worksp/) |
| 261108-q1v | Fix three live-suite test defects found by the first non-gateway window: scenario 5 marker cleanup, scenario 5b audited write before the stop, scenario 6 metrics with the workspace argument | 2026-11-08 | a8cee97 | [261108-q1v-fix-three-live-suite-test-defects-found-](./quick/261108-q1v-fix-three-live-suite-test-defects-found-/) |
| 261108-puz | Reconcile the v3.0 planning records with the integration line: stale STATE progress, REQUIREMENTS checkboxes, phase 13, 14, 17, 18, 19 and 20 verification and held-owner notes, scenario counts in AGENTS.md, README.md and openshell.md, and the live window results | 2026-11-08 | 09ec888 | [261108-puz-reconcile-the-v3-0-planning-records-with](./quick/261108-puz-reconcile-the-v3-0-planning-records-with/) |
| 261109-6t9 | Disclose Omp fail-closed guard limitations in session status | 2026-11-09 | 63f4262 | [261109-6t9-disclose-omp-fail-closed-guard-limitatio](./quick/261109-6t9-disclose-omp-fail-closed-guard-limitatio/) |
| 261109-6ta | Verify exact release repair tarball before artifact publication | 2026-11-09 | 75631f4 | [261109-6ta-verify-exact-release-repair-tarball-befo](./quick/261109-6ta-verify-exact-release-repair-tarball-befo/) |
| 261109-7lk | Fail closed on name or label match in daemonless checkpoint proof | 2026-11-09 | dd568c6 | [261109-7lk-fail-closed-on-name-or-label-match-in-da](./quick/261109-7lk-fail-closed-on-name-or-label-match-in-da/) |
| 261109-7ll | Diagnose two-project startup refusal with offline evidence | 2026-11-09 | 315b4fd | [261109-7ll-diagnose-two-project-startup-refusal-wit](./quick/261109-7ll-diagnose-two-project-startup-refusal-wit/) |
| 261210-lpz | Fail-closed seccomp confinement refusal (DAEMON_CONFINED) at daemon launch and entry: 2026-12-10 live incident, inherited USER_NOTIF filter orphaned by its supervisor's death | 2026-12-10 | 1a5b2289 | [261210-lpz-fail-closed-seccomp-confinement-detectio](./quick/261210-lpz-fail-closed-seccomp-confinement-detectio/) |

## Deferred Items

Items acknowledged and deferred at milestone close, most recent first:

| Category | Item | Status | Deferred At | Milestone |
|----------|------|--------|-------------|-----------|
| Verification gap | Phase 57: 57-VERIFICATION.md [gaps_found] | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 58: 58-VERIFICATION.md [gaps_found] | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 03: 03-VERIFICATION.md [gaps_found] (archived v1.0) | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 04: 04-VERIFICATION.md [human_needed] (archived v1.0) | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 05: 05-VERIFICATION.md [human_needed] (archived v1.0) | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 06: 06-VERIFICATION.md [gaps_found] (archived v1.0) | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Verification gap | Phase 07: 07-VERIFICATION.md [human_needed] (archived v1.0) | Acknowledged at v12.0 closeout; carried, not fixed | 2026-12-10 | v12.0 |
| Context question | Phase 25: 25-CONTEXT.md | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 45: 45-CONTEXT.md | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 46: 46-CONTEXT.md | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 47: 47-CONTEXT.md | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 48: 48-CONTEXT.md | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 38: 38-CONTEXT.md (archived v6.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 39: 39-CONTEXT.md (archived v6.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 41: 41-CONTEXT.md (archived v6.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 43: 43-CONTEXT.md (archived v6.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 44: 44-CONTEXT.md (archived v6.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 33: 33-CONTEXT.md (archived v5.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 36: 36-CONTEXT.md (archived v5.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 37: 37-CONTEXT.md (archived v5.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 27: 27-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 28: 28-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 29: 29-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 30: 30-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 31: 31-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 32: 32-CONTEXT.md (archived v4.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 24: 24-CONTEXT.md (archived v3.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 25: 25-CONTEXT.md (archived v3.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Context question | Phase 26: 26-CONTEXT.md (archived v3.0) | Acknowledged at v12.0 closeout; open questions remain in artifact | 2026-12-10 | v12.0 |
| Requirement | RT-04: in-sandbox AgentOS runner | Deferred by user decision; spike says no-go as designed | 2026-10-22 | follow-up milestone |
| Requirement | CLI-01: realm up reaches active | Deferred by user decision; fails closed with AGENTOS_NOT_CONFIGURED | 2026-10-22 | follow-up milestone |

## Deferred Verification

Live or pending verifications deferred by evidence, most recent first:

| Phase | State | Resume |
|-------|-------|--------|
| 12 | verification_deferred_gaps | /gsd:plan-phase 12 --gaps |
| 3 | verification_deferred_human | /gsd:verify-work 3 |
| 4 | verification_deferred_human | /gsd:verify-work 4 |
| 5 | verification_deferred_human | /gsd:verify-work 5 |
| 6 | verification_deferred_human | /gsd:verify-work 6 |
| 7 | verification_deferred_human | /gsd:verify-work 7 |

Phase 12, owner decision 2026-11-01: HARN-03 fails on Omp 18.14.2 (warm: 44 offenders, 38 external and 6 DNS). The run starts at Phase 13. Phase 16 depends on Phase 12, so it stays open until 12 closes or the owner waives that dependency.

Detail, by phase: Phase 3 covers RT-01, RT-02, RT-03, RT-09, and the live parts of ANDA-02 and ANDA-03 (host Podman 4.9.3 is below 5.x). RT-04 is deferred, as recorded above. Phase 4 has 5 live items. Phase 5 has 7 live items and limitations a to f. Phase 6 has 6 live items. Phase 7 has 5 human items.

## Pre-run snapshot and baseline (closure run)

- Snapshot (retroactive): HEAD a79e129, git status --porcelain with 0 entries. The first closure change is 72817e9, so the snapshot predates every change this run made.
- Baseline gates at a79e129, run before the first closure change: typecheck 0; lint 0; npm test 988 tests, 979 pass, 0 fail, 9 skipped (live-gated); build 0; test:integration 9 tests, all skipped (live-gated).
- Pre-existing changed files: none. The tree was clean.

## Session Continuity

Last session: 2026-11-08T16:41:15.821Z
Stopped at: Phase 84 complete — all phases complete
Resume file: None
Branch note (2026-11-20, gsd/phase-15-complete merged with origin/main v0.9.0): this branch ran a swarm pass recorded here for continuity — A01 DONE 8, A10 remediated, Linear SPE-35321..35355, PR #249. The merge keeps main's current milestone/phase position as truth. v3.0 phases are NOT marked complete by this note: HARN-03 remains owner-blocked and the CRASH-04 live gap remains open.

Recorded commits (closure run): 72817e9 (private flag restored, engines >=22.13.0); 390f511 (causeCode and catalogue codes, host paths, lifecycle bound, root identity, exec margin); b6bc892 (daemon entry, AgentOS fail-closed, catalogue refusals, per-method control bounds); 8088159 (daemon owns sessions; tool method; daemon client; Omp and MCP attach); 4b1d4ab (smoke fixes: CLI probe, up and down exits, state-dir 0700); c55056a (traceability: requirements by evidence, spike facts, runtime config, Omp attach contract); a999c17 (audit gap closure: realm acp, refusal code mapping, one state-dir resolver, Omp status, pinned-root rebind, catch-site fixes, daemon server-failure stop); dd02034 (re-audit, planning, and docs); 54bc236 (MCP tool-call diagnostic); plus the decisions commit (see git log).

Recorded commits (earlier): e949ad3, 53fc919, 26ab145 (phases 1 to 3); 6b28fa4 and 57d176c (phase 4); acc4ee1 and 4b757b3 (phase 5); 5f1384d, a0335c7, and a17db34 (phase 6); b7fad06 (phase 7); 464f0f2 and a79e129 (reconciliation).

## Reconciliation log

- 2026-10-22: STATE and ROADMAP reconciled to evidence for phases 1 to 7.
- 2026-10-22 closure: ROADMAP goals, scope, and acceptance criteria are unchanged. STATE is rewritten whole. The deferred table uses the GSD state names.
- 2026-10-22 closure: the ultrathink planning graph for this run had no repository facts (its wave plan was fallback text), so repository evidence was used instead.
- 2026-10-22 audit v1.0 (first pass): gaps_found; 23 satisfied, 21 partial, 2 open; gaps G-01 to G-10 recorded in .planning/v1.0-MILESTONE-AUDIT.md.
- 2026-10-22 gap closure: fixes for G-03, G-05 to G-08, and G-10; G-04 reduced to nine sites in the named exceptions. Fixed in the run: a typecheck error in the daemon e2e test; a hang in the daemon test (scratch-dir cleanup order); three lifecycle timing windows widened on the loaded host; one CLI usage assertion changed from wording to behaviour; an unused parameter removed in the daemon test; an MCP tool-call defect now leaves a diagnostic.
- 2026-10-22 re-audit: overall gaps_found before decisions. QUAL-01 open; FS-02 and OMP-03 accepted approximations pending decisions.
- 2026-10-22 decisions: AgentOS deferred; QUAL-01 amended with the named exceptions; containment default kept advisory; OMP-03 accepted. A count correction: the first summary said 7 deliberate and 3 undocumented sites; the re-audit actually has 8 deliberate, 1 documented, and 1 undocumented (fixed). Gates at 54bc236: typecheck 0, lint 0, test 0 (1114 total, 1105 pass, 0 fail, 9 skipped), integration 0, build 0.
- 2026-10-23 v2.0 orchestration pass: phases 8 to 10 marked in progress with evidence; the live procedure in docs/integration/omp.md checked against omp --help; check:mcp exits 0 (fail-closed); blockers recorded here.

## Operator Next Steps

- Start the next milestone with /gsd-new-milestone

## Run ut-mvlvx860-9e2d5e0a (gsd-autonomous, 2026-10-24)

Status: PAUSED at GREY_AREA_ACCEPTANCE, phase 9, before PLAN. Resume instruction at the end of this section.

### Graph and tracking

- Graph ut-mvlvx860-9e2d5e0a. Spec: the session spec file, kept outside the repository. Notion Task https://app.notion.com/p/403bc1a0c7ae816bb29ac8d3ab9f8307?pvs=204 is set to Implementing. Session marked kicked off.
- Linear: tracking partial. The workspace free-issue limit refused every issue, so 0 Linear issues and 0 sub-issues exist. Notion rows were reused from the planner. Fail-open per kickoff; see B-005.

### Non-blocking defaults applied (not asked as blockers)

- q1 install gate: pause per host install (recommended).
- q2 codebases: this repository only.
- q3 quality bar: touched code only.
- q4 suspect decisions: raised at each phase's DISCUSS pause.
- k1 realm: this repository's product (package.json bin `realm`; AGENTS.md).
- k2 sessions: rootless Podman and the OpenShell gateway are required; no fallback engine (AGENTS.md; docs/integration/runtime-decision.md).

### Realm target and run path (repository evidence)

- Build and install: `npm ci`, `npm run build` (AGENTS.md Commands). CLI entry: dist/src/cli/main.js. Daemon entry: dist/src/daemon/main.js.
- Working definition (dev environment starts and the smoke check passes): met at baseline by `npm run check:mcp`, exit 0.
- User goal "realm up and running": not met. `realm up` fails closed with AGENTOS_NOT_CONFIGURED until an AgentOS driver is bound (AGENTS.md, Project). No live run was attempted in this pass. See B-001 and G1.

### Baseline (before any change; HEAD e79842c; clean tree; host clock 2026-10-24)

- npm ci 0; typecheck 0; lint 0; build 0; test 0 (1118 total, 1109 pass, 0 fail, 9 skipped); test:integration 0 (9 skipped, PODMAN_UNSUPPORTED_VERSION on Podman 4.9.3); test:scripts 0 (80 pass); check:docs 0; check:gates 0; check:pack 0; check:mcp 0; site build 0.
- Platform: Ubuntu 24.04.4, Linux 6.8.0-147-generic, x86_64. Node 24.18.0. gh 2.45.0. openshell 0.1.2. Podman 4.9.3 on PATH; Podman 5.7.1 at /usr/local/bin.
- Logs are kept outside the repository.

### Install log

- npm ci | project dependencies from package-lock.json | npm registry through the lockfile | project scope (node_modules) | reason: bootstrap | exit 0. No other install ran. Nothing global, no OS packages.

### Decision log

- D-001 [AUTO] The defaults above are applied. Reversal: edit them here and re-run DISCUSS for the affected phases.
- D-002 [AUTO] Skill() calls: this harness has no Skill() tool. Each phase command runs by reading its skill and executing it from the top-level loop, one at a time, with no nested phase command. Reversal: use a Skill() tool if one appears.
- D-003 [AUTO] ROADMAP detail blocks for phases 8 to 11 were added under the owner's 2026-10-24 amendment. Goals, criteria, membership, and order are unchanged. "Depends on" reads "Not stated in ROADMAP" because no dependency is stated. Written by hand because no GSD command adds detail blocks. Reversal: remove the blocks.
- D-004 [AUTO] Phase 8 is closed on its validator exit codes, all 0, under the owner's 2026-10-24 closure decision. An addendum is appended to its SUMMARY. Owner ratification is pending. Reversal: remove the addendum and the ROADMAP marker.
- D-005 [AUTO] Phase 9 DISCUSS is complete: CONTEXT written; locked USER decisions U-1 to U-4 not reopened; grey areas G1 to G4 raised at this pause. Reversal: none needed; artifact only.
- D-006 [AUTO] The v1 reorganise, owner-approved on 2026-10-24 as a sanctioned step, is deferred to phase 11 closeout. It affects only the milestone-complete dry run, and running it now would shrink ROADMAP for no current gain.
- D-007 [AUTO] Kickoff fails open on Linear. Notion rows are reused, the Task is set to Implementing, and the session is marked kicked off.
- D-008 [AUTO] Commit policy: one local commit per completed phase boundary, explicit paths only, nothing pushed.

Incident note, not a decision: while reading usage, I ran `state.signal-waiting` and `state.signal-resume` without arguments. They created and then removed `.planning/WAITING.json`. The tree was verified clean afterwards. Do not call gsd-tools state commands bare to read usage.

### Blocker log

- B-001 external decision (G1): AgentOS is unbound, so `realm up` refuses with AGENTOS_NOT_CONFIGURED. This blocks the phase 9 OMP-LIVE items and the user's goal of realm running. Open.
- B-002 external (G2): REALM_LIVE_IMAGE (digest-pinned) and REALM_LIVE_WORKLOAD are unset, and the dedicated user's rootless store holds no image. This blocks the 8 live container gates. Open.
- B-003 external (G3): the Anda Engine server is not installed (`anda` is Anda Bot 0.11.6), and licence conflict OQ-P3-11 is open. This blocks the ANDA live gates. Open.
- B-004 environment (G4): Podman 4.9.3 resolves first on PATH; Podman 5.7.1 is at /usr/local/bin. This blocks the live Podman gates and any realm run. Open.
- B-005 external tracker: Linear workspace free-issue limit. Blocks Linear rows only; non-blocking. Owner decision: upgrade, archive, or accept Notion-only tracking. Open.

### TODO triage

- User TODO list in the repository: not found. No TODO files exist. Checkbox lists exist only in verification reports under .planning. No TODO or FIXME markers exist in src, test, scripts, docs, adapters, tsconfig.json, or eslint.config.js.
- This run's tracker: 36 prior items (23 done, 13 blocked) plus 63 Linked-issues lines. The 63 lines close with their nodes. Each prior blocked item maps to phase 9, 10, or 11, or to B-001 to B-005, so none is dropped.
- Addressed this run: phase 8 closure, phase 9 DISCUSS, the phase 9 pause.
- Not addressed: the codebase-wide quality and pattern overhaul (q3 default; it needs its own approved milestone), and the Linear backlog (B-005).

### Pending questions (sent with this pause)

- G1 AgentOS binding and OMP-LIVE scope: (a) feasibility gate, then reinstate OMP-LIVE-01, -03, -04 on go [recommended]; (b) bind now and reinstate now; (c) keep deferred, phase 9 closes on OMP-LIVE-02 and UI-01 evidence; (d) change the runner design, which needs a spec amendment.
- G2 live gate inputs: (a) choose and pull a digest-pinned public base after registry approval [recommended]; (b) you supply the digest and workload; (c) keep the live container gates skipped.
- G3 Anda Engine: (a) install upstream locally for live tests only, not vendored [recommended]; (b) keep the ANDA live gates skipped; (c) you supply the binary.
- G4 Podman 5.x for realm runs: (a) put Podman 5.7.1 first on PATH for realm runs only, through the run environment [recommended]; (b) change the global PATH or profile; (c) keep Podman 4.9.3 and skip the live gates.

### Phase status (workflow view, init.phase-op)

- Phase 8: complete on evidence. CONTEXT, PLAN, SUMMARY, and VERIFICATION exist. Ratification pending.
- Phase 9: paused at GREY_AREA_ACCEPTANCE. CONTEXT exists; no PLAN.
- Phase 10: outstanding. Partial SUMMARY only; no CONTEXT, PLAN, or VERIFICATION. Release held by the ship hold.
- Phase 11: outstanding, not started. Needs phases 9 and 10 complete and an explicit owner --confirm.

### Resume instruction

- When the answers arrive, record each as a USER decision in this section, with IDs from D-009 onward. If G1 is (a), run the feasibility gate outside the repository and record its result. Then re-check GREY_AREA_ACCEPTANCE for anything still open, and run PLAN for phase 9.
- Phase 10 DISCUSS raises the ship-policy question: release, PR, and merge. Phase 11 needs explicit owner confirmation. ultrathink-ship stays uninvoked until the run is finished.

### Resume: USER answers received (2026-10-24)

- D-009 [USER] G1, bind AgentOS now. The feasibility gate is skipped at the owner's choice. The spike's blocker on 16 MiB writes (the sidecar crash takes down the embedding process) is accepted as a known risk, and the supervisor's crash-loop policy is the containment. The dependency lands only after the licence (Apache-2.0, from the registry), maintenance, and advisory checks are recorded in the phase 9 PLAN. Reversal: remove the dependency and the driver binding; the supervisor returns to unbound.
- D-010 [USER] Reinstate OMP-LIVE-01, -03, and -04 into v2.0 scope. This supersedes the 2026-10-23 descopes of OMP-LIVE-01 and -04 and the 2026-10-24 descope of OMP-LIVE-03, for these three items only. UI-01 stays an accepted limitation (2026-10-23). Reversal: a new USER decision descoping them.
- D-011 [USER] G2, choose and pull a pinned public base. The base is an official-library image with a shell and Node 24, pinned by digest, pulled into the dedicated user's rootless store. Its reference and digest are recorded here before any use. Reversal: remove the image; the live container gates return to skipped.
- D-012 [USER] G3, install the upstream Anda Engine locally for live ANDA tests only. Nothing is vendored and no repository dependency is added. Licence conflict OQ-P3-11 stays open and is recorded. Reversal: uninstall the built binary.
- D-013 [USER] G4, change the global PATH through the login profile so Podman 5.7.1 resolves before 4.9.3. This is a host-wide change at the owner's choice. Reversal: remove the profile line.
- D-014 [AUTO] The concrete AgentOS driver runs the AgentOS runner as the OpenShell sandbox workload. start, alive, and stop map onto the sandbox lifecycle through the existing runner port, and every call is bounded by callTimeoutMs. Reason: the port is the only control surface the supervisor allows (src/runtime/agentos.ts), and docs/integration/agentos.md and runtime-decision D073 place AgentOS inside the sandbox. Reversal: change the carrier; the port is unchanged.
- D-015 [AUTO] The spike's remaining conditions (the sidecar survives a 16 MiB write, sandbox exec keeps the pipe protocol with exit codes, and the sidecar starts non-root under Landlock and seccomp) are open risks. They are tested live in phase 9 EXECUTE and are not assumed. Reversal: none; this is a verification rule.
- D-016 [AUTO] Sandbox image for the AgentOS runner: a derived image built from the pinned base digest sha256:1200d815de24f8dcca745fbf7651d166034a35adbcad8860a8538ffff44f1420, with @rivet-dev/agentos-core 0.4.4 and the runner and probe scripts installed under /opt/realm. Reason: sandbox egress is default-deny, so the library cannot be installed inside the sandbox at start, and baking it in keeps the sandbox boundary. Reversal: remove the derived image; change the driver's imageRef. Not built yet.
- D-017 [AUTO] Anda target for the non-blocking detail of G3. The documented crate anda_engine_server 0.17.0 is a library with no binary target. Its upstream repository (commit b42da9388048b89cb50e04a4c04ac2952cdada43 at the time of the attempt) points to anda_cli, which is a client crate and cannot serve. Default applied: a small local harness binary built around the upstream engine library, outside the repository, not vendored, not redistributed. Reversal: uninstall the harness; the ANDA live gates return to skipped. The owner may override this default.
- D-018 [AUTO] The driver module reuses the existing OpenShell argv builders and error codes. No catalogue code is added: a new code is a public contract change and needs an owner decision. Reversal: delete the module and its test.

### Install log (run ut-mvlvx860)

- @rivet-dev/agentos-core 0.4.4 | npm registry | project dependency, exact pin, package.json and package-lock.json changed | `npm install --save-exact @rivet-dev/agentos-core@0.4.4` exit 0 | licence Apache-2.0 (package file); maintainers 3; last modified 2026-10-22 (registry); production audit `npm audit --omit=dev`, 0 advisories, exit 0 | reason: D-009.
- node:24-alpine, docker.io/library | rootless store of the dedicated user | digest sha256:1200d815de24f8dcca745fbf7651d166034a35adbcad8860a8538ffff44f1420, amd64 | `podman pull docker.io/library/node:24-alpine` exit 0 | reason: D-011.
- Login PATH | the root login profile, two marked lines (export PATH=/usr/local/bin:$PATH) | host profile change | reason: D-013. Verified: a login shell resolves podman to 5.7.1. Non-login interactive shells still resolve 4.9.3, which is the scope of D-013.
- npm ci | project, bootstrap | exit 0 (baseline).
- Anda Engine: nothing installed. The first build attempt stopped at the target question (D-017).

### Incident: root filesystem full (run ut-mvlvx860)

- During this phase the root filesystem reached 100% with 0 bytes free. A build subagent was writing at the time, and the first npm install and the first image pull both failed with "no space left on device". The filesystem recovered to 51G free after the build subagent was stopped. No run-owned data was deleted by the run.
- A CI-log scratch directory (3.3G, logs dated 2026-10-22 and 2026-10-23) is not run-owned. It was left untouched.
- Open finding: a build can fill the root filesystem. Builds in this run now carry an 8 GiB free-space guard.

### Work in progress (run ut-mvlvx860, phase 9 EXECUTE)

- Driver module and its unit tests: subagent AgentOsDriverImpl (two files, no gates run). Gates after it: typecheck, lint, test.
- Still to do: derived image (D-016) and its digest; the runner and probe scripts; wiring src/daemon/main.ts to pass the driver; the Anda harness (D-017); then live checks as the dedicated user for realm up, Omp attach, retry, and shutdown (OMP-LIVE-01, -03, -04); then the live integration gates with REALM_LIVE_IMAGE set to the digest reference; then SUMMARY, VERIFICATION, STATE, ROADMAP, and the local commit.

### Checkpoint (phase 9 EXECUTE, 2026-10-24)

- Verified: @rivet-dev/agentos-core 0.4.4 installed as an exact pin (licence Apache-2.0; production audit, 0 advisories; registry last modified 2026-10-22, three maintainers). Base digest pinned. Login PATH resolves Podman 5.7.1. The driver module and its 12 unit tests pass under node --test. The whole-tree typecheck and build exit 0.
- D-019 [AUTO, superseded]: the live store was assumed to be the dedicated user's rootless store. That was wrong; see the correction block below.
- Open lint on the two new files (gate is red): (1) D-99/C-5: src/runtime/agentos-driver.ts references buildExecArgv and OPENSHELL_BINARY directly, and only src/runtime/openshell.ts, src/tools/, and the shared runtime modules may do so. Fix: export one AgentOS sandbox argv builder from src/runtime/openshell.ts and import it in the driver. (2) test/runtime/agentos-driver.test.ts lines 68 and 69: unnecessary optional chaining. Fix: remove the optional chaining.
- Open design gap: buildCreateArgv has no image field. Fix: add an optional imageRef to SandboxCreateRequest and emit `--from <imageRef>` before the `--` separator. The session path is unchanged when imageRef is absent.
- Open verification: the gateway's PATH is not verified. OpenShell's Podman driver documents Podman 5.x. Check the gateway's PATH, and set it through the gateway environment file if it still resolves 4.9.3, before any live run.
- Resume order: (1) lint fix and the shared builder; re-run the driver tests and eslint on the two files. (2) Derived image: a Containerfile from the pinned base digest, with @rivet-dev/agentos-core 0.4.4 and the runner and probe installed under /opt/realm; build it in root's rootless store; record the reference and digest here. (3) Wire the driver in src/daemon/main.ts: policy file through the session policy writer, cpus and memory from the session constants, imageRef set to the derived digest. (4) Build and run every gate. (5) Live as root's rootless user: realm up, realm status, Omp attach, retry, and exit (OMP-LIVE-01, -03, -04). Disk guard 8 GiB before each build. (6) Live integration gates with REALM_LIVE_IMAGE set to the derived digest. (7) SUMMARY with exit codes, VERIFICATION, STATE, ROADMAP, and one local commit with explicit paths. Nothing pushed. (8) Phases 10 and 11 at their own gates; ultrathink-ship stays uninvoked until the run is finished.
- The Anda harness (D-017) is not started. The default stands unless the owner overrides it.

### Correction and pause (BLOCKER_RESOLUTION, 2026-10-24)

- Fact: Podman run as root is rootful. Both installed versions report rootless=false with the system graph root, which is the shared rootful store. The OpenShell gateway (root user unit) uses the system Podman API socket (podman.socket, active since 2026-10-20 22:29:29 UTC) and sets no container-host variable, so its sandbox images live in the shared rootful store.
- Fact: the dedicated user's rootless socket directory is empty. No rootless Podman service is running.
- Question (store): where the derived AgentOS image must live. Option A: build into the shared rootful store (one image added; reversible by removing it). Option B: point the gateway at the dedicated user's rootless socket through the gateway environment file, then restart the gateway; the shared store stays untouched, but the setting's effect must be verified first and the restart briefly interrupts the gateway. Option C: publish the derived image to a registry and reference it by digest (needs a registry and push credentials).
- Recommendation: B. It matches the documented rootless model and leaves the shared store untouched under the standing rule.
- Phase and step: phase 9 EXECUTE, after step 1 (lint fix and shared builder; complete: targeted 59 of 59, full unit 1135 total, 1126 pass, 0 fail, 9 skipped; npm run lint exit 0).
- Resume: step 2 (runner, probe, Containerfile, with no store writes) proceeds now. The image build and the live checks wait for the answer.
- Superseded: the resume order and the work-in-progress lines above that name root's rootless store or the dedicated user for live checks. The store answer decides those steps.
- check:docs failed on two host paths in this file (login profile and CI-log directory). Both were replaced with placeholders in this edit.

### Outcome of option B and new pause (BLOCKER_RESOLUTION, 2026-10-24)

- Attempted: a durable rootless Podman API unit for the dedicated user (linger on), OPENSHELL_PODMAN_SOCKET in the gateway environment file pointing at its socket, then a gateway restart.
- Verified: the driver honours the variable (the startup log names the path). The socket answered a rootless info call (rootless=true, Podman 5.7.1) through a remote client run as root.
- Blocked: the gateway process always runs in its own user namespace that maps only uid 0 (uid_map "0 0 1", checked before and after the change). Files owned by the dedicated user's uid are unmapped there, so the gateway gets Permission denied (os error 13) even with CAP_DAC_OVERRIDE. It can reach only root-owned resources, such as the system Podman socket it uses today.
- Rollback, verified: the gateway environment file this run created was removed; the gateway restarted (exit 0); openshell gateway info reports healthy; the driver connects with rootless=false (system socket, shared rootful store). The dedicated user's unit was stopped and removed, and linger was disabled (exit 0). The socket directory remains; it existed before this run.
- Consequence: option B is not viable. Any image the gateway uses must be reachable through a root-owned socket. The recommendation of B above is superseded.
- Question (store2): Option D: run a separate root-owned Podman API instance with its own storage root, outside the shared store, and point the gateway at its socket through the gateway environment file. The shared store stays untouched, but a new persistent rootful service is added and the gateway restart briefly interrupts it. Option A: build into the shared rootful store the gateway already uses; this writes to that store and is reversible by removing the image. Option defer: stop the live path here, finish the runner, probe, and tests, and record the live checks as blocked on the store decision.
- Recommendation: D.
- Phase and step: phase 9 EXECUTE, after step 1 (complete). The runner, probe, and Containerfile code can proceed for any answer. The image build and the live checks wait for it.

### Store decision D and service set-up (phase 9 EXECUTE, 2026-10-24)

- Answer: D (user, store2). A separate root-owned Podman API runs as a system service named realm-podman, with its own storage root and runtime directory. The shared store is not touched by this run.
- Verified: the service is active. A remote info call answers (rootless=false, storage under the service's state directory, Podman 5.7.1). The gateway was restarted with its environment file pointing at the service's socket (variable OPENSHELL_PODMAN_SOCKET). openshell gateway info reports healthy, and the driver connects (rootless=false, netavark). Exit codes: enable 0, gateway restart 0.
- Reversal: remove the gateway environment file this run created and restart the gateway; then stop and disable the realm-podman service.
- Next: pull the pinned base into the new store, build the derived image there through the service's socket, then run the live sandbox check.
- Phase and step: phase 9 EXECUTE, step 2 (derived image), now unblocked.

### Live sandbox results and new pause (BLOCKER_RESOLUTION, 2026-10-24)

- Image, verified: the derived image runs the runner and probe in a no-network container. The library creates a VM on the glibc base, the heartbeat is fresh after 2 s, and SIGTERM exits 0. Latest digest: sha256:24fa3734 (the sandbox user and the workspace paths are in it).
- Base change (D-020, AUTO, within the G2 delegation): the sidecar package at 0.4.4 ships only glibc Linux builds (npm: linux-x64-gnu, linux-arm64-gnu; no musl build, the musl package returns 404). The Alpine base therefore cannot load the library. The base is the official Node 24 slim image on glibc, pinned by digest.
- Image fixes found live: the shared policy document requires run_as_user "sandbox", so the image creates that user; the policy grants writes only under the workspace, so the heartbeat and the user's home live there.
- Shared defect, found live, not yet fixed: OpenShell 0.1.2 rejects the memory quantity "4g" (lowercase) and accepts "4G" or "4Gi". The session path builds its memory the same way (SANDBOX_MEMORY in session-execution.ts), so sessions would also fail to create. The fix is a small change to that constant plus its validation; it is pending.
- Blocker: the sandbox supervisor cannot reach the gateway. It logs "Sandbox Protocol connection lost; workload frozen pending authenticated recovery", then exits 1. The gateway listens on the loopback address, and a container cannot reach host loopback. Diagnostic sandboxes were removed; the separate service and the gateway are healthy.
- Question (gateway-reach): where the gateway must listen so sandboxes reach it. Option 1: bind the gateway to the Podman bridge address, which is local only and not public; point the OpenShell CLI endpoint and OPENSHELL_PODMAN_HOST_GATEWAY_IP at it; check the TLS name before the restart. Option 2: bind all interfaces; sandboxes and the CLI reach it, but so can any interface, including a public one; mTLS still applies; not recommended on this host. Option 3: defer the live path; finish code and tests; record the live checks as blocked on gateway reachability.
- Recommendation: option 1.
- Phase and step: phase 9 EXECUTE, live check. Lint, targeted tests (59 of 59), and the full unit suite are green from before these changes. Remaining after the answer: the memory fix, daemon wiring, the live checks, SUMMARY and VERIFICATION, the local commit.

### Gateway reach: option 1 checked, paused (BLOCKER_RESOLUTION, 2026-10-24)

- Checked read-only; nothing changed: the bind setting is OPENSHELL_BIND_ADDRESS (default loopback). The openshell network has subnet 10.89.1.0/24 with gateway 10.89.1.1. The gateway's server certificate names are host.openshell.internal, host.containers.internal, localhost, and the IP 127.0.0.1, not 10.89.1.1. The CLI has no server-name override flag; the registered endpoint is https://127.0.0.1:17670. The bridge address is not up on the host while no sandbox runs, so a gateway bound to it would fail at startup.
- Consequence: option 1 needs two more things: a name the certificate covers for the bridge address, and the bridge kept up.
- Question (gateway-names). Sub-option 1b (recommended): a hosts entry maps host.openshell.internal to the bridge address; the CLI endpoint is https://host.openshell.internal:17670; the gateway binds to the bridge address. The certificate already names that host, so no certificate change. Sub-option 1a: add the bridge address to the server certificate names through a gateway unit override that regenerates certificates with the extra name, then register the endpoint by the bridge address. Option 3 (defer) stands.
- Both sub-options need the bridge kept up, through a keep-alive container on the openshell network in the separate store.
- Phase and step: phase 9 EXECUTE, live check, paused. The gateway and the separate service are healthy on their current configuration.

### Bridge-name change applied; supervisor handshake still failing (phase 9 EXECUTE, 2026-10-24)

- Applied, option 1b: a keep-alive container on the openshell network (separate store) brings the bridge up at 10.89.1.1; a hosts line maps host.openshell.internal to that address; the gateway environment file sets OPENSHELL_BIND_ADDRESS and OPENSHELL_PODMAN_HOST_GATEWAY_IP to the bridge address (OPENSHELL_PODMAN_SOCKET unchanged); the CLI gateway is re-registered as a local mTLS gateway at https://host.openshell.internal:17670 and selected. Verified: the gateway is healthy through that endpoint, and its listener is on the bridge address, not loopback.
- Result: the sandbox still fails. The sandbox record shows Ready False (ContainerExited, exit code 1) and ConfigurationReady False (ConfigurationPending: waiting for effective configuration validation before workload activation). The supervisor never reports its configuration, so it cannot complete its handshake from inside the sandbox. The earlier "Sandbox Protocol connection lost" line is gone; now the supervisor is sent SIGTERM before confirmation.
- Reversal, if the owner chooses to defer: restore the hosts file from the backup taken before this change (scratch directory); set the gateway environment file to the single socket line; re-register the CLI gateway at https://127.0.0.1:17670 with --local and select it; restart the gateway; remove the keep-alive container realm-openshell-bridge from the separate store.
- Next, not started: find out why the supervisor cannot confirm from inside the sandbox (its own log at higher verbosity; whether the gateway's port is reachable from the sandbox network; the name the sandbox resolves for the gateway). Until that is known, the daemon wiring and the live checks stay blocked.
- Phase and step: phase 9 EXECUTE, live check, open. Ship stays held. No sandboxes are left.

### Supervisor handshake: cause located, owner decision needed (BLOCKER_RESOLUTION, 2026-10-24)

- Evidence: a container on the openshell network reaches the gateway over TCP on the bridge address. The gateway's TLS listener answers with a certificate-required alert, so it enforces client certificate verification on every connection. Sandboxes are given no client certificate (their mounts show only the workspace, the channel, and the supervisor binary). The supervisor cannot complete its TLS handshake, never reports its configuration, and is stopped before it confirms.
- Ruled out with evidence: the channel volume (the driver creates a sandbox-owned directory inside it); the supervisor binary's permissions (mode 755, root-owned, executable); the user-namespace mode (host mode changed nothing); a CA-only mount (the driver mounts nothing for a CA alone).
- Upstream, read but not tested: current OpenShell gives supervisors only the gateway CA and per-sandbox bearer tokens. The older Podman design gave every sandbox one shared client certificate, and upstream's security note says that lets root inside a sandbox act as a gateway user. The Podman supervisor-CA issue (#3781) concerns upstream egress, not this path; its fix (additional_ca_bundle, PR #3996) shipped in v0.1.5.
- Options. U: upgrade OpenShell past the repo's 0.1.2 pin (S-10) to the bearer-token supervisor design; this changes the pin and the installed binaries. M: keep 0.1.2 and configure the guest TLS bundle (CA, client certificate, key), so sandboxes receive a shared client certificate; not recommended for untrusted agent code. D: defer the live path.
- Recommendation: U, once the pin change is approved. M is not recommended.
- Host state: unchanged since the bridge change. The two test lines (user-namespace mode and CA-only) were removed and the gateway is healthy. No sandboxes are left.
- Phase and step: phase 9 EXECUTE, live check, paused.

### OpenShell 0.1.5 upgrade and the two-image contract (phase 9 EXECUTE, 2026-10-24)

- Owner decision U (supervisor auth). The upstream v0.1.5 release binaries (CLI, gateway, supervisor, x86_64) were downloaded and their published SHA-256 checksums verified. The 0.1.2 CLI and gateway binaries are kept in a scratch backup. The supervisor is installed in the gateway's helper directory. The repo still pins 0.1.2 (S-10): the pin, the drift checks, and their tests must be updated before any ship. Nothing is committed.
- Gateway configuration: a schema v2 TOML file (guest_tls_ca for the sandbox CA; the Podman driver table with socket path, network name, host gateway address, and grpc_endpoint=https://host.containers.internal:17670), selected through the gateway environment file, which also keeps its three earlier lines. The gateway is healthy on 0.1.5. A TLS handshake without a client certificate now succeeds, so the client-certificate requirement of 0.1.2 is gone.
- Finding: the driver auto-detected the sandbox's gRPC endpoint as loopback in 0.1.2 and 0.1.5 regardless of the bind address. The explicit grpc_endpoint fixes that. With it, the supervisor reports ConfigurationReady True (ConfigurationAccepted).
- Remaining blocker: the supervisor then logs "Sandbox Protocol connection lost; workload frozen pending authenticated recovery" and is stopped. Per-sandbox secrets are created (openshell-token, openshell-resolver, openshell-tls-ca), but only the resolver secret is attached to the sandbox container.
- Upstream 0.1.5 design (read in release notes and PRs, not yet checked against the source): on Podman the supervisor runs in its own container from supervisor_image, and the workload runs in a separate container with networking off, from sandbox_runtime_image, which carries the static sandbox binary. Credentials stay on the supervisor side.
- Next: read the 0.1.5 source at the release tag for the two image contracts (paths, entrypoints, what the driver expects in each), build both images from the release tarballs in the separate store, set supervisor_image and sandbox_runtime_image in the Podman table, and rerun the kept diagnostic. The derived AgentOS image then becomes the workload's image.
- Phase and step: phase 9 EXECUTE, live check, open. Ship stays held. Diagnostic sandboxes are cleaned up.

### Live sandbox path passes end to end (phase 9 EXECUTE, 2026-10-24)

- Result: create exit 0 with the derived image through --from; the in-sandbox probe reports a fresh runner heartbeat after 3 s (exit 0); delete exit 0. The runner runs inside the OpenShell sandbox under the supervisor's enforcement.
- What made it pass, in order: OpenShell 0.1.5 on the gateway; schema v2 gateway configuration with guest_tls_ca and the Podman driver table (socket, network, host gateway, grpc_endpoint=https://host.containers.internal:17670, image_pull_policy=never); the sandbox runtime and supervisor images built locally from the 0.1.5 release binaries, referenced by digest; the derived image's sandbox user and /workspace; the shared policy builder's read-only system paths (/usr, /bin, /lib, /lib64, /etc, /opt, /proc, /dev/urandom) and read-write paths (/workspace, /tmp), which the supervisor enforces with Landlock.
- Shared code changed for this: src/runtime/openshell.ts (read-only system paths and scratch paths in buildPolicyDocument); test/runtime/openshell-policy.test.ts (RT-03 pins the new contract). Build exit 0; targeted tests 72 of 72; eslint exit 0 on both files.
- Still open in phase 9: (1) the session memory quantity: SANDBOX_MEMORY in session-execution.ts still emits the lowercase g form that the 0.1.5 CLI rejects, so sessions would fail; the fix is pending. (2) Daemon wiring: src/daemon/main.ts passes the driver, with the derived image digest from the entry edge, the policy written through writePolicyDocument for the agentos session, and cpus and memory from the session constants. (3) realm up live, through the daemon. (4) Omp attach, retry, and shutdown (OMP-LIVE-01, -03, -04). (5) Integration gates with REALM_LIVE_IMAGE set to the derived digest. (6) The repo pin S-10 moves from 0.1.2 to 0.1.5, with the drift checks and their tests; the docs describe 0.1.5 already (OQ-P3-12). (7) SUMMARY, VERIFICATION, STATE, ROADMAP, and the local commit.
- Host state: the gateway runs OpenShell 0.1.5 on the schema v2 configuration, healthy. The separate root-owned Podman service is active. The keep-alive container for the bridge is running. The hosts line and the CLI endpoint point at the bridge name. The 0.1.2 binaries are kept in a scratch backup. Diagnostic sandboxes were deleted.
- Phase and step: phase 9 EXECUTE, live path verified once; the remaining items above are open. Ship stays held.

### Session memory fix and green unit suite (phase 9 EXECUTE, 2026-10-24)

- The OpenShell CLI refuses lowercase memory quantities (4g, 512m) and accepts the Gi, Mi, and G forms. SANDBOX_MEMORY on the session path now uses Gi. The integration gate, the doctor probe, and the argv, driver, and socket-path fixtures use the accepted forms. MEMORY_PATTERN accepts digits with an optional K, M, or G, and an optional i. test/runtime/openshell-memory.test.ts pins both sides.
- Full unit suite: 1136 total, 1127 pass, 0 fail, 9 skipped (baseline 1118 pass before this phase, plus 17 driver and argv tests and 1 memory test). npm run lint exit 0. npm run check:docs exit 0. Build exit 0.
- Remaining in phase 9: daemon wiring; realm up live through the daemon; Omp live checks (OMP-LIVE-01, -03, -04); integration gates with REALM_LIVE_IMAGE set to the derived digest; the S-10 pin bump to 0.1.5 with its drift checks; SUMMARY, VERIFICATION, STATE, ROADMAP; the local commit. Ship stays held.

### Daemon wiring and the live realm up result (phase 9 EXECUTE, 2026-10-24)

- Wiring, done: the daemon binds the AgentOS driver only when REALM_AGENTOS_IMAGE names a digest-pinned image (src/daemon/main.ts). Driver create has its own budget (180 s); probe and delete have 30 s; the supervisor's per-call budget is 200 s, above the create budget. The driver's timeouts are tested separately. Build exit 0; full unit suite 1138 total, 1129 pass, 0 fail, 9 skipped; npm run lint exit 0; npm run check:docs exit 0.
- Live realm up: the daemon starts; the policy and state checks pass; doctor passes every check except agentos (the daemon is down). realm up fails with OPENSHELL_START_FAILED before the AgentOS sandbox is created. The session record is state error with containerId null.
- Cause, reproduced by hand: the session's sandbox create succeeds (exit 0) and its container runs, but the container carries only OpenShell's openshell.ai labels. The io.realm.managed and io.realm.session labels are absent, so the realm's label lookup finds no container. This is OQ-P3-01 on OpenShell 0.1.5: the docs say that without the labels the create fails closed with OPENSHELL_START_FAILED.
- Decision needed (ownership key): (a) identify the session container by OpenShell's own labels or by the sandbox name realm-<sessionId>, and keep the realm's container id in its record; (b) keep the io.realm labels and move OpenShell to a version that applies them; (c) defer. Before deciding, check whether the reaper and the verifier rely on the io.realm labels.
- Host artifacts from the live attempt, all reversible: the realm config in the user config directory (owner-only); the state directory (mode 0700) with policy.json and the runtime policy files; the workspace directory; a runtime link directory that points the daemon's libpod socket at the separate service. Nothing is running, and no sandboxes or containers are left.
- Phase and step: phase 9 EXECUTE, live realm up, blocked on the ownership-key decision. Ship stays held.

### Ownership key decided: A (phase 9 EXECUTE, 2026-10-24)

- Decision (user, ownership-key): identify realm containers by OpenShell's own labels and the sandbox name. Live check (this run): an OpenShell 0.1.5 sandbox container carries openshell.ai/sandbox-name=realm-<sessionId>, openshell.managed=true, and openshell.ai/sandbox-id. It carries no io.realm labels.
- Consumers to change: runOpenShellCreate's session lookup, its ambiguity check, and the deadline lookup (src/runtime/openshell.ts), which use the sandbox name; the orphan sweep (src/runtime/sweep.ts), which starts from openshell.managed=true and keeps only sandbox names with the realm- prefix; the create argv, which drops the io.realm --label flags, since OpenShell does not apply them.
- Phase and step: phase 9 EXECUTE, implementation of the ownership key in progress; tests and the live realm up follow.

### Live realm up: read-only root decision (phase 9 EXECUTE, 2026-10-25)

- Done since the ownership decision: the realm finds the session's workload container by its sandbox-role label under the session's sandbox name, so the supervisor container of the same sandbox is excluded. The session create now passes the configured digest-pinned image (imageRef). The gateway's Podman driver sets the pids limit to the profile's 512 (sandbox_pids_limit). The AgentOS driver start was verified live here: start 1.1 s, stop ok.
- Live result: the session create and the AgentOS start succeed. The realm's hardening verifier then refuses the session container on its read-only-root check (src/runtime/hardening.ts). OpenShell 0.1.5's Podman driver creates the workload container with a writable root filesystem and offers no driver option to change it. Memory, cpu, network, privilege, pids, and image digest pass. The refused container is removed; no sandbox is left.
- Test state: full unit suite 1138 total, 1129 pass, 0 fail, 9 skipped. npm run lint exit 0. npm run check:docs exit 0.
- Decision needed (hardening, D-51). Option B: keep the read-only root requirement; realm sessions stay blocked until OpenShell exposes a read-only root option. Option A: relax the requirement for the OpenShell backend, with the controls already in place (Landlock writes limited to the workspace and /tmp, a non-root sandbox user, network none, pids 512, memory and cpu caps, not privileged). This changes a documented security property and needs your approval. Option C: defer.
- Recommendation: B until upstream support exists; A only with your approval.
- Phase and step: phase 9 EXECUTE, live realm up blocked on the read-only root decision. Ship stays held.

### Decision: read-only root, option B (user, phase 9 EXECUTE, 2026-10-25)

- Chosen: keep the read-only root requirement (D-51). Realm sessions stay blocked on OpenShell 0.1.5's Podman driver until it exposes a read-only root option.
- Consequence: live `realm up` and OMP-LIVE-01, -03, -04 (which run through realm up) stay open. They are not verified and must not be reported as passed.
- Next: confirm whether the AgentOS sandbox path applies the same hardening check; check upstream OpenShell for a read-only root option; S-10 pin bump; phase 9 artifacts; one local commit with explicit paths.

### Correction: hardening failures on OpenShell 0.1.5 (phase 9 EXECUTE, 2026-10-25)

- The option B decision assumed read-only root was the only failing check. That premise was incomplete: only six of fifteen checks had been inspected.
- Full verifier run on a live session container, created through the realm's create path with the binding SessionExecution builds. Failed: rootless, cap-drop, read-only-root, tmpfs, mounts.
  - rootless: the realm's Podman service is rootful (libpod info reports rootless false). The root-owned service decision (store2, option D) fails RT-01's rootless requirement by design.
  - cap-drop: the container keeps 11 capabilities (CAP_CHOWN through CAP_SYS_CHROOT), not ALL. No driver option found to change it.
  - read-only-root: writable root. No driver option found.
  - tmpfs: the only tmpfs is /run/openshell-supervisor-ca; the profile expects its own set. No driver option found.
  - mounts: the container's mounts are OpenShell's own (/.openshell/channel and the supervisor binary). The realm's workspace and state mounts are absent.
- Passing: privileged, cap-add, no-new-privileges, pids-limit (512 after the gateway change), memory, cpu, network-mode none, image-digest.
- AgentOS sandbox: the AgentOS driver has no hardening check. RT-01 applies to every running realm container, so the AgentOS sandbox is unverified and does not meet RT-01 today (writable root, OpenShell-owned mounts only).
- Consequence: option B cannot be met by one setting on OpenShell 0.1.5. Meeting RT-01 needs a different container path or a requirement change. Decision requested; see the next block.
- Test state unchanged: unit 1138 total, 1129 pass, 0 fail, 9 skipped; lint 0; check:docs 0.
- Phase and step: phase 9 EXECUTE, live realm up blocked; decision requested.

### Decision: container path rework (user, phase 9 EXECUTE, 2026-10-25)

- Chosen: rework the container path. RT-01 stays as written. The realm creates and hardens its own rootless container with OpenShell inside it (RT-03). Realm up stays down until the rework lands.
- Scope: replaces the OpenShell-managed sandbox path for sessions. Touches session create and start, the hardening binding, the AgentOS sandbox (non-compliant today), the rootful store2 Podman service (fails RT-01 rootless), and the phase 9 artifacts.
- Phase and step: phase 9 EXECUTE, rework feasibility first: OpenShell supervisor inside a realm-owned container; rootless Podman for the realm user.

### Feasibility: container path rework (phase 9 EXECUTE, 2026-10-25)

- OpenShell's supervisor runs the workload through an isolation backend. The built-in Linux backend needs a backend descriptor file that a compute driver writes. The standalone isolation-backend role refuses to start without it (--backend-descriptor-file is required), so OpenShell cannot run inside a realm-owned container on its built-in backend.
- OpenShell offers external isolation backends: the supervisor's registration file names an out-of-process backend endpoint, and the launch descriptor is opaque bytes that the backend validates. The contract (Sandbox Protocol 1.0, IsolationBackend gRPC) is present in the 0.1.5 supervisor binary. A realm-written backend would own the enforcement that the built-in backend provides now. No such backend exists in this repo; building one is a large, security-critical change.
- Rootless Podman: feasible for the realmlive account. Subuid and subgid ranges are present, and podman info reports Rootless=true with the 4.9.3 binary. The 5.x binary needs PATH. A runtime directory was created for the test (reversible host change). RT-01's rootless requirement is reachable without the rootful service.
- With RT-01 and RT-03 both kept as written, only an external isolation backend works. Dropping RT-03 (OpenShell off the session path) or relaxing RT-01 changes a requirement and needs owner approval.
- Phase and step: phase 9 EXECUTE, decision requested. The S-10 pin bump and the phase artifacts wait for the decision, since one option drops OpenShell from the session path.

### Decision: external isolation backend (user, phase 9 EXECUTE, 2026-10-25)

- Chosen: build an external isolation backend. RT-01 and RT-03 stay as written. The realm owns the enforcement (Landlock, seccomp) that OpenShell's built-in backend provides today.
- Scope: multi-phase and security-critical. Read the contract first (OpenShell isolation-backends docs and the isolation-backend-v8 example), then size the work breakdown before any build.
- Phase and step: phase 9 EXECUTE, contract reading. Realm up, OMP-LIVE-01, -03, -04, the S-10 pin bump, and the phase artifacts stay open.

### Phase 9 status and gates (phase 9 EXECUTE, 2026-10-25)

- Pin moved to OpenShell 0.1.5 in the doctor, the runtime comment, the tests, and the current-pin line of docs/integration/openshell.md. Historical records (spike notes, open-question rows) keep 0.1.2.
- Gates: npm test 1138 total, 1129 pass, 0 fail, 9 skipped. npm run lint exit 0. npm run check:docs exit 0.
- Summary written: .planning/phases/09-live-omp-verification/09-01-SUMMARY.md. No VERIFICATION file: the live gates are blocked, so no pass is claimed.
- Stray logs from manual checks removed from the repository root.
- Local commit on this branch with explicit paths. Never pushed.
- Phase and step: phase 9 partial. Next: owner approval to start the isolation-backend program at its go/no-go spike.

### Spike: isolation-backend go/no-go (phase 9 EXECUTE, 2026-10-25)

- Started, delegated to one agent (job IsolationSpike). Gates: G1 the gateway accepts an external compute driver; G2 a rootless realm container passes all fifteen hardening checks; G3 the supervisor attaches to a spike backend and the workload starts only after StartAgent; G4 Landlock and seccomp applied by a native helper; G5 teardown leaves no container.
- Scope and isolation: work stays outside the repository (under the spike's scratch directory). A separate spike gateway runs on loopback port 18771. The working gateway, the realm-podman service, and the realm state are not touched.
- Contract facts at start: ComputeDriver has 12 RPCs. GetCapabilities must return protocol 1.0 metadata and the openshell.compute.contract capability, and the gateway requires an exact resource_admission_policy match. OpenBoundary receives an opaque driver_descriptor from the trusted driver.
- Verdict: pending. Realm up stays blocked.

### Spike verdict, G1 and G2 (phase 9 EXECUTE, 2026-10-25)

- The delegated spike finished at G2. Its full report is outside the repository, in the phase 9 scratch area.
- G1 GO: the gateway connected to the spike driver, and sandbox create reached CreateSandbox.
- G2 NO-GO on one check: the spike's rootless realm container passes 13 of 14 hardening checks. cap-drop fails because Podman 5.7.1 records CapDrop as the 11-name expansion, not the literal ALL. The kernel shows every capability set empty.
- Corrections to earlier records: (1) the verifier has fourteen checks, not fifteen. (2) An OpenShell-created container's CapDrop lists the dropped set. The earlier statement that it keeps 11 capabilities was wrong. Its kernel sets CapInh, CapPrm, CapEff, CapBnd, and CapAmb are all zero, and libpod inspect reports EffectiveCaps and BoundingCaps as empty.
- Proposed verifier change, decision pending: require EffectiveCaps and BoundingCaps to be empty, and CapAdd empty, in place of the literal CapDrop ALL check.
- Host prerequisites for rootless realm containers, decision pending: the realmlive account's crun 1.14.1 fails every container start on this host (unknown version specified); runc works. Cgroup limits need a delegated cgroup; the user manager for realmlive is inactive, and linger would start it.
- G3 (supervisor attach to the realm backend), G4 (Landlock and seccomp), and G5 (teardown) have not been run.
- Incident: the CLI's gateway identity directory was rewritten at 07:34:43 with a CA that the gateway does not trust, so the CLI failed with BadSignature. The cause is not proven; the spike's last activity and my failed call fall in that window. Restored from the gateway's original client identity (dated 20:51), which verifies against the gateway CA. The CLI lists sandboxes again (exit 0). The replaced files are backed up in the phase 9 scratch area.
- Phase and step: phase 9 EXECUTE. Decisions requested: the cap-drop check, the host prerequisites, and whether to continue the spike at G3 to G5.

### Correction: cap-drop evidence source (phase 9 EXECUTE, 2026-10-25)

- My earlier statement that libpod inspect reports EffectiveCaps and BoundingCaps as empty was wrong. The libpod REST inspect has neither field, both while the container runs and at the realm's create-time inspect. The empty reading came from a CLI template: Go templates print a missing field as an empty list.
- The kernel is the evidence. Earlier, the capability sets of a running OpenShell-created container were all zero (CapInh, CapPrm, CapEff, CapBnd, CapAmb).
- Decision approved by the user: check the empty capability sets. Source: the host's /proc/<State.Pid>/status for the container's init process. The verifier takes this as evidence, and it fails closed when the evidence is missing.
- Spike agent informed: its G2 uses the same source.
- Refinement: libpod inspect carries EffectiveCaps and BoundingCaps, but both are null while the container runs and at create. They are not evidence. The earlier "absent" wording above is superseded by this line.
- Decision (user, 2026-10-25): the realm-owned driver starts the idle init at create and runs the kernel check at create, as the current realm flow does. No workload code runs before StartAgent.
- Implemented: the cap-drop check reads KernelCaps, the five capability sets read from the host's /proc status for State.Pid, and fails closed without them. The literal CapDrop ALL check and the profile's capDrop value are removed. Unit suite: 1143 total, 1134 pass, 0 fail, 9 skipped.

### Spike verdict, G1 to G5 (phase 9 EXECUTE, 2026-10-25)

- Round 3 result: GO on all five gates.
  - G1: the gateway reaches the external driver's CreateSandbox.
  - G2: a rootless realm container passes all fourteen checks with the idle init started at create (State.Pid present; five kernel sets zero; CapAdd empty).
  - G3: the supervisor attaches to the realm backend. The workload starts only after StartAgent; the RPC order is recorded in the spike report.
  - G4: Landlock (ABI 4), seccomp, and NoNewPrivs are applied inside the container. A /tmp write gets EACCES, a /workspace write succeeds, and keyctl gets EPERM. A control without the helper shows the /tmp write succeeds.
  - G5: sandbox delete leaves no container.
- Host: the spike reverted its prerequisites (linger off for realmlive, containers.conf removed, user manager stopped), with exit codes in its report. The realmlive account is back to its prior state.
- Scope limit: the spike used a dev-mode gateway (TLS disabled) on loopback. A production build needs the gateway's TLS and JWT configuration.
- Effort for a production build: about 3 to 4 engineer-weeks (estimate, not measured).
- Phase and step: phase 9 partial. Decision requested: approve the production build of the realm-owned driver and the isolation backend.
- Decision (user, 2026-10-25): plan the production build first, then build after approval. Planning is SDLC work and goes through the AgentSwarm orchestrator (a01-orchestrator). The plan is documents only: no code, no commits until approval, no push, and ship stays held.
- Phase and step: phase 9 partial. Planning the production build (realm-owned compute driver and isolation backend) through the swarm.

### Production build plan (phase 9 EXECUTE, 2026-10-25)

- Planned through the swarm (plan only). Documents under the phase 9 folder: CONTEXT, DECISIONS (PD-01 to PD-17), HOST-CHANGES (HC-01 to HC-13), RISKS (PR-01 to PR-17), ROADMAP-INSERT, REQUIREMENTS-INSERT, and six plans for phases 9.1 to 9.6. Nothing is applied. The orchestrator's roadmap edit was blocked by the shell guard, so the ROADMAP and REQUIREMENTS inserts wait for approval.
- Correction: PD-17 and HC-07, as first written, would have removed the CLI's live gateway identity. Corrected: keep it. No deletion is planned.
- Known conflict to resolve in 9.3 task 0: two node:24-alpine digests appear in the records (sha256:06d7 in the spike's inspect, sha256:1200d8 in D-016). D-020 already moved the base to node:24-bookworm-slim.
- Phase and step: phase 9 partial. Decision requested: approve PD-01 to PD-17 as recommended (PD-17 corrected), then apply the ROADMAP and REQUIREMENTS inserts.
- Plan approved (user, 2026-10-25): PD-01 to PD-17 as recommended, with PD-17 corrected. The ROADMAP and REQUIREMENTS inserts are applied. The swarm's first roadmap insert left a stray literal line and misplaced progress rows; both are fixed.
- Committed locally, with explicit paths: the planning documents and the six phase plans (09.1 to 09.6). No code.
- Phase and step: phase 9 partial. Next: build phase 9.1 (host prerequisites and production gateway) through the swarm, using plan 09.1-01. Host changes HC-01 to HC-03, HC-05, HC-06, and HC-08 apply in their phases, each with its checks. HC-07 is kept.
- Ship stays held. Nothing is pushed.

### Phase 9.1 status (phase 9.1 BUILD, 2026-10-25)

- Done with evidence: T1 baseline (ten digests and states, outside the repository); T2 runc in the realm account's containers configuration (rootless true, Podman 5.7.1, runtime /usr/bin/runc, read through the rootless API); T3 linger; T4 user unit realm-podman-api (active, enabled, socket owned by the account; first version failed on the socket's parent directory, fixed with RuntimeDirectory=podman); T5 soak (20 of 20 info calls, 10 of 10 profile-limited cycles, 0 orphans, kernel memory.max 1 GiB, pids.max 512, cpu.max 2 CPUs); T7 renderer and tests (11 of 11); T8 PKI under the realm state directory (0700 directory, 0600 keys; the local-mode copy kept out of the root configuration); T9 docs section.
- Gateway evidence: the gateway's own preflight accepted the rendered config (exit 0), run as the realm account.
- Boundary: all ten baseline digests unchanged, including the root CLI identity and the main gateway. The main gateway was not restarted.
- Open: T6, the owner-scheduled reboot. The phase does not close until it passes (PR-05). Observation to check at that time: one `failed to reexec` line at the first start (not seen in the soak window).
- Gates: typecheck exit 0; build exit 0; lint exit 0 (after one assertion fix); npm test 1145 pass, 0 fail, 9 skipped before the assertion-only edit, and the renderer file 11 of 11 after rebuild; check:docs exit 0.
- Host changes applied under HC-01, HC-02, HC-03 (owner confirmed), and HC-06 (approved under PD-03). Reverts are in the 9.1 summary.

### Phase 9.2 status (phase 9.2 BUILD, 2026-10-25)

- Built and tested: sandbox/realm-helper compiles with -Wall -Wextra -Werror; make check runs three native test binaries (all pass); the probe builds. The helper is static. A live smoke on the host: NoNewPrivs 1, Seccomp 2, a workspace write succeeds, and writes outside the workspace and to /tmp are blocked.
- Security gate (A10, read-only) returned CHANGES REQUIRED: six MAJOR and two MINOR findings. Fixes are in progress: denylist additions (clone flag filter, clone3 as ENOSYS, mount API, io_uring, others), capability drop, a non-root sandbox user, source digest verified in the builder, a digest-pinned gcc builder (replacing unpinned apt), the loader variable filter, narrowed workspace rights, root checks, and probe checks.
- Residual risks that move to phase 9.3: the workspace must be mounted noexec (Landlock EXECUTE is enforced only on execve). The runner must be placed under /usr or the state path, because Landlock denies execution elsewhere. The re-review must return PASS before the phase closes.
- Phase and step: phase 9.2 partial, fixes in progress. Phase 9.1 partial, awaiting T6.
- Phase 9.2 closing state (2026-10-25): the helper, native tests, probe, SECCOMP.md, and sandbox image definition are complete. make clean all check probe exits 0 with -Werror. The live run on this host shows all five capability sets zero, NoNewPrivs 1, Seccomp 2, a workspace write allowed, a write outside the workspace blocked, the null device writable, and user namespaces refused.
- Security gate: CHANGES REQUIRED on the first review; PASS WITH CONDITIONS C1 to C6 on the re-review. N1 and N2 were fixed after the re-review and are built and tested here. The conditions are owned by phases 9.3 and 9.6 and are listed in SECCOMP.md.
- Not verified on this host: the aarch64 compile (no cross toolchain); the image build; the in-container probe; the image-only checks (C4).
- Phase 9.1 closing state: partial, awaiting T6 (the owner-scheduled reboot). The owner must choose a window.
- Next: phase 9.3 (hardened container lifecycle and the image build under HC-08), applying C1, C2, C4, C5, and C6. The disk guard is 8 GiB free before each build.
- Commits: phases 9.1 and 9.2 are committed locally in two commits with explicit paths. Nothing is pushed. The ship hold stands.
- Owner decision (2026-10-25): reinstate OMP-LIVE-01, -03, and -04 into this build. This supersedes PD-14, which kept them descoped. They run in phase 9.6 (PRD-OMP-01) and need a live Omp session on the host.
- Owner decision (2026-10-25): reboot now to close phase 9.1 T6 (PR-05). Pre-reboot state is recorded in the realm state directory (t6-pre-reboot.txt). A root-only copy of the spike evidence is kept outside the repository.
- Phase and step: phase 9.1 T6, reboot starting. After the reboot: linger, the API unit and socket, the rootless and runc fields, one create-start-remove cycle, the failed-to-reexec journal check, and the main gateway's digests against the baseline.

### Run ut-mvnofqqm-1ab01b71 (gsd-autonomous orchestration, 2026-10-25)

- Spec: the session spec for this run (session 01a160c6, graph ut-mvnofqqm-1ab01b71). Kickoff ran `track complete`: Notion rows exist (7 nodes, 50 steps). Linear failed on the workspace free-issue limit (B-005, owner decision pending), and the skill fails open for it. The Notion Task is set to Implementing. The session is marked kicked-off.
- Preflight (n6) gates: ROADMAP readable and parseable (checkbox markers and Depends-on lines) PASS. Incomplete phases exist (9, 9.1 to 9.6, 10, 11) PASS. Current milestone v2.0 is the only milestone with incomplete phases PASS. .planning is writable and STATE reconciles to ROADMAP PASS. Git clean apart from this record PASS. Skills: the gsd-autonomous skill is loaded. This session exposes no Skill() tool, so each phase step is executed from its skill file and recorded here PASS (with that limit). Verification commands are declared in package.json (typecheck, lint, test, test:integration, test:scripts, check:docs, check:mcp, check:pack, check:gates) and in sandbox/realm-helper/Makefile PASS.
- Clarifications (all non-blocking). Q1 TODO scope: default accepted. The repository has no TODO files and no TODO markers. The TODO items are the ultrathink tracker rows (36 prior items: 23 done, 13 blocked) and blockers B-001 to B-005. Q2 commits: NOT the default. Assumption, stated here: one local commit per green phase with explicit paths and Conventional subjects, never pushed (the repository's commit_docs setting and the owner's standing rule). The owner may override. Q3 failure policy: default accepted, stop at the first FAILED phase. Q4 extra checks: the repository gates, plus the security gates the phase plans name.
- Phase 9.1 T6 (reboot) FAILED on the first attempt. The rootless API unit crash-looped (1251 restarts). Cause: the realm account's libpod database recorded its run root and temp directory under the account's xdg runtime directory, because it was created before linger existed, and the stored values override the config. Fix applied under HC-02 and HC-03: containers.conf sets tmp_dir and storage.conf sets runroot on tmpfs (under the runtime directory). The libpod database, its sidecars, and the stale xdg runtime directories were moved to a timestamped backup under the realm account's home (containers-runtime-backup-20261025T102555Z). That is reversible, and no container was known to the database. Images live in the graph root and were untouched. Verified: rootless true, Podman 5.7.1, runtime runc, run root on tmpfs, storage driver overlay, restart count stable. T6 stays open until a second reboot verifies the fix (owner approval requested).
- T0 (phase 9.3) resolved. The pinned base is the node 24 bookworm-slim index digest sha256:2dd9a4f7. Its repo digest matches, and it is amd64 linux. The alpine digest sha256:06d7 is not used (D-020).
- Recorded facts: /tmp is emptied at boot by the system tmp rule, so spike evidence is kept in a root-only evidence directory outside the repository.
- Phase and step: preflight done. Phase 9.3 is dispatched to the AgentSwarm orchestrator for execution under the approved plan. The ship hold stands, and nothing is pushed.
- Phase 9.3 (hardened container lifecycle) executed through the AgentSwarm orchestrator and verified by the lead on the committed tree. Commits 1f714ac (phase) and aea0d50 (review minors). Gates on that tree: typecheck 0, lint 0, check:docs 0, helper make clean all check probe 0, npm test 1220 total, 1211 pass, 0 fail, 9 skipped (live OpenShell suites need Podman 5.x on PATH).
- Live checks on the realm API (Podman 5.7.1, rootless, runc): acceptance 1 PASS (PID 1 is the idle helper; five kernel sets zero; no verifier failures), 6 PASS (labels found by both managed and sandbox-name keys), 7 PASS (image digest equals the inspect value; no socket mount), and 5 PASS (startup sweep removes an unstarted orphan). Acceptance 4 is partial: delete removes the container and the sandbox's state directory, and no launch or active file exists in 9.3. Those live checks ran before commit aea0d50, which the swarm states does not touch the create path; re-run in the 9.6 gated suite.
- Conditions: C1 PASS (workspace mount options noexec, nosuid, nodev). C2 PASS (runner under the usr tree). C4 PASS on the final image (worker threads, filesystem, and timers under the helper; NoNewPrivs 1, Seccomp 2, CapEff 0). C5 PASS. C6 PASS (no tty, not privileged; hidepid is a host residual).
- Final image in the realm store: localhost/realm-agentos:phase9-locked, digest sha256:30feeeea (full digest in the image labels), size 584 MB. Helper SHA-256 6ea2c1c9 (label io.realm.helper.sha256). Source digest a9b04463 (label io.realm.helper.source-sha256).
- Correction: the swarm reported that the realm runtime config image key was changed. It was not. The file still names the root-store image. The config switch belongs to the phase 9.6 cutover. This record and the verification document are corrected.
- Open decision (owner): launch and active files for acceptance 4. Options: keep their removal with phase 9.5 (recommended, amends the plan wording), or implement the removal now against a dedicated secret directory. Phase 9.3 is not marked complete in ROADMAP until the owner decides.
- Phase and step: phase 9.3 verified with a recorded gap pending decision. Next: phase 9.4 (compute driver gRPC) once the owner decides, plus the T6 reboot approval.
- 2026-10-25 closure record (run ut-mvnofqqm-1ab01b71): phase 9.1 complete. T6 reboot PASS: linger on for both accounts; the realm API unit recovered after one automatic restart; rootless true, Podman 5.7.1, runc; one create, start, inspect, and remove cycle passed with the kernel limits enforced (1 GiB, 512 PIDs, 2 CPUs); baseline digests 10 of 10 OK.
- Phase 9.3 complete, VERIFIED_WITH_GAPS. Live acceptance 1, 4, 5, 6, and 7 re-run after the reboot on the committed tree, PASS. C1 (noexec mount) and C6 (no tty, not privileged) verified live. Gaps, recorded and not blocking: acceptance 2 and 3 live (unit PASS); launch and active removal (unit PASS, decided by the owner, implemented in ad6222c, first live use in phase 9.5).
- Main gateway: its keep-alive bridge container did not return after the reboot (stale runroot; the unit crash-looped with no address on the openshell network). Recovery: the container was recreated on the same image, command, and network; the gateway is active and listening. Restart persistence is an open owner decision.
- Ship: ultrathink-ship was NOT invoked. Reasons: phases 9.4 to 11 are open; the ship config has autoMerge on, which would merge into main and fire the release job; this branch changes the CI workflow, which AGENTS.md requires a human to review; origin/main is 3 commits ahead.
- Decisions requested of the owner, answered 2026-10-25 (see the entry below). Approvals HC-04 and HC-05 are asked when phase 9.4 starts.
- Next: approvals HC-04 and HC-05, then phase 9.4. Phase 9.2 stays open until the phase 9.6 in-container probe.
- 2026-10-25 owner decisions (answered): (a) plan 09-01 closed for code and unit gates; OMP-LIVE-01, -03, and -04 run in phase 9.6, which clears PR-10 for phase 9.4. (b) autoMerge left on by the owner. The ship hold still stands: ultrathink-ship is not invoked until the run is finished and the owner decides. (c) Boot unit for the keep-alive bridge: root system unit realm-openshell-bridge.service (HC-07). Verified with systemd-analyze, enabled, and tested by a start: the bridge was recreated, address 10.89.1.1 present, main gateway active and listening on 17670 after 30 s. (d) Milestone close: .planning artifacts are archived.
- Still required before phase 9.4 starts: approval of HC-04 (driver user unit under the realm account) and HC-05 (realm gateway user unit with TLS and JWT from the realm state directory, on a loopback bind).
- Plan 09.4-01 status: PLANNED, NOT EXECUTED. It starts after the two approvals above.
- 2026-10-25 phase 9.4 closure (run ut-mvnofqqm-1ab01b71): complete, VERIFIED with limits carried to 9.5. Commits: 351c725 to bfb9a72 (driver code and documentation), fa235c6 (implementation version from the package manifest), 8565dc8 (workspace and state directories prepared before the lifecycle), 3606f4b and 64de730 (realm- name prefix, empty command accepted, call-site documentation), 9e93a21 (pack check asserts the six driver protos). Live: gateway connected under the production profile; create, get, list, and delete observed; named, prefixed, and auto-named creates verified; host units HC-04 and HC-05 applied with reverts.
- Limits carried to 9.5: the sandbox stays Provisioning until the supervisor reports; the PD-08 stop and start live observation; AuthenticateSandbox (UNIMPLEMENTED, not advertised).
- Next: phase 9.5 (isolation backend and sandbox protocol). Its task-1 evidence decides PD-15 (supervisor placement) and PD-10 (Landlock applier).
- 2026-10-26 phase 9.5 checkpoint (run ut-mvnofqqm-1ab01b71): waves 1, 1b, 1c, 1d, and 1e, and the decoder and validation fixes, are committed (1228c0b, f4c78ac, 69a3c37, 237d743, 686244a, dbea9e8, 0d6e7ec, 835c385, df29a10, 7aa12d1, dfe3050, 538c0ef), with all gates green. The pack check asserts the eight driver protos (6c85e37). Live: the realm gateway runs with the supervisor isolation section; the driver advertises the isolation-backend and launch-authentication capabilities; a sandbox create now succeeds through the gateway. Its launch material is stored at mode 0600 in the secret root, and the container runs the idle init. The sandbox stays Provisioning until a supervisor attaches.
- Launch material, by shape only: supervisor session and generation ids, a gateway token, a sandbox token, an SSH host key, and verification keys. The tokens and the key are secrets. They stay in the secret root and are never printed.
- Host changes for the checkpoint, within HC-04 and HC-05: the driver unit gained REALM_DRIVER_ISOLATION_SOCKET, REALM_DRIVER_ISOLATION_BACKEND_NAME, and REALM_DRIVER_GATEWAY_ID. The gateway configuration gained the supervisor section. The previous configuration file is kept beside it.
- Open for phase 9.5: T0 (the host supervisor run, with names-only evidence); the owner decisions PD-15 and PD-10 after T0; and tasks T3 to T9 (Confirm, StartAgent, exec, mediation, egress, DNS, frames). Suspend and resume stay UNIMPLEMENTED under PD-09.
- Ship: not invoked. The ship hold and the open phases stand.
- 2026-10-26 phase 9.5 T0 finding (read-only, from the v0.1.5 source): the compute driver, not the gateway, launches the host-side supervisor. The driver supplies the auth bundle (the supervisor part of the launch material), a delegated boundary launch (generated by the driver), the backend descriptor (opaque bytes that cross OpenBoundary unchanged), the isolation registrations, and the admitted backend name, which is the environment variable. The SandboxProtocol server (Attach, Confirm, StartAgent, Exchange, Mediate) is the in-container boundary runtime, openshell-sandbox (boundary_server.rs). The host supervisor connects to it. Consequence: a host-only T0 cannot reach Attach or Confirm. Confirm returning UNIMPLEMENTED aborts the supervisor before StartAgent, with no fallback.
- Risk for wave 1b: the driver's backend serves SandboxProtocol.Attach, but the source places that service in the in-container boundary. Attach placement must be re-checked against that topology before any live run.
- Open owner decision: (a) an in-container runtime in the image (PD-16 and HC-08), plus a transport from the host supervisor into the boundary, which changes the hardening surface and needs a new security review; or (b) a scope decision to pause or re-plan phase 9.5 and 9.6. Phase 9.5 is blocked until this is decided.
- Ship: still not invoked. The ship hold and the open phases stand.
- 2026-10-26 owner decision (phase 9.5): build the in-container runtime, and mirror the Docker reference driver. The supervisor starts on the built-in path (backend name openshell-sandbox, a runtime descriptor, and a unix socket in a shared directory). The runtime accepts only that backend name, and the registration rules reserve it, so the registered realm backend cannot reach the container directly. Wave 1 registered-backend code becomes dead and is removed in the wave that adds the built-in path.
- Hardening consequences to verify live: a read-write channel mount for the socket, bootstrap, and TLS files; a tmpfs for the runtime's CA material; a non-root container user equal to the workload identity; the sysctl and loopback DNS checks the runtime makes. Each is an A10 review item.
- 2026-10-26 phase 9.5 T0 (built-in path, live, on the sysctl commit b41889d): the sandbox reached Ready, with ConfigurationReady and Ready both true and the supervisor session connected. The in-container runtime is PID 1 (openshell-sandbox --bootstrap). The host supervisor runs as the realm account, spawned by the driver, with a unix socket to the runtime's control socket and loopback connections to the realm gateway. The workload process runs as uid 1001, with zero effective capabilities, NoNewPrivs 1, and seccomp mode 2. After startup the channel holds only control.sock: the runtime deleted the bootstrap, and the driver removed the TLS key and certificate once the listener was confirmed. Delete removed the container, the artifacts, the state, and the supervisor process.
- PD-08, live: the gateway refused stop on a Ready sandbox in its own state table, and accepted start on a Ready sandbox as a no-op. The driver's StopSandbox and StartSandbox refusal was therefore not reached live. Its unit test covers the refusal. A restart after failure would reach StartSandbox, which the driver refuses under PD-08; that consequence needs an owner decision.
- Open for phase 9.5: Landlock on the workload is not observed live, because the runtime logs at warn level only. The PD-10 and PD-15 decisions are pending. The plan tasks T3 to T9 are provided by the upstream runtime on the built-in path, so an amendment needs owner approval.
- Host changes for the live run, within HC-04 and HC-05: the driver unit gained the sandbox image digest, the gateway CA path and endpoint, and the supervisor binary path, and lost the registered-backend variables. The gateway configuration moved to the built-in selection, and the previous file is kept beside it.
- 2026-10-26 phase 9.5 closed on the amended plan (owner decisions): PD-15 host placement, as observed; PD-10 the runtime's own policy, with the realm helper retired from the workload path; T3 to T9 provided by the upstream runtime; PD-08 refusal kept for now. Live checks for Landlock, egress, frames, and restart move to phase 9.6. Record: .planning/phases/09.5-isolation-backend/09.5-01-VERIFICATION.md.
- Phase 9.6 is next. It needs the live Landlock check (via SSH access for exec or an info-level log), the egress and DNS tests, the frame tests, the PD-08 restart decision, the phase 9.2 in-container probe, the OMP-LIVE items with a live Omp session, realm up and down, and the cutover.
- 2026-10-26 phase 9.6 live findings (facts; commits 7902a48 and dad4399). (1) Exec works after the supervisor SSH socket fix (7902a48). An exec'd process runs as uid 1001, with NoNewPrivs 1 and seccomp mode 2 (six filters), and the workload exit status is propagated (7 observed). (2) Under the realm's rendered policy, /tmp and /workspace are writable, and /etc and /home are read-only (EROFS). The PRD-ENF-03 text that expects /tmp denied predates PD-10. (3) The CLI rejects piped stdin above 4 MiB, so the 16 MiB round trip needs the upload path. (4) IPv6 is enabled inside the sandbox (disable_ipv6 is 0, and ::1 is on lo), which fails RT-05. (5) The create command does not run: with --detach the marker never appears, and without it the CLI opens an interactive shell. The AgentOS runner therefore never starts, and realm up fails with OPENSHELL_START_FAILED. A runner started as a long-lived exec child writes its heartbeat, and the real probe exits 0. (6) The CLI receives only PATH, HOME, and XDG_RUNTIME_DIR, so the realm gateway is registered in the CLI's default config location. (7) /usr/local/bin/podman is 5.7.1, and /usr/bin/podman is 4.9.3, so the realm PATH must put /usr/local/bin first. (8) realm down exits 0, leaves zero containers and sandboxes, and stops the daemon. (9) The realm config image key is cut over to the production digest. Its workloadArgv still names /usr/bin/node and /opt/realm/workload.js, which the image lacks. The AgentOS path does not read it.
- 2026-10-26 phase 9.6 live run on 54a6928 (one sandbox per session, managed runner, IPv6 sysctl). realm up does not reach active. Facts, by cause. (a) The startup budget defaults to 10 s (policy.schema.json:35). A sandbox create and runner start take longer, so STARTUP_BUDGET_EXCEEDED fired. The host policy file (state/policy.json, host state, not the repo) now carries startupBudgetMs 200000, and the daemon must restart to read it. (b) The post-create verifier (verifyInspect, src/runtime/hardening.ts, called from session-execution verifyOrRemove) refuses the sandbox container. Its cap-drop check reads KernelCaps, which Podman 5.7.1 inspect does not report, so the check fails on every container. Its mounts check expects the realm's pinned workspace root and state directory. The driver mounts state/workspaces/default at /workspace (read-write), state/sandboxes/<name> at /realm-state (read-only), and the per-sandbox channel. On refusal the sandbox is stopped, and the realm reports AGENTOS_STOP_FAILED or STARTUP_BUDGET_EXCEEDED. Manual sandboxes skip this check, so they reach Ready. (c) The active gate needs the bridge handshake. With no andaUrl, the bridge is unreachable (scout trace of src/daemon/daemon.ts defaultBridge). Anda is on hold (OQ-P3-11), so PRD-TST-03 active is blocked on that decision. (d) The per-sandbox mounts expose no secrets: /realm-state is one sandbox's state directory, read-only, and the channel is that sandbox's channel only.
- 2026-10-27 owner decisions (phase 9.6): the sandbox workspace is the realm's pinned host workspace (read-write); active needs no Anda bridge when no andaUrl is configured; a pinned root has at most one live sandbox (refused otherwise, including after a driver restart); the default startup budget is 200 s; the rewritten local history from 0bd8bbd onward is accepted; the keyctl exposure is closed by a vendored Podman default seccomp profile without keyctl; the runner is started as a realm-managed exec child; PRD-ENF-03 is amended to the realm policy; the 16 MiB check is an upload and download round trip; the OpenShell CLI is pinned to 0.1.5.
- 2026-10-28 owner decision: the realm helper is deleted with its image stages, and its requirements are amended (PRD-CTR-05, PRD-ENF-01 to 03, PRD-ISO-03, PRD-TST-02 wording; Phase 9.2 closed as superseded). The helper stays recoverable from git history (commit 497b63f). Conservative choices taken, not asked: the defensive AGENTOS_NOT_CONFIGURED refusal when no driver is bound stays; dated history in the decision records stays, marked historical; the egress allowlist is the policy field egressAllow (default deny-all), with no new config key.
- 2026-10-28 phase 9.6 final-build live proof (code through a20abd6; sandbox image digest sha256:6632da80..., runtime digest unchanged, helper absent, resolver file baked in; Podman 5.7.1; OpenShell 0.1.5). Verified: realm up reaches active in 22 to 31 s and realm status reports it; three immediate down-then-up cycles all reach active; the workload runs as uid 1001 with CapEff 0, CapBnd 0, NoNewPrivs 1, seccomp mode 2 (six filters), IPv6 disabled; /tmp, /workspace and /dev/null are writable, /etc and /home are read-only, /dev/zero and /dev/random are readable; keyctl, add_key and request_key return EPERM and the host account's keyring is not readable; the heartbeat is in scratch space and the pinned workspace receives no realm files; realm down leaves zero containers, sandboxes, supervisors and secret directories; a wrong image digest fails closed at the driver's create.image gate with zero containers; OMP-LIVE-01 (live Omp TUI shows realm active), OMP-LIVE-03 (after realm down the item shows disconnected with REALM_NOT_ACTIVE, and the retry command returns it to active in the same session) and OMP-LIVE-04 (after Omp exits, the same daemon process is still running and reports active) all hold.
- 2026-10-28 egress and DNS, through the realm's own path (policy egressAllow with 1.1.1.1:443 and example.com:443): the allowed IP and the allowed host connect; a non-allowlisted IP, a non-allowlisted host and an IPv6 literal fail with EACCES; AAAA returns no data; other query types return not-implemented. The sandbox resolver is a synthetic one: every name, including made-up and .invalid names, gets the next address in 198.18.0.0/15, and policy is enforced at connect time. A packet capture on the host during the lookups showed zero DNS packets for the made-up name, the .invalid name and the denied host, and packets for the allowed host only, so non-allowlisted names are not forwarded. The earlier acceptance wording "DNS refused for a name outside the allowlist" is replaced by this behaviour.
- 2026-10-28 defects found and fixed this phase, by evidence: the sandbox image's resolver file named public resolvers, so no hostname ever resolved (fixed: resolver file baked in, create field use_image_resolve_conf); the libpod info call takes 4.4 to 5.9 s on this host because the API service runs dpkg lookups, and the 5 s request timeout turned that into intermittent PODMAN_MACHINE_DOWN (fixed: info has its own 30 s bound); the seccomp-profile verifier read fields Podman 5.7.1 does not report for API-created containers, so it refused every sandbox (fixed twice, finally reading the OCI config's applied seccomp rules); the heartbeat was written into the user's workspace (fixed: scratch space).
- Open at this point in phase 9.6: PRD-TST-02 (the gated live suite is not yet written); one timing-fragile test (the startup-budget test on the session path fails under a host load average above 50 because its 500 ms budget expires before the runner start is issued); requirement and roadmap amendments for the helper removal; docs wording for the DNS semantics; owner items from the A18 supply-chain review (host supervisor binary and host CLI, gateway and Podman binaries have no recorded provenance; Debian 12 security support; unpinned apt packages; CI actions pinned by tag); NOTICE attribution for the vendored seccomp profile (a human-review path).
- 2026-10-28 owner decisions, phase 9.6 (answered): exec and write are allowed when no Anda bridge is configured (found live by the MCP scenario, which had been refused; fixed in 40684e0); a unix socket planted in the pinned workspace by a host process after the sandbox starts is an accepted, documented residual risk, with the operator rule to keep no sockets in a pinned root. The requirement amendments for the helper removal, the built-in path, the resolver, and the 16 MiB check are applied to REQUIREMENTS.md; PRD-DRV-01 is left open until the owner confirms its amendment (AuthenticateSandbox unimplemented, DeleteWorkspace refuses).
- 2026-10-28 phase 9.6 closure (run ut-mvnofqqm-1ab01b71). Gated live suite written (test/integration/production-driver.test.ts, six scenarios, gated by REALM_LIVE_PRODUCTION). Final proof at d2db549: the full suite passed 28 of 28 and scenario 5 (crash recovery) passed three more times alone; residue after each run was zero (no daemon, containers, sandboxes, state or secret directories, workspace entries). Live Omp TUI checks on the final build: OMP-LIVE-01 active shown, OMP-LIVE-03 disconnected with REALM_NOT_ACTIVE after realm down and active again after the retry command, OMP-LIVE-04 daemon still running after Omp exits. Gates at d2db549: typecheck, lint, check:docs, check:pack exit 0; npm test 1642 tests, 1635 pass, 0 fail, 7 skipped; test:scripts 80 of 80. Reviews: a10 boundary PASS WITH FINDINGS, a18 supply chain 10 findings, a09 approved each wave. The wave orchestrators ran gates and reviews through direct task calls, so no signed gate records exist.
- 2026-10-28 crash-recovery defects found by the live suite and fixed: the first realm up after a daemon SIGKILL failed with REALM_STOPPING because the startup sweep's force-remove was cut off (fixed in 40684e0: 2 s stop grace, 7 s request bound, 30 s sweep bound); then, on one run in three, CreateSandbox was refused at create.state_dir because the crashed daemon never ran delete and the old state directory was still on disk, racing the gateway's own cleanup (fixed in d2db549: the driver reclaims a stale state or secret directory when libpod has no container of that name and it tracks none live; a live duplicate, a symlink, a socket and an unreadable inspect are still refused). The old v1.0 live bodies in test/integration/podman-gate.test.ts had never run on any host and failed 8 of 8; they were removed in 82895d9 and the Podman gate stays.
- 2026-10-28 phase 9.6 historical notes: the verification entry V93 "PID 1 is realm-helper idle" and the 2026-10-25 acceptance wording for the helper describe a design that was superseded; they stay as dated history. RT-03 reconciliation: the managed runner start uses OpenShell exec through the gateway, the supervisor, and the runtime protocol, not a container-runtime exec route, so the no podman exec decision stands. The OMP-LIVE statements across STATE, ROADMAP, REQUIREMENTS, and docs/integration/omp.md now agree: reinstated 2026-10-25, met live 2026-10-28.
- Open owner decisions after phase 9.6 (none blocks the code; listed in 09.6-VERIFICATION.md): PRD-DRV-01 amendment; A10 F3 (workspace planting), F4 (seccomp rule for new user namespaces), F8 (private-range egress literals), the ptrace_scope refusal follow-up; A18 items 1 and 2 (no recorded provenance for the host supervisor, CLI, gateway, and Podman), 5 (Debian 12 support), and 3, 4, 6 to 10; NOTICE attribution for the vendored seccomp profile; the PD-08 restart refusal; whether older decision records get a note that the realm compute driver replaced OpenShell's Podman driver.
- Phase and step: phase 9.6 complete; the production build (9.1 to 9.6) is closed on feat/realm-v2-0. Nothing is pushed. The ship hold stands: ultrathink-ship, push, PR, merge, and release 0.2.0 are not run. Phases 10 (docs, packaging, release 0.2.0) and 11 (milestone close) are held for the owner. Next: the owner decides whether to lift the hold, and whether autoMerge stays on for the ship.

### Run ut-mvsa36r2-2bd8b291 (gsd-autonomous orchestration, 2026-10-28)

- Tracking: kickoff ran `track complete`: Notion rows exist (8 nodes, 56 steps) and the Task is set to Implementing; Linear failed again on the free-issue limit (B-005), so tracking stays Notion only and partial. The session is marked kicked-off.
- Scope, from repository evidence and not asked (D-701 to D-710, revocable, in 09.7-CONTEXT.md): fix the identified A10 and A18 findings, the open hardening-plan rows and the RT-04 status gap; touched code only; no frozen-contract change; local commits per root cause; continue through phases 10 and 11 up to the ship and the milestone confirmation, and stop there.
- Phase 9.7 (review-finding remediation) inserted after 9.6 and closed: 17 local commits after the baseline def7669 plus documentation and planning commits; record: 09.7-01-SUMMARY.md and 09.7-VERIFICATION.md. Gates at the final code commit b227499: typecheck, lint, check:pack and check:mcp exit 0; `npm test` 1828 tests, 1818 pass, 0 fail, 10 skipped (baseline 1642, 1635, 7); `test:scripts` 109 of 109 (was 80); `check:docs` exit 0 after the planning edits.
- Live proof on the rebuilt image (sha256:9511929b…, built through `npm run build:image`; Podman 5.7.1 with runc): the nine-scenario suite passed 31 of 31, twice, the second time on the final installed build (zero residue); RT-02 probes, daemonless status and a live doctor behaved as specified; the Omp TUI showed active after autostart, moved to error with AGENTOS_CRASH_LOOP within the 10 s health interval after the runner was killed, recovered through the retry command from both entry states, and left the daemon running after Omp quit; a UI-01 measurement was recorded (a bound, not a proof).
- Defects found by the live proof and fixed: rlimit type names in the create body (every create failed closed on the first run on the new stack); the compute driver ignoring SIGTERM while the gateway's stream was open (90 s restarts); the doctor digest sharing the probe timeout; the image verifier reporting every copy failure as a missing file.
- Owner ruling N1 (no restart and no hysteresis for a dead runner, cited in src/daemon/daemon.ts) and the owner's decision of 2026-10-28: RT-04's wording is amended to match it and the requirement is Complete. UI-01 keeps its accepted-limitation status. Decided the same day: lift the ship hold with autoMerge off for this PR; archive the milestone after the PR merges.
- Phase 10: plan 03 executed (HOST-03 complete on a fresh audit: no host configuration names this repository; the Claude Code backups are today's own). Plan 04 (PR to main, merge, release 0.2.0) is held. Phase 11: plan 01 executed up to the confirmation (v1 phases collapsed with nothing lost, a milestone heading added, `roadmap.analyze` lists the 11 phases, `milestone complete v2.0 --dry-run` exits 0, cleanup inventory done; `--confirm` and `--force` not used; the dry run reports `audit: null`).
- Pull request: 6 (https://github.com/swcstudiospace/realm/pull/6), base main, head feat/realm-v2-0, opened on 2026-10-28 by the ship tool's pr step. The owner reviews and merges by hand; `ship.autoMerge` is false in the ultrathink configuration for this PR and is to be re-enabled after the merge. Greptile: round 1 (head d9298c0) 0 of 5, five findings, all confirmed and fixed in 94b401d, 993e294, 1c029bc, 0813010 and c3a65d4; round 2 (head de2ce0d) 4 of 5, one finding, a regression from the round-1 supervisor fix (a doctor run during a pending start held the supervisor), fixed in 17cba3f; round 3 (head 2c401b5) **5 of 5, no comments**, gate "ready to merge"; the ship tool's suggested merge step was not run. CI on 2c401b5 is green. Gates on 2c401b5: typecheck, lint, check:docs, check:pack and check:mcp exit 0; `npm test` 1843 tests, 1833 pass, 0 fail, 10 skipped; `test:scripts` 109 of 109. Live on that build: the nine-scenario suite 31 of 31, zero residue (one earlier full run failed scenario 1's first up with PODMAN_MISSING under host load 50 and did not reproduce; 09.7-VERIFICATION.md, owner decision 14); a second driver was refused with LOCK_CONFLICT while a sandbox ran, which stayed untouched; doctor runs overlapping a pending up left the session active through two health intervals.
- Phase and step: Phase 9.7 complete; phases 10 and 11 executed up to their owner gates; pull request 6 is reviewed (5 of 5) and waits for the owner. Decided by the owner on 2026-10-28: lift the ship hold with autoMerge off for this PR (and the roadmap gate overridden with `--ignore-gsd` for this one ship, because Phase 10's own ship and Phase 11's archive count as incomplete before the merge), archive the milestone after the PR merges, RT-04 amended to ruling N1, UI-01 unchanged. The branch was brought up to date with origin/main by a merge commit (no history rewritten). Next: the owner reviews the five reserved files and merges by hand; then `gsd-tools milestone complete v2.0 --confirm` (irreversible; the dry run reports no v2.0 milestone audit file); then `ship.autoMerge` can be turned back on. Fourteen owner decisions are open in 09.7-VERIFICATION.md (the 13th is that the read-only product spec still says AgentOS crashes restart with backoff; the 14th is the Podman probe's timeout classification). The baseline matrix, the Omp readiness map and the final report with the GO/NO-GO are in `.planning/baseline/`.

### Run ut-mvsx82gc-84c4bbcc (gsd-autonomous orchestration, 2026-10-29)

- Request: review and upgrade the reserved files, complete the outstanding TODOs and milestones, auto-merge to main, and make the application work as expected. Two planner questions were resolved from evidence, not asked: "reserved files" is defined in AGENTS.md (Safety and high-risk paths; rule 1 of the identification ladder), and the explicit instruction to auto-merge supersedes the 2026-10-28 decision "autoMerge off for this PR" and delegates the human review AGENTS.md requires for those paths to this run (recorded in the pull request).
- Tracking: Notion complete for this graph (the Task, 8 nodes, 56 steps); Linear failed again on the free-issue limit (B-005); the graph is registered with the substrate index. The new plan replaced the ship state in the session record, so the ship flow restarts from `assess` and reuses pull request 6.
- Preflight (read only): default branch main (GitHub reports it; the local `origin/HEAD` symref is unset); origin/main unchanged at the v0.1.3 release commit, so the branch is 0 behind; merge commit, squash and rebase are all allowed, auto-merge is off, there is no branch protection and no ruleset; history shows PRs 1 to 4 squash-merged and PR 5 a merge commit; no git hooks, no secret-scanner configuration; the runner's git is 2.43.0. TODO scan (`git grep` for TODO, FIXME, HACK, XXX outside .planning and lockfiles): 0 markers. Unchecked requirements at the start: FS-02 (accepted approximation, owner 2026-10-23), ANDA-01 to 04 (blocked on the engine licence conflict), TOOL-05 (completed in this run), OMP-05 (needs a model call), UI-01 (accepted limitation), PRD-DRV-01 (awaits the owner); the stale unchecked boxes in the v1 plan lists that the roadmap keeps under its details block are cleared by the milestone archive.
- Reserved-file review: four independent lanes (workflows and a release dry run; CI security; licence, NOTICE and release integrity; release scripts and the docs contract), then an adversarial security review of the final workflows, a rehearsal of the release job against a bare remote with five failure injections, and a claim-by-claim check of the changed documentation against the code (78 claims correct; 19 findings, all applied). Ledger, decisions and deferrals: 10-04-RESERVED-FILES.md. Applied: release token isolation and `--ignore-scripts`, a tag-ancestry check on the repair step, per-job Pages permissions with no push trigger, Pages dispatched only when the tip of main is a release commit (Greptile's first round on this change found that the earlier three-arm condition skipped Pages when a release succeeded but its dispatch failed), checksums and a lockfile-verified SBOM as release assets, the changelog omitting `planning` commits, `sync-version.mjs --files`, NOTICE and the Apache-2.0 text, and the contributor docs. Not applied, and why: a provenance attestation (it needs a separate unprivileged build job and cannot run before the first release on main), repository settings and Dependabot (the owner's).
- ACP and TOOL-05: the tool method was `realm/tool`, which ACP v1 reserves (extensions must start with an underscore); it is now `_realm/tool` and `initialize` advertises it. A client then ran `realm mcp` and `realm acp` against the same live sandbox: 67 checks, 0 failed, 16 equality checks. TOOL-05 is complete. Realm answers `session/new` with method not found by design, so a standard ACP host cannot start a session with it.
- Verification on the final tree: typecheck, lint, check:docs, check:pack and check:mcp exit 0; `npm test` 1846 tests, 1836 pass, 0 fail, 10 skipped; `test:scripts` 126 of 126; the nine-scenario live suite 31 of 31 on the installed build of that tree, zero residue. An earlier full run failed 3 tests (one real: the ACP stdio test needed the new capability field, fixed; two timing tests, `bridge-retry` and the `session-execution` child-pid wait, whose windows of 10 s and 5 s expired at host load 63 with agent lanes building in parallel); both passed three times in isolation at loads of 16, 35 and 104 and in the next full run, so the cause is starvation, not logic, and they were not changed.
- Merge decision: a merge commit for pull request 6. The changelog lists `git log --no-merges` subjects; a squash would reduce the 0.2.0 notes to one line and strand the commit SHAs these records cite. AGENTS.md states the rule.
- Pull request 6: Greptile round 5 (head f06bf27) gave 4 of 5 with one P1, a real defect in the new Pages dispatch condition (a rerun after a failed dispatch skipped Pages); fixed in 2b468a7 by dispatching exactly when the tip of main is a release commit, and the next round (head b8de12d) gave 5 of 5 with no comments. Merged through the ship flow on 2026-10-29 as merge commit 550a41f; the release job published v0.2.0 (release commit 84d937c: SHA256SUMS, a CycloneDX SBOM of 51 components, 135 changelog entries, none scoped planning) and the Pages deploy succeeded, which proved the per-job permissions.
- Install and live proof of 0.2.0: the released tarball was installed on the realm account (the compiled output differed from the earlier build only in a comment header) and the production live suite passed 31 of 31. A post-release host-configuration audit found no file naming this repository in any of the five hosts' configuration, and a dead Omp daemon run directory left by the live checks in the realm account was removed.
- The real-host check (the finding of this run): the released 0.2.0 was run with the real hosts in isolated homes. Claude Code 2.1.308 failed to connect ("Server's protocol version is not supported: 2026-07-28"); Grok Build connected. Reading the 2026-07-28 schema and the Anthropic API's tool-schema restriction then found two more defects in the MCP surface (tool results without a content block or resultType, and an exec descriptor with a root oneOf that the API rejects with a 400 that fails the whole request), and both agent surfaces advertised 0.0.0. Pull request 7 (merge commit 2c818c4; Greptile 4 of 5 on the first head with a P1 on the shared probe spawning over a busy daemon, then 5 of 5) fixed these and the Omp attach probe, and the release job published v0.2.1 (release commit 8b3ff55). On the installed 0.2.1 Claude Code connects, Grok Build connects and lists six tools, and the production live suite passes 31 of 31. The MCP finding is recorded with its sources in docs/integration/mcp.md Q6.
- Milestone close: the audit (`milestones/v2.0-MILESTONE-AUDIT.md`) is gaps_found: 76 satisfied, 6 superseded, 8 carried; the carried items cannot be closed by this run (FS-02 accepted approximation; ANDA-01 to 04 live-gated behind the engine licence conflict; OMP-05 needs a model call and its procedure is now written; PRD-DRV-01 awaits the owner; UI-01 an accepted limitation) and were accepted as tech debt under the owner's delegation, as v1.0 was. `milestone complete v2.0 --confirm` archived the roadmap, the requirements, the audit and the 11 phase directories; the roadmap and PROJECT.md were updated by hand as the workflow directs.
- Process notes for the owner: no signed gate records exist for this run; the ship flow's GSD gate (roadmap incomplete) was waived with `--ignore-gsd` for pull requests 6 and 7 under the 2026-10-29 instruction; one docs lane edited the read-only product spec and was reverted; a gsd-verifier lane failed twice at start-up with the larger brief and its record was written by an a15-docs lane instead; two timing tests flaked once under a host load of 63; the ship config's autoMerge flipped unexpectedly once (restored, and left true as the owner's original value); the realm account's older scratch that the phase 11 inventory kept for the owner was not touched.
- Outcome: the milestone-close pull request (pull request 8) was merged through the ship flow with the default squash (be10b1e) after Greptile gave 5 of 5, release 0.2.2 was published and verified, and the local worktree and branch were removed.

## Run ut-mvtfsr2p-f0cc1683 (gsd-autonomous, 2026-10-29)

- Request: complete the outstanding TODOs, phases and milestones, answer whether the Omp plugin creates the sandbox when a session opens and whether files survive an abrupt end, and suggest eight improvements. The gsd-autonomous workflow found no incomplete phase ("All phases complete! Nothing left to do."), so no phase was run; the position, the carried items and the answers were recorded as quick task 261029-g7m.
- Answers: the attach is automatic, is created on the first session and reused by later ones, but Omp's own tools do not run in the sandbox (only `write` and `edit` are gated), and the session directory must be the configured workspace root. Workspace files survive every abrupt end that was run; state inside the sandbox is lost when the daemon restarts. Evidence is in `.planning/quick/261029-g7m-lifecycle-and-persistence-findings/`.
- Verification: baseline gates at main 00e0003 all exit 0 (`npm test` 1872 tests, 1862 passed, 0 failed, 10 skipped). Live runs on the production stack with a scripted model provider, no credentials: attach, the guard in advisory and fail-closed mode, abrupt ends of Omp and of the daemon, a real-SIGKILL test of the write path, a trace of Omp's own write, and an environment check. No source, test, script, workflow or release file was changed.
- Not done, with the reason: no LLM-driven Omp run (needs the owner's provider key), no status change for OMP-05 or any other requirement (the owner's decision), no proposal implemented (selection pending), Linear tracking absent (workspace free-issue limit; Notion rows only).
- Process: the ship flow's GSD gate was waived with `--ignore-gsd` for this documentation change, as for pull requests 6 to 8.

## Run ut-b4b3c3e657-347c8f74 (gsd-autonomous from phase 13, 2026-11-01)

- Request: the planner's rewrite of the user's request (program the GSD phases and TODOs, complete the outstanding milestones, and connect the sandbox to the Omp plugin). Session 01a194ef. The current graph is ut-b4b3c3e657-347c8f74, which replaced ut-b4b3c3e657-c18d1234 for the same session.
- Owner decisions (2026-11-01):
  - Planner Q1: Omp dials the daemon. Q2: when the link is down, host write and edit follow the configured mode. Q3: skip cleanup at milestone close.
  - Phase 12 stays deferred (verification_deferred_gaps; HARN-03 fails on Omp 18.14.2). Phase 16 may start with its dependency on Phase 12 waived. Recorded here as the owner's waiver.
  - Draft PRs approved for integrate/omp-18142 and feat/v3-qr-release. Merge is not approved. autoMerge stays on. Ship `run` and `merge` are not run until the owner says go.
- Planner questions settled without asking: q4 (where the plugin runs) from repository evidence. The daemon's control socket is a local Unix socket (src/daemon/channel.ts; directory mode 0700, socket mode 0600), so the plugin and the daemon share a host. q5 default: the link admits write and edit only. q6 default: a write or edit in flight when the link drops reports an unknown outcome and is not retried. q7 default: the quality bar covers touched code only.
- Kickoff: track complete ran for this graph. Seven Notion node rows exist. Linear is blocked by the workspace free-issue limit (B-005), so no Linear issues exist and tracking is partial. The Notion task Status is set to Implementing, and PR URL, PR #46, Branch and PR State Draft are recorded on that row. `ultrathink-mcp session mark` is not in this CLI version, so the kicked-off and synced marks were skipped (the skill fails open).
- Connection finding (read-only): no reconnect, backoff, or jitter code exists in src/omp/plugin.ts or src/omp/extension.ts. The indicator repaints on attach, on retry, on guarded status reads, and on a bounded poll (STATUS_POLL_MS). Re-attach runs only at attach and through the realm-retry command (plugin.ts lines 31-32 and 164). The live OMPX-05 case passed 1 of 1 against the production daemon with Omp 18.14.2 on 2026-11-01. The owner's root Omp profile does not carry this code until PR #46 merges and the plugin is installed from the merged head.
- Phase 13 evidence on the current code (the gsd-v3 worktree at 069b73b plus the imported records): typecheck, lint, check:docs, check:gates, test:scripts (282 pass), build, check:pack and check:mcp exit 0. npm test under a one-CPU cgroup quota: 2458 tests, 2426 pass, 0 fail, 32 skipped, 153 s; host load 26.4 before and 26.0 after on 8 CPUs. Tarballs: the positive pack passes, and four damaged real tarballs (missing adapter manifest, missing licence, wrong version, missing declared OMP entry) each fail with the named defect. On feat/v3-qr-release the positive passes, and tarballs missing hermes-agent/mcp.snippet.yaml and prime-agent/MCP.md fail with the named file. Export inventory: 697 exports, 0 self-only, 145 test-only seams kept (D-1306). Still open for Phase 13: coverage floors (CI), the mutation workflow dispatch run and actionlint (CI), and the D6 review of .github/workflows/mutation.yml.
- Phase 14 evidence: the ledger's P14 targeted command passes, 124 tests with 0 fail and 0 skipped, including the four real-SIGKILL stages and the control. The full suite is green under the quota run above. Open: live scenario 5 (L6) needs a per-window approval under the live lock. CRASH-04 stays unchecked because startupReapLineFor does not assert the recordsDeleted field.
- Open PRs: #46 feat(omp) (integrate/omp-18142, 22 commits, draft). #47 test(check) (feat/v3-qr-release, 2 commits, draft; it touches the D6 path .github/workflows/mutation.yml). #40 (release job split, awaiting owner review) is unchanged.
- Open decisions: (a) a live-window approval for Phase 14 scenario 5; (b) the Phase 18 decisions D5 (maxSessions and its refusal code, the gateway workspace id, descendant roots, nested projects, the legacy daemon record, the stop signal); (c) whether automatic bounded reconnect with backoff and jitter joins Phase 16 scope; (d) merge go for #46 after review of #47's D6 change.
- Resume point: close Phase 14 (SUMMARY and VERIFICATION, with the live scenario marked human-needed), then run Phase 15 from its plan.

## Run continuation ut-b4b3c3e657-347c8f74 (2026-11-02)

- Correction to the 2026-11-01 kickoff line above: the installed plugin binary has `session mark`. Mark `kicked-off` ran (kickedOff=true, synced=false). The earlier skip came from a stale checkout of the binary.
- Owner answers (2026-11-02): live window approved for scenario 5 (14 L6) alone; merge of #46 approved when CI is green and Greptile is 5 of 5. Nothing else is approved. O3 and every other live step stay unapproved.
- Live window, production scenario 5 (2026-11-02): 1 test, 1 pass, 0 fail, 0 skipped. The staged driver ran, the original driver was restored, the realmlive units are active, zero realmlive containers remain, and the window's test-only artifacts were removed. The first attempt refused at the init step, before any swap: init requires mode 0700 for the state directory. Nothing was changed on the stack.
- Live guard: the production live suite counts only containers with the daemon sandbox label and sandboxes named for the daemon, so foreign containers on this host do not skew it. The refusal rule now covers realm-labelled containers only.
- Phase 14: verification status gaps_found. Items 1 to 6 PASS. The open gap is that the live helper does not assert recordsDeleted (CRASH-04). Closing it needs a helper change and another approved window. CRASH-02's in-chain live presence stays with Phase 17.
- Phase 15: code is on main (84f335b, 4037f84, db2f966, b6eaf27, 01f72f3). Verification is human_needed. Live steps L-A to L-D and the PR D transcripts are unapproved. REQUIREMENTS.md still checks ONB-01, ONB-02 and ONB-03 from the 2026-10-31 notes, which were not re-observed; reconcile them.
- Phase 16 (dependency on Phase 12 waived by the owner). Replanned as four plans: 16-01 (O1), 16-02 (O2), 16-03 (O3, human-needed, not executed), 16-04 (O4 re-attach). Decisions are recorded in 16-CONTEXT under 'Decisions added 2026-11-01'.
  - O1 committed 2e5e6c5: fail-closed keeps bash for the guard, which refuses it with POLICY_DENIED; edit is removed; every host tool change goes through a bounded queue; registered reads carry a digest. Verified: typecheck, lint and the full suite (2483 pass).
  - O2 committed 2af03b6: fake-backed consumer controls and bounded, credential-free evidence. Its live cases are gated on REALM_LIVE_OMP and skip here. Verified: typecheck, lint, and the hermetic helper tests (80 pass).
  - O4 re-attach: equal-jitter backoff (base 1 s, cap 60 s, cap of 8 attempts), FAILED with a catalogue code and a /realm-retry notice, a shutdown that clears timers, and idempotent re-up. Behind REALM_OMP_REATTACH, default off. Verified: the plugin and extension tests pass (85). Not yet committed at the time of writing; the full suite is running.
  - Deviation, owner decision: the control protocol has no version field or handshake, so the spec's handshake and credential requirements are not implemented. The socket's 0700 directory and 0600 socket are the existing auth boundary. This is a BLOCKER for the handshake portion of the spec, and it needs the owner's decision.
- PR #46 (integrate/omp-18142) review loop: the first Greptile score was 3, with one P1 (a refused attach kept forwarding into another project's root) and five other valid findings. Fixed on the PR branch and pushed as 618a579: the daemon reports its pinned root (boundRoot) and the edge keeps a refused client only for the same root; audit reads unparsed lines in one scan and streams the anchor prefix; a created state directory is recorded before its open can fail; the MCP child is killed on failure; and the attach guide describes the rule. Gates on that branch: build, lint and the full suite (2469 tests, 2437 pass, 0 fail, 32 skipped). CI and Greptile must re-run on 618a579 before any merge.
- PR #47 (feat/v3-qr-release, D6 path .github/workflows/mutation.yml) remains a draft. Its pack-smoke evidence now comes from a package packed from its own head 9a2a25b.
- PR #40 (release job split) remains open and separate. Any Phase 13 ci.yml change waits for it.
- Open decisions for the owner:
  - (1) Handshake and protocol version for the connection: accept the socket permissions as the auth boundary and no version handshake (recorded deviation), or add a version field to the control protocol.
  - (2) Re-attach default: stays off until a live validation is recorded.
  - (3) Re-attach per-attempt budget: STARTUP_BUDGET_MS (200 s), or shorter.
  - (4) Refused attach with an unreadable status refuses host bash (the conservative default from O1).
  - (5) Retry while an attach is in flight is refused with a message, not raced.
  - (6) Phase 18 decisions D5, when Phase 18 is reached.
- Follow-ups recorded, not blocking: the anchor check's LEAF and NODE prefix constants are duplicated from src/audit/anchor.ts (an equivalence test guards them); the --anchor path still reads the file a second time; the audit docs for the fail-closed bash rule need the O1 wording.
- Merge of #46 is blocked until CI passes on 618a579 and Greptile reaches 5 of 5 with no open comments. Then: mark the PR ready, set ship.mergeMethod to merge at merge time, and run the ship flow's merge. The release job then publishes.
- Resume point: finish O4's commit and merge the PR branch into this run branch (its fixes overlap extension.ts), rerun the gates, then Phase 16 closeout records. Then Phase 17.
- Update (same day): O4 committed as 984d758. The PR 46 review fixes were merged into this run branch as 4b9cebb, and the merged tree passes its full suite (2521 tests, 2488 pass, 0 fail, 33 skipped). Phase 16 closeout records committed as b4ecd9a: verification human_needed, O3 not run, and the ROADMAP Plans line now lists four plans. The one-line roadmap change is the only ROADMAP edit.
- PR 46 head 618a579: CI is green on both Node legs, the audit and the docs build. The Greptile re-review is still pending at the time of writing, so the merge gate is not yet met. Once Greptile reports 5 of 5 with no open comments, the next steps are: mark the PR ready, set ship.mergeMethod to merge, and run the ship merge.
- Still open for the owner: (1) the handshake and protocol version question (see above); (2) whether to approve the O3 live window for production OMPX-05 acceptance on the merged tree; (3) the re-attach per-attempt budget and default (see above).
- Next in roadmap order: Phase 17 (observability and tamper-evident audit). Its plan carries the retired overlay, so it needs a replan before execution, as Phase 15 and 16 did.
- Merged and released (2026-11-02): PR 46 merged to main as 63bbc21 with the ship CLI's merge (method merge). Release v0.3.27 published from the release commit 6215cb4. CI on 63bbc21 passed on both Node legs, the audit and the docs build. The tracked Notion row is Merged.
- Plugin install (2026-11-02): the root Omp profile links agent-realm@0.3.27 from a clean checkout of the released head. Linked by the documented omp plugin install; nothing started. Realm is not running for the root account yet, so the sandbox cannot show active from the root profile.
- Root stack, owner decision: held by the owner on 2026-11-02. The root account's Realm config does not validate under the merged code, realm status cannot resolve its state directory, root Podman is 4.9.3, and the gateway and compute-driver units exist only for the realmlive account. Only the plugin link was added to the root profile; nothing else changed on the root account.
- Phase 17 replanned (2026-11-02): five plans with frontmatter. Wave 1: 17-01 audit chain completion (OBS-01), 17-02 daemon log events and crash path (OBS-02), 17-03 live assertions written but not run (U6 code). Wave 2: 17-04 docs. Wave 3: 17-05 U6 live, human-needed, not executed. Much of Phase 17 is already on main: the chain and verify flags, the JSON startup lines, the single-scan report, the streamed anchor check, the metrics registry, and the OBS-04 gateway codes.
- Phase 17 open questions for the owner: (1) 17-02 is blocked until the owner rules on whether request and lifecycle lines go to requests.log, as they do now, or to daemon.log as D-1704 names; (2) verifier names and JSON fields differ from research 3.1, and the plans keep the implemented names; (3) a crash has no generic catalogue code, so the plan uses SCHEMA_INVALID as the fallback, which needs the owner's confirmation; (4) audit.head is a research element, and 17-02 T4 may be dropped.
- Parent follow-ups: REQUIREMENTS.md traceability rows for the chain and verify, and the ROADMAP Phase 17 recovery note, are now stale. The branch is one release commit behind origin/main, so merge origin/main before any Phase 17 pull request.
- Owner decisions (2026-11-02): (1) the connection's auth boundary is the socket permissions (0700 directory, 0600 socket), with no version handshake. This is an accepted deviation from the spec's version and credential requirements, recorded in 16-VERIFICATION. (2) The O3 live window (production OMPX-05 acceptance) is held and will be batched with the Phase 17 and 18 live steps. Re-attach stays off until its live validation is recorded.
- Phase 17 wave 1 (2026-11-02): five commits on gsd/v3: 1fa6c98 (linear NAME=value redaction), 334c1ad (shared audit hashing), 2640681 (fail-closed oversize and over-bound tests), 1829d4f (daemon events), 6ae7530 (live assertions, not run). D-1704 ratified in 025175b. Full suite 2534 tests, 2501 pass, 0 fail, 33 skipped.
- Found and fixed: the NAME=value redaction pattern backtracked quadratically (a 100 KB name run took about 30 s). The audit admission line runs before every tool call, so a long identifier-like path stalled the daemon. A 4 MiB name run now redacts in about 0.2 s (1fa6c98).
- Incident: a wave 1 unit's misrouted edit left a broken src/audit/anchor.ts in the owner's checkout. That file was restored from HEAD with a targeted checkout. The owner's WIP in src/audit/log.ts and src/runtime/config.ts was not touched. Subagents now use absolute paths only.
- Open owner decisions after the review: (a) the audit.head scan is synchronous and delays requests for its duration; bound it or accept it. (b) An unreadable audit file gives no head line and no diagnostic. (c) A crash stack is not logged, by the privacy rule. (d) audit.head covers only the daemon's own session file, not other audit files; documented as a gap in runtime-decision.md.
- Phase 17 wave 2 (docs, 17-04) written; the docs gate is pending. Wave 3 (17-05, U6 live) is held for the owner's batched live window.
- Owner rulings (2026-11-02): O-a, the audit.head read is tail-only (4eba167); O-b, audit.unreadable at warn (4eba167); O-c, the crash stack is accepted as lost; O-d, audit.head covers the daemon's own session file, documented; O-e, D-1701 ratified and amended for the driver probe (cc40af9). D-1704 is amended for the tail head and the new warn event. Docs in 6902860.
- Phase 17 code, committed: a044d12 (daemon entry records through the rotating daemon.log sink, which closes O-f), 757a6b2 (refusals for unrecognized control lines), 4eba167 (tail-only head), 652919a (startup reap helper asserts recordsDeleted). Verification aac96a6 is human_needed, with an addendum. Traceability in c5ebfcb. Full suite 2537 tests, 2504 pass, 0 fail, 33 skipped.
- Phase 17 still open: O-g (the up correlation id is on no audit line) and O-h (the plan's audit.head T4 question; the owner's O-a ruling kept the head, so this is effectively settled and needs an explicit ruling). The live batch 17-05 (scenarios 5, 6, 10 and S17-b) is held.
- Owner decisions still pending: the live batch window (Phase 14 scenario 5 for CRASH-04; Phase 15 L-A to L-D; Phase 16 O3; Phase 17 scenarios 5, 6, 10 and S17-b; the Phase 18 two-project scenario, after Phase 17 plan 05); the root Realm stack; the push and PR plan for gsd/v3 (phases 14 to 17 are not on origin); Phase 13 PR #47 and PR #40.
- Owner answer (2026-11-02), Phase 18 question on the audit.head scope, verbatim: "Per-session heads (the plan as written)". This amends Phase 17 ruling O-d (the daemon's own file only) for each session's audit file. Phase 18's D5 decisions are authorized by the milestone (MILESTONE-CONTEXT D5); the other Phase 18 contract rulings are engineering decisions recorded in plan 01, not owner rulings.
- [pstack 2026-12-01 autonomous v11.0] §4 gate: §4a unavailable (src/pstack/ absent in tree, no background-host mechanism) -> outcome skipped, legacy discuss-plan-execute loop unchanged; no handle started, resume re-enters via §4b.
- Autonomous v11.0 run (2026-12-01, branch feat/stage-70-desktop-image fd173ef): triaged 49 incomplete phases (phase 12 skipped, deferred-gaps). Re-verified 27 stale phases hermetically, 30 VERIFICATION records filed (17,19-21,22,23-26,27-29,30-35,36,37-39,40,41,42,43,44 + 56/57 hermetic confirms + 58 closure confirm); all scoped suites green, lint + check:docs green. Gaps: 58 recorder-cause closed per 2026-11-27 deciding rerun; 56/57 live-blocked. Phase 60 hermetic slice done (Units 1-3+5; Unit 4 live blocked; SUMMARY+VERIFICATION written). Phase 70: G1 wired + green, G2 rule closed, G4 WS3 spec written, G3 filed, image tests 14/14; G5 live-host plan + live build/receipt pending. Machine flags untouched (phase_complete flips belong to the verifiers' flow). Live windows (56/57/61/63/71/73), owner live-host access (G5), and Linear/Notion/Grok/Kimi credentials remain the blockers; 61-66 planners dispatched.
- Autonomous v11.0 run CLOSED hermetic (2026-12-01): build clean, full lint clean, check:docs + all check:gates green (module-size ceiling daemon.ts=1012 stated; export-usage 0 failing/0 stale after G1 wired real callers and quota seams allowlisted). 30 re-verification records + 60/61/62/63/64/65/66 SUMMARY+VERIFICATION filed; phase 70 G1/G2/G4 closed + G3 filed + image tests 14/14. Delivered as commits: none pushed (all work uncommitted on feat/stage-70-desktop-image; human merges only). Blocked on owner: G5 live-host plan + all live windows (56/57 dirty+attribution, 61 legs, 63 drills, 64-U7, 66-live, legacy 19/31/35/38/42/43/44 live parts), recovery-drill.yml human review, sibling-adoption reviewer, Linear/Notion credentials for tracker sync. P9 (70-tail + 71-76) stays open behind the live lock.
- Live windows executed 2026-12-01 (owner-approved live host; realmlive login shells, live tree 7517be6, flock discipline; foreign realmdev/realm stacks untouched): 57 carried (residual reproduced cold+warm, z57-20261201); quota-live PASS (phase 62 COMPLETE, quota-live-62-20261201); 66-live PASS largestVerifiedN 1024 (phase 66 COMPLETE, phase66-live-20261201); 56 dirty reproduced but NO causeCode (STOP-05 carried, z56-20261201); 61 legs pass cold p50 5051/p95 7792 + warm p50 581/p95 710 with baseline.json + dated receipt (U6 owner acceptance pending); 63 run-2 GREEN (covered+synthetic, receipts stage63-20261201; run-1 blocked on dist/holder version skew — fail-closed; 2 owner flags raised); 70-image split (screenshot PASS with dated receipt phase70-20261201; build BLOCKED on ca-certificates downgrade, needs WS2 Dockerfile decision + repin). Deferred: 64-U7 (needs correlation merge onto live line). P9 stays open.
- Autonomous v11.0 run FINAL hermetic state (2026-12-01, corrected ceiling): module-size ceiling daemon.ts=1055 (stated; U2's route + gate threading grew it past 1012); export-usage 0 failing/0 stale (7 wired-caller entries removed incl. G1's refuseAttach/desktopState/DESKTOP_PROOF_IMAGE + U2's six; 11 transport seams + 2 quota seams allowlisted with reason); build clean; full lint clean; check:docs + all check:gates green. Phase 71: U1 contract + A10 CO-SIGN recorded, U2 allow path + U3 refusal pins + pins part-2 implemented and hermetic-green (channel brace + RT-06 pin + CheckId pins fixed at verify time), U4 matrix verified as-is + Dockerfile amendment comment, U5 live attach DEFERRED behind merge+deploy (live stack predates the route). Phase 70 repinned: allow-downgrades 2-line fix, two builds byte-identical (digest ad627b49…), no JSON change (manifest bef56b20 holds), screenshot re-receipted. Phase 62 + 66 COMPLETE (live-proven). P9 open: 71-U5, 72-76, owner items (WS2 Dockerfile decision already taken as allow-downgrades; remaining: 61-U6 acceptance, 63 second scheduled run, recovery-drill.yml review, sibling reviewer, tracker credentials, ship gate).
- Phase 71 hermetic-complete (2026-12-01): U1 contract + A10 CO-SIGN (all six claims) recorded in threat-model X15-O2 row + header; U2 allow path (desktop-transport.ts, daemon route, receipt script) + U3 refusal/audit pins implemented; U4 gate matrix verified as-is + Dockerfile admission comment; 11 pin tests added; verify-time fixes (channel brace, RT-06 + CheckId pins, test-only lint patterns) all green — build clean, scoped suites pass (attach 15, channel 39+35, daemon 112, doctor/e2e sets). U5 live attach DEFERRED behind merge+deploy. Remaining for P9: 71-U5, 72-76, 61-U6 acceptance, 63 second scheduled run, recovery-drill.yml review, sibling reviewer, tracker credentials, ship gate.
- Branch pushed 2026-12-01 (owner-authorized 'merge it is'): origin/feat/stage-70-desktop-image at 11ae91b (2 commits: feat(desktop) 1851eec + docs(planning) 11ae91b; fast-forward, no force). NOT opened: PR into main (human opens; ship flow decides merge method; breaking-change guard runs on the PR — no '!' markers in subjects, nothing breaking). NOT merged (human merges only; never gh pr merge by agent). After merge + live-tree deploy: resume 64-U7, 71-U5, 72-76. Run63b second drill dispatched; P9 + tracker mirrors still open.

- Autonomous 2026-12-01 session (dual-host program continuation): kickoff q1-q4 persisted into sessions/01a23156-…xml (validated host identity, rootless container, fail-closed fast, existing trackers). Graph ut-0fecf98e5e executed in 4 waves (n1 dual-host-requirements.md, n3 startup-options.md (C opt-in layered), n5 ambiguities.md (q1-q4 CLOSED), n2 decomposition.md (U1-U7), n4 verification.md, n6 risks.md, n7 execution-plan.md). Waves 2-6 code landed in commits 94dabed (U5 validate/redact, 16 tests), dc1a5a9 (U1 host-context gate, 9 tests), db0f919 (U2 lifecycle+U3 dormant, 32 tests), ebdb82a (U4 Autonogrammer session, 14 tests), 0e01c6d (U6 status, 10 tests), e21e996 (Wave 6 review suite, 12 cases; 96/96 green overall), 71e9baa (export-usage allowlist +8 seams/-2 stale), a12cef4 (Phase 72 Input path, 7 tests), 86959b6 (Phase 73 Autonogrammer interface, 16 tests). Corrections via corrective units: redact lint (sink), empty-options TypeError, audit spread exactOptionalPropertyTypes, TS readonly push, 16 literal-comparison lint sites. PR #285: PR body breaking-declaration fixed ([x] -> [ ]), Verify red case fixed (doctor desktop-last contract, 4 test files), Run63c 63-VERIFICATION.md committed. Phase 70 G5 + Phase 71 U5 live runs remain gated on merge + live-tree deploy.

## v19.0 kickoff — Multi-agent Realm fabric (2026-12-28)

- Commissioned by the owner on 2026-12-28: several Agents, Bots and Super Intelligences connect to the Dedicated
  Server; a project folder becomes one Realm shared through delta threads (worktrees); concurrent file edits are
  reconciled by the Realm Continuum and announced by live session steering (never rejected); isolation gains a
  `standard` tier (host-wide, air-gapped, Substrate MCP as the only door) beside `workspace`; sandboxes run as
  Kata guests scheduled by Nomad inside the HashiCorp suite; a public MCP gateway at realm.swcstudio.space/mcp
  hands bots their scoped credentials.
- Milestone v19.0 added to `.planning/ROADMAP.md` with phases 119-125 (unchecked) and FAB-01..FAB-20 in
  `.planning/REQUIREMENTS.md`; each phase carries a PRD file under `.planning/phases/<N>-<slug>/<N>-PRD.md`.
  v18.0 stays as recorded (owner-held, audit DRAFT) and is not re-opened or completed by this kickoff.
- No phase is claimed complete and no deploy is claimed; the first build slice is Phase 121
  (`src/continuum/reconcile.ts`, pure reconciliation core) on branch `feat/realm-fabric-v19`.

## v19.0 execution — phases 119-125 (2027-01-01)

- Realm outage fixed and live: the stale source-checkout daemon holding the daemon lock was removed, the
  systemd crash-loop (LOCK_CONFLICT, 6600+ restarts) stopped, and the daemon/driver/CLI were pointed at one
  consistent 0.18.74 release. Root cause of `realm up` failing `OPENSHELL_START_FAILED`: the sandbox seccomp
  profile introduced by the socket-family narrowing left `socketcall` unnamed by any rule; crun 1.21/libseccomp
  rejects that profile (`seccomp_rule_add_array: File exists`). Fixed by an explicit `socketcall` EPERM deny rule
  (PR #509, merged on green CI), verified live: `realm up` active, container running, `realm doctor` no failures.
- Phases 119-124 implemented hermetically with tests and wired into status/doctor/CLI/daemon/compose; Phase 125
  assets (`deploy/hashicorp/`) and the fail-closed `hashicorp-suite` doctor item landed and tested.
- HITL decision cards (substrate-precedent defaults, `.gsd/runs` run `run-20270101T093000Z-v19fabr`):
  `bebe7ec961c4f427` gateway public exposure owner-gated; `b8f478b6ccfe7345` HashiCorp live deploy assets-only;
  `ebf4bcfa051811ae` standard tier falls back to workspaceRoots; `b5ec5aadf839de63` merge on green CI skipping
  Muse review; `b48f2f0b9158fcc7` shared threads worktree-bound only.
- Owed at that point (superseded 2027-01-02: live proof, public DNS/TLS and gateway E2E completed; see below):
  FAB-19 dated live multi-agent proof on the Dedicated Server (owner-approved deploy gate; the host initially
  lacked Consul/Vault/Terraform/Packer and realm.swcstudio.space did not resolve then). At that point v19.0
  was NOT marked complete or archived; `.planning/v19.0-MILESTONE-AUDIT.md` records the status.

## v19.0 live proof — Dedicated Server (2027-01-02)

- HashiCorp suite deployed from the checked-in assets on the Dedicated Server: pinned Nomad 1.9.4
  (dc1, mTLS + ACL), Consul 1.20.1 (ACL bootstrapped) and Vault 1.18.3 (initialized/unsealed) on
  loopback; Terraform 1.10.5 and Packer 1.11.2 present. `install.sh --plan` exit 0; owner-approved
  applies created six Terraform resources, registered the Consul service and re-ran idempotently
  (no Terraform changes); all five Vault credential paths seeded and verified; gateway Nomad job
  running and `GET /healthz` 200. Local `realm doctor --fix --dry-run` with suite env reported
  `hashicorp-suite: pass` and `isolation: pass` (no fixes applied).
- FAB-19 live multi-agent proof executed 2027-01-02 through the `realm.swcstudio.space` Nginx
  HTTPS vhost: agent A over SSH (`realm ssh-session`, host `muse-ssh`) and agent B via the public
  gateway bot wrote `doc.md` through Realm on the `nomad-kata` backend with real Kata guests;
  the reconciled file contains both codeblocks, the continuum ledger recorded one `reconcile`
  notice, the other session observed the Substrate live-steering directive, and the gateway
  Ed25519 binding receipt verified at the receipt seam (`realm-binding-receipt` 1.1 accepted).
- Live fixes discovered and applied: Nomad Docker plugin `kata-runtime` + bind volumes; guest job
  Docker `network_mode = "none"` without a task-group network block (Nomad 1.9.4 hook workaround);
  `src/runtime/nomad-guest-record.ts` guest allocation identity wired into `nomad-kata` and
  `receipt-authority`; tests 18/18 pass.
- Dated evidence is kept outside the repository in the deployment evidence record
  (`v19-live-2027-01-02/evidence`). The public DNS record and trusted TLS certificate were
  subsequently configured outside the checked-in assets and the public gateway E2E verified (see
  next section). Remaining open: configure capability-token host attach for production public
  gateway exposure under `capabilityTokens.mode=enforce`; Vault auto-unseal remains unset. Proof
  policy used `capabilityTokens.mode=off` and a loopback Substrate handle bridge;
  cross-worktree propagation is not implemented. `.planning/v19.0-MILESTONE-AUDIT.md` updated;
  milestone not archived here.

## v19.0 public DNS, TLS and gateway proof — Dedicated Server (2027-01-02)

- Public DNS: Cloudflare authoritative nameservers `kanye.ns.cloudflare.com` and
  `laila.ns.cloudflare.com` answer `realm.swcstudio.space A 69.30.247.163`; `1.1.1.1` and
  `8.8.8.8` resolve the same record. At initial verification time `9.9.9.9` and the host's
  local split-DNS systemd-resolved stub still served the earlier negative cache; the public
  record itself was correct, and the local resolver loop was fixed and verified later that day
  (see next section).
- Public TLS: Let's Encrypt certificate issued with `certbot certonly --webroot` for
  `realm.swcstudio.space` (`CN=realm.swcstudio.space`, issuer `Let's Encrypt YE1`, expires
  `2027-04-02`, SAN `DNS:realm.swcstudio.space`). The Nginx vhost
  `/etc/nginx/sites-available/realm.swcstudio.space.conf` uses
  `/etc/letsencrypt/live/realm.swcstudio.space/{fullchain,privkey}.pem`; origin chain
  verification passes (`Verify return code: 0 (ok)`) and the Cloudflare edge serves its
  universal certificate (`CN=swcstudio.space`, SAN `*.swcstudio.space`). `GET /healthz` returns
  200 `{"ok":true}` through origin `69.30.247.163` and Cloudflare edge IPs `104.21.58.224` /
  `172.67.209.85`.
- Public MCP gateway E2E: 18/18 checks passed over the Cloudflare edge and origin with system
  trust: missing/invalid bearer 401 `POLICY_DENIED` (`Unauthorized`) with no tool leak; unknown
  session 404; public `initialize` over the Cloudflare edge returned protocol `2025-11-25` and
  serverInfo `agent-realm 0.18.76` with binding receipt digest
  `8459ad392487bcb642fe5162130615873f1442a858c4b1afb40c40556cb7e73c` (`mcp-gateway`) accepted
  at the receipt seam (`realm-binding-receipt` 1.1); `tools/list` returned 19 tools;
  `tools/call` status/write/read succeeded with `public-e2e-20270102-1798860898.md` sha256
  `f20efc686e61051ad185f7fe3171dec030606d0c64577754d19d3e33ef5b0a3f`; workspace scoping refusals
  returned `POLICY_DENIED` with no forbidden daemon audit change; a 160-request concurrent burst
  produced `{"200":122,"429":38}` with `gateway.rate.refuse` audit lines and 2 req/s refill;
  required gateway audit events were present without token, `Bearer`, receipt signature/digest
  or `checksDigest` leakage.
- Date/time: public DNS/TLS were added after the 02:59Z FAB-19 proof; certificate issuance and
  public E2E completed at 03:35Z on 2027-01-02. Evidence outside the repository:
  `v19-live-2027-01-02/evidence/public-e2e-20270102/SUMMARY.md`, `result.json` and raw response
  files, appended to `LIVE-PROOF-RESULT.md`; script `public-e2e.py`.
- Remaining limits: proof policy `capabilityTokens.mode=off` + `allowUnrestrictedUnixSockets=true`;
  gateway default client host-attach still missing for default `enforce`; loopback Substrate
  handle bridge; cross-worktree propagation not implemented; Packer build and live
  Boundary/Waypoint checks absent; Vault has no auto-unseal; DNS/TLS/Nginx/firewall and the
  host-local DNS guard are owner-managed outside the checked-in assets, with permanent
  local DNS cleanup in the Tailscale admin change.

## v19.0 local DNS fix — Dedicated Server (2027-01-02)

- Root cause: Tailscale's admin search domain `swcstudio.space`, with no Tailscale global
  nameserver configured, appeared as a `tailscale0` routing/search domain in
  systemd-resolved; local `*.swcstudio.space` queries looped through `100.100.100.100` and
  returned SERVFAIL while the public Cloudflare record itself resolved correctly.
- Fix (host-local, outside the repository): removed `swcstudio.space` from the `tailscale0`
  routing domains (preserving `hedgehog-mooneye.ts.net` and Tailscale reverse/`~ts.net`
  routes); installed `/usr/local/sbin/realm-tailscale-dns-fix.sh` and
  `/etc/systemd/system/realm-local-dns-fix.{service,timer}` (enabled, every 5s) so Tailscale
  updates cannot reintroduce the loop. Permanent upstream cleanup: remove `swcstudio.space`
  from Tailscale admin Search Domains or set a global nameserver.
- Verified 2027-01-02 14:42Z: timer enabled/active and oneshot `Result=success` exit 0;
  `resolvectl domain tailscale0` has zero `swcstudio.space` entries; local `getent` and
  `dig @127.0.0.53` resolve `realm.swcstudio.space` to `69.30.247.163`; local `curl` without
  `--resolve`/DoH returns `/healthz` HTTP 200 (`ssl_verify=0`, `remote_ip=69.30.247.163`),
  HTTP port 80 301 to HTTPS and unauthenticated `/mcp` 401 `POLICY_DENIED`; MagicDNS
  FQDNs/short names (`baremetal-jxyc`, `vps`) resolve; an emulated Tailscale re-add was
  removed by the timer within 8s. Evidence:
  `v19-live-2027-01-02/evidence/local-dns-fix-20270102/verify-now.txt` and `README.md`,
  appended to `LIVE-PROOF-RESULT.md`. No repository changes were needed for the fix.
