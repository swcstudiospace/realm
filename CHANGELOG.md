# Changelog

This changelog follows Keep a Changelog 1.1.0, and the project follows Semantic Versioning. The release line rule is described in AGENTS.md under Versioning and release.

## [Unreleased]

## [0.18.80] - 2027-01-02

### Documentation
- docs(v19.0): record local DNS fix verification (1b306925)

## [0.18.79] - 2027-01-02

### Documentation
- docs(v19.0): record public DNS, TLS and gateway proof results (bfa78fb7)

## [0.18.78] - 2027-01-02

### Fixed
- fix(nomad-kata): live-verify guest identity, network mode and suite assets (4106c765)

## [0.18.77] - 2027-01-02

### Fixed
- fix(hashicorp): make suite deployment assets live-ready and probe mTLS with gateway config (715b1f93)

## [0.18.76] - 2027-01-01

### Added
- feat(fabric): land v19.0 multi-agent Realm fabric phases 119-125 (hermetic) (68589ed6)

### Fixed
- fix: align v19 policy defaults, status typing and quality gates with existing tests (d0784afd)
- fix: repair steering payload typing and thread test narrowing (68083abd)

### Maintenance
- test: trust the loopback test certificate instead of disabling TLS verification (198b1528)
- test: narrow optional-chained test assertions for the strict gate (f637bc47)

## [0.18.75] - 2027-01-01

### Fixed
- fix(runtime): deny socketcall explicitly so crun loads the sandbox seccomp profile (eb03465f)

### Maintenance
- test(runtime): avoid a non-null assertion in the seccomp profile test (ba439258)

## [0.18.74] - 2027-01-01

### Added
- feat(session): mirror Realm graph transitions into the continuum kernel (Wave 5 strangler adapter) (aedbf8af)

### Fixed
- fix: make main pass again after #487 (#505) (bd58027d)
- fix(test): migrate fast-check imports and runner to the v5 API (8260b610)
- fix(confinement): key the terminal filter on the caller ABI (b15f8577)
- fix(confinement): refuse terminal input injection in every confined process (8d2cd8c9)
- fix(confinement): grant terminal ioctls on the exact /dev/tty file (DEV kind) (e4346b6d)
- fix(confinement): grant terminal ioctls on the exact /dev/tty file (DEV kind) (9e0e5885)

### Maintenance
- chore(review): pin REVIEWER_REF to cf1de382 - Candidate B (quiet-round stop) driver (9e61eace)
- chore(ci): bump muse-review REVIEWER_REF to aa65293c (a9e873e3)
- build(deps): bump ajv from 8.20.0 to 8.21.0 (e0fc9a04)
- build(deps-dev): bump fast-check from 4.11.0 to 5.0.1 (e34310b2)
- build(deps-dev): bump typescript-eslint (772dce54)
- chore(worktree-consolidation): preserve sitedeps working tree (owner directive 2026-12-25) (5bceb6b6)
- chore(worktree-consolidation): preserve agent-realm working tree (owner directive 2026-12-25) (48bd18f1)
- build(deps): move the docs site to a patched Vite (a2d1ab7d)

## [0.18.73] - 2026-12-29

### Changed
- ship: address muse review findings (round 1) (34d95bba)
- ship: address muse review findings (round 1) (e0a8f39d)

### Fixed
- fix: repair a trimmed entry only for a value Realm wrote, and probe the root in the anchor walk (5950058d)
- fix: replace the automatic fix commits with the two parts that hold (e5ef3a65)
- fix: give each grant a distinct path prefix, and keep the first failure of an install (a580a742)
- fix: one workspace for a bind-mounted alias, and repair a trimmed host entry (946a37b4)

## [0.18.72] - 2026-12-29

### Added
- feat(continuum): v19.0 multi-agent Realm fabric milestone and delta-thread reconciliation core (#494) (b7bf8ac5)
- feat(continuum): add the phase ledger and node API, and mirror it to the estate continuum (fab2f6d8)
- feat(continuum): mirror graph transitions into the estate continuum with an out-of-process sender (a13ce9c6)
- feat(grants): directory grants for cross-repo work (Realm for AI Surfaces) (006051dc)

### Changed
- refactor(directory-grants): keep the active and narrowing helpers module-private (64b34bfb)
- ship: address muse review findings (round 1) (4738fec5)
- ship: address muse review findings (round 1) (477d7fa9)
- ship: address muse review findings (round 1) (7b71e86b)
- ship: address muse review findings (round 1) (129857a0)
- ship: address muse review findings (round 1) (caa52191)
- ship: address muse review findings (round 1) (2125cc23)
- ship: address muse review findings (round 1) (a6a9b02a)
- ship: address muse review findings (round 1) (140861d7)
- ship: address muse review findings (round 1) (5ebd2265)
- ship: address muse review findings (round 1) (e124c0a6)
- ship: address muse review findings (round 1) (31e33cf4)
- ship: address muse review findings (round 1) (abb08fa3)
- ship: address muse review findings (round 1) (b56c3d50)
- ship: address muse review findings (round 1) (de1b95c2)
- ship: address muse review findings (round 1) (f1e5a6f4)

### Fixed
- fix: do not take a test named after another file for an empty test file (db698b64)
- fix: ask the lease again before data plane admission, and drop two stale export allowlist entries (9758aa29)
- fix: bound session lock waits by the handler time, show a grant left on disk, audit the reviewer CLI lockfile (fb553570)
- fix: let a failed revocation be retried, and audit a grant TTL above the ceiling (fded1dee)
- fix: keep a revocation in memory when its write fails part way, and require the audit protocol off AF_NETLINK (2cfa14dc)
- fix: bound the memory held by rollback pre-images and the capability limiter (8775d1f7)
- fix(rollback): capture no pre-image for a write through a directory grant (b0956b00)
- fix: hold members during a crew handoff and close four smaller gaps (d4553ac2)
- fix(confinement): make a directory granted in both scopes read-only (feafabe7)
- fix(directory-grants): keep grants out of the workspace and the private roots (8005d43f)
- fix(ci): take the review CLI from the default branch, refuse impossible waiver dates and read the heartbeat first (33e1632b)
- fix: close the review findings on directory grants, daemon, leases, stores and CI gates (8ea68b54)
- fix(doctor): dial an IP gateway without a server name (c01138c8)
- fix(capability): revoke earlier tokens on a signed re-attach, take CI's review CLI from the base branch (bb3fa684)
- fix(ci): build before type-checking the scripts that import dist (83dcce13)
- fix(daemon)!: serve large reads, survive a reset's down and retire session grants (c325f84d)
- fix(cli): refuse a reset whose host has no live binding; fix audit proof selection (7de11f3b)
- fix: keep events, quotas and disk budgets correct under rotation and errors (9792057e)
- fix(rollback): keep rollback usable after dry runs and never lose older states (a25cb2c7)
- fix(doctor): stop false heal and multi-stack failures and contain bad inputs (b92e72fa)
- fix(hosts): correct retry flags, lease replay, subagent presence and link loss (aa77dad5)
- fix(host): keep muse-ssh installs confined and make upgrades recoverable (742f5870)
- fix(lifecycle): close hydration, stop, refresh and orphan cleanup races (8271dfd6)
- fix(grants): keep missing state-dir ancestors at the default mode (6c87a328)
- fix(continuum): require TLS off loopback and drop stale event log references (058555ae)
- fix(audit): take a lock over only when its owner is gone (bb6b2d2e)
- fix(runtime): treat an unreadable policy document as broader egress and keep the rootful socket path (f2775caa)
- fix(audit): publish the append lock whole and take it over only from a dead owner (10ee655b)
- fix(continuum): use TLS for any database host that is not loopback (70c23008)
- fix(runtime): remove a sandbox outside the ceiling and recover from partial deletes and unreadable policy documents (a0756464)
- fix(daemon): settle anchors and locks on a failed start and classify a malformed registry (d17b37e3)
- fix(tools): recheck the lease on each replayed rollback step and refuse git pathspec magic in a scoped phase (1e53305e)
- fix(continuum): refuse a file or dangling link where the graph directory belongs (12b09297)
- fix(grants): enforce the owner terminal gate in the daemon and apply the effective grant scope in dispatch (a99cf25d)
- fix(continuum): harden the publisher and its test fake, and say which receipt refs resolve (c88676de)
- fix(daemon)!: per-session locking, single-owner state directory and durable recovery (e373a8ee)
- fix(tools)!: bound file operations and apply scope, lease and audit invariants consistently (bb355502)
- fix(runtime)!: enforce sandbox egress lifetime, narrow socket families and harden driver recovery (3f361a9c)
- fix(capability): keep one verified session per client instance (c031a21b)
- fix(ci): count only real empty test files, pin the site's Vite to a patched line and stop auto-bumping the privileged review CLI (c7308167)
- fix(continuum): replace ledger snapshots in one statement and match every transition column (118a9263)
- fix(continuum): name the password variable and explain a takeover collision (b7ed1f63)
- fix(continuum): keep history and lock safe in the realm sender (94ee7740)
- fix(continuum): restore the verified sender and escape NUL in SQL literals (16b607ba)
- fix(confinement): probe the Landlock unix CONNECT right instead of inferring it from the ABI (462be624)

### Documentation
- docs(clean-room): say a crashed daemon's room is removed at the next start (95107a84)

### Maintenance
- ci: waive the daemon ceilings the directory-grant methods raise (88a94a6a)
- test(tools): cover grant-route phase scope and git pathspec stripping (a42a3f98)
- test(tools): cover the phase scope over git pathspecs under a grant (05586b95)
- test(tools): cover the phase scope's open operations and failure paths (f7d8d740)
- ci: address the remaining review finding and correct the reviewer lockfile comment (dd5b780f)
- ci: report unfixable docs-site advisories as a warning (5cc18124)
- ci: enforce gates, run the containment suite on Podman 5 and type-check scripts (379e83ab)

## [0.18.71] - 2026-12-29

### Added
- feat(substrate): report a tool.receipt per finished call, opt-in (4d46531f)

### Fixed
- fix(substrate): bound the receipt sink's close; say which calls are reported (decae3db)
- fix(substrate): give each receipt its own call id; cover the failure and close paths (9c5e585e)
- fix(substrate): document the exported canonical form, drop needless optional chains in the receipt test (07945202)

### Maintenance
- test(substrate): the handle's receipt carries the correlation id as its call id prefix (6abaf157)

## [0.18.70] - 2026-12-29

### Changed
- ship: address muse review findings (round 1) (ad667c8f)
- ship: address muse review findings (round 1) (e0c97862)
- ship: address muse review findings (round 1) (91a32172)

### Fixed
- fix(dataplane): match write and review paths by tree, not by spelling (0d05f611)
- fix(dataplane): pin the export parent, judge checkouts by the branch, keep seqs monotonic, restart declared units (0801b5ef)
- fix(dataplane): fail closed when substrate cannot admit, kill closed execs' groups, pull into an empty repository (3220ebd5)
- fix(dataplane): default error sink, resync of closed execs, budget stop, held-destination test (89c16d70)
- fix(dataplane): keep the sound half of the bot's review fixes (c1c03e17)
- fix(dataplane): resolve the data plane review findings (bbd44284)

## [0.18.69] - 2026-12-29

### Added
- feat(dataplane): realm side of the Continuum data plane v2 (b4091b1c)

### Fixed
- fix(dataplane): pass the strict lint rules (087e0be3)

### Maintenance
- test(dataplane): name the data plane test seams (7de36855)
- test(dataplane): a directory export is refused as a path escape, as reads are (257cdfea)
- test(dataplane): drop an assertion the dispatcher signature makes unnecessary (a6486c1a)
- test(dataplane): keep the runtime state type through the first assertion (b7ff953a)
- test(dataplane): cover the data plane gates, daemon methods and knowledge modules (c5054dc2)
- test(dataplane): drop allowlist entries for seams that now have production importers (cfd7437d)
- test(dataplane): name the four test-only export seams (7e952681)
- test(dataplane): waive the coverage floor for the new src/effects directory (940eebd6)

## [0.18.68] - 2026-12-28

### Fixed
- fix(warm-pool): a warm claim no longer replaces the platform probe (FF-K-5) (#490) (a593606b)

## [0.18.67] - 2026-12-27

### Changed
- ship: address muse review findings (round 1) (86b485d2)
- ship: address muse review findings (round 1) (0bc7e3f4)
- ship: address muse review findings (round 1) (6fc38fd0)
- ship: address muse review findings (round 1) (16e6402a)
- Add Bazel build and test targets (additive, Bzlmod, Bazel 9.4.0) (#463) (89ba8522)

### Fixed
- fix(startup): adoption of stopped containers, non-destructive reap, bounded sweep, multi-stack grouping (W2 F1/F2/F4) (#484) (b04089a9)
- fix(mcp,acp)!: text read results, safe lost-reply reporting and client workspace roots (#482) (21168a1e)
- fix(state): recover interrupted restores and harden persisted session state (#476) (0b0dbae3)

### Documentation
- docs(leases): state the fence boundary for up, down and crew (FF-L-4) (8db383a9)

### Maintenance
- test: make three suites hold under CI, Bazel and a umask of 002 (0511d50b)
- build(deps-dev): bump the dev-tooling group across 1 directory with 2 updates (#474) (b94720da)
- ci: run Ubuntu jobs on the self-hosted pool (#464) (2fa7fe91)

## [0.18.66] - 2026-12-25

### Fixed
- fix(cli)!: opt-in host wiring, consistent CLI contract and per-host binding receipts (#481) (570e930b)
- fix(muse-ssh)!: grant confined startup config and refuse sessions the kernel cannot confine (#386) (b845c37b)
- fix(tools)!: run host git confined under a daemon-owned repository configuration (#461) (4548e975)

## [0.18.65] - 2026-12-25

### Added
- feat: add OpenWiki generation workflow (#485) (58247bcf)

## [0.18.64] - 2026-12-24

### Changed
- No user-facing changes recorded.

## [0.18.63] - 2026-12-24

### Fixed
- fix(omp)!: native pass-through when off, realm bash and fail-closed shim (#470) (bd764a91)

## [0.18.62] - 2026-12-24

### Maintenance
- build(deps): move the docs site to a patched Vite (#483) (acca9230)

## [0.18.61] - 2026-12-24

### Fixed
- fix(confinement): probe the Landlock unix CONNECT right instead of inferring it from the ABI (#462) (e55d4880)

## [0.18.60] - 2026-12-24

### Maintenance
- ci(review): restore the five-bot review stages with admin dispositions (#480) (e77a76fb)

## [0.18.59] - 2026-12-24

### Maintenance
- build(deps): refresh dev tooling and pull patched cross-spawn and minimatch (#473) (c7c3ee4c)

## [0.18.58] - 2026-12-24

### Fixed
- fix(security): the review step ignores PR-supplied Bun config (#472) (75afe5ec)

## [0.18.57] - 2026-12-24

### Maintenance
- ci(review): pin the reviewer that honours repository-admin finding dispositions (#471) (666255ac)

## [0.18.56] - 2026-12-20

### Maintenance
- test: judge driver readiness from the journal after the unit's latest start (SPE-52840) (#460) (1f88b9aa)

## [0.18.55] - 2026-12-20

### Maintenance
- test: wait for the restarted driver's post-adoption readiness in live scenario 10 (SPE-52840) (#459) (d0e562ad)

## [0.18.54] - 2026-12-20

### Fixed
- fix(runtime): concurrent AgentOS stops must not cancel each other and a session's ends run one at a time (SPE-52840) (#458) (9fef849f)

## [0.18.53] - 2026-12-20

### Fixed
- fix(driver): serialise create and delete of one sandbox name (SPE-52841) (#457) (5af28944)
- fix(runtime): mount the scratch volume with Podman's U option, not a create-time UID/GID (SPE-52839) (#456) (f3a04898)

## [0.18.52] - 2026-12-20

### Fixed
- fix(test): restore the driver with the gateway in live scenario 10 (SPE-52840) (#455) (4cb7fbca)
- fix(runtime): create the scratch volume owned by the sandbox workload uid and gid (SPE-52839) (#454) (fef301a9)
- fix(daemon): the reconcile never creates while an operation holds the session lock (SPE-52838) (#453) (68f1bf8d)

## [0.18.51] - 2026-12-20

### Fixed
- fix(health): the monitor never heals a session while an operation is in flight or one that never reached active (Realm 20 FF-H-5 regression) (#452) (80b9fa28)

## [0.18.50] - 2026-12-20

### Fixed
- fix(core): per-phase confinement scopes for paths, tools and brokers with retirement receipts (Realm 20 FF-C-5) (#448) (7aae3d5f)

## [0.18.49] - 2026-12-20

### Fixed
- fix(test): re-pin the Omp extension closure for the host lease session (Realm 20 FF-L-5) (#451) (8ac2cd3e)
- fix(daemon): the credential broker hands the sandbox single-use scope-bound credentials, never the host token (Realm 20 FF-C-7) (#450) (a93453fa)
- fix(host): host boot driver acquires, heartbeats and releases a session lease (Realm 20 FF-L-5) (#449) (e33b2967)
- fix(session): seal the lease record and register receipt issuance on a monotonic clock (Realm 20 FF-L-10, FF-R-11) (#447) (0d740471)

## [0.18.48] - 2026-12-19

### Changed
- No user-facing changes recorded.

## [0.18.47] - 2026-12-19

### Fixed
- fix(session): reset lock, actual image digest, lease fence on restore and reset, verified rollback replay (Realm 20 FF-S-8,9,10,11) (#444) (95ee0bc0)

## [0.18.46] - 2026-12-19

### Fixed
- fix(health): complete the partially fixed Realm 20 findings — chained egress phase, reset receipt verifier, receipt-gated switch, drift toolchain probe (FF-C-2, FF-R-5, FF-C-3, FF-H-10) (#445) (c473a89b)

## [0.18.45] - 2026-12-19

### Fixed
- fix(session): snapshot and lineage hardening — stop-free boundary, anchored lineage, durable trees (Realm 20 FF-S-2,4,5,6,7,12,13,14) (#433) (a23a726e)

## [0.18.44] - 2026-12-19

### Fixed
- fix(health): drift sentinel — stale reports fail, authenticated reports, warm-pool coverage, parity inventory consumed (Realm 20 FF-H-8,9,10, FF-C-5) (#443) (e8146ab8)

## [0.18.43] - 2026-12-19

### Fixed
- fix(events): bounded events spool seq state, lock ownership token, durable seq high-water, missing lifecycle events (Realm 20 FF-R-6,7,8) (#442) (eddc4d19)
- fix(session): lease hardening — held leases refuse re-acquire, fence on control methods, audited lease ops, reap journal, recoverable records (Realm 20 FF-L-2,4,5,7,8,9,10, FF-R-5, FF-C-3) (#439) (fe674265)

## [0.18.42] - 2026-12-19

### Fixed
- fix(daemon): broker credential handling — no reusable bearer to the sandbox, resolver child kill, tokenFile location refusal, monotonic rate windows (Realm 20 FF-C-7,8,9,10) (#440) (5b4bb847)
- fix(session): warm pool honesty and validation — future-dated and excess slots, disabled pool listing (Realm 20 FF-K-5,8,9) (#438) (c91fa9bb)

## [0.18.41] - 2026-12-19

### Fixed
- fix(session): clean-room hardening — policy isolation, gated verify-clean, receipt provenance, staging safety (Realm 20 FF-K-2,3,4,7,10) (#441) (1e8d3585)

## [0.18.40] - 2026-12-19

### Fixed
- fix(health): monitor heal wired to restart seams, monotonic SLI windows, durable budgets, wedge/broker/start SLIs (Realm 20 FF-H-5,6,7,11) (#434) (4bfd8eb3)
- fix(budgets): disk budget bounds the footprint and every snapshot path; per-loop budgets (Realm 20 FF-H-1,2,3,4) (#437) (ea3e5745)

## [0.18.39] - 2026-12-19

### Fixed
- fix(runtime): apply and persist per-phase egress; refuse unsafe confinement overlays (Realm 20 FF-C-1,2,4,6) (#436) (84b59a31)
- fix(core): authenticated, epoch-bound binding receipts with audited seam verdicts (Realm 20 FF-R-1,2,3,4,9,10,11) (#435) (a49e75d1)

## [0.18.38] - 2026-12-19

### Fixed
- fix(session): lease fencing hardening — acquire never un-fences, rollback fence presentable, monotonic lease age (Realm 20 FF-L-1, FF-L-3, FF-L-6) (#430) (d96f53ec)
- fix(session): reset rollback never wedges and retention never evicts reset or boundary snapshots (Realm 20 FF-S-1, FF-S-3) (#431) (ec263603)

## [0.18.37] - 2026-12-19

### Added
- feat(session): multi-sandbox loop crews with fenced checkpoint handoff (Realm 20 E13, SPE-52108) (#428) (b12b7bb8)

### Fixed
- fix(session): clean rooms stay hermetic under overlays and late stages are disposed (Realm 20 FF-K-1, FF-K-6) (#432) (a9101eb6)

## [0.18.36] - 2026-12-19

### Added
- feat(core): confinement proof on demand and time-boxed break-glass (Realm 20 E16+E20, SPE-51395, SPE-51397) (#427) (971af31b)

## [0.18.35] - 2026-12-19

### Added
- feat(daemon): Realm 20 phases 112-115 — leases, confinement overlay, reset, drift/health, warm pools, clean rooms (E4,E5,E7,E10,E11,E12,E14,E18) (#425) (86d17b6b)

### Maintenance
- ci(review): add Claude and DeepSeek legs to the review hierarchy (#426) (3c0fb062)

## [0.18.34] - 2026-12-19

### Added
- feat(events): versioned event spool and per-sandbox resource budgets (Realm 20 E19+E15, SPE-51416, SPE-51414) (#419) (82ca3c46)

## [0.18.33] - 2026-12-19

### Added
- feat(daemon): one broker registry for every host-side credential (Realm 20 E9, SPE-52106) (#418) (edbe567f)

## [0.18.32] - 2026-12-19

### Added
- feat(session): phase-boundary snapshots and checkpoint lineage graph (Realm 20 E2+E8, SPE-51398, SPE-51399) (#417) (5114b1d5)

### Maintenance
- build(sandbox): deterministic image manifests and determinism verifier (Realm 20 E17, SPE-51400) (#416) (27acac6d)

## [0.18.31] - 2026-12-19

### Changed
- No user-facing changes recorded.

## [0.18.30] - 2026-12-19

### Added
- feat(core): binding receipts as loop credentials + pre-flight as a fabric service (Realm 20 E1+E6, Phase 111) (#414) (c777ced5)

## [0.18.29] - 2026-12-18

### Changed
- No user-facing changes recorded.

## [0.18.28] - 2026-12-18

### Added
- feat(core): FSM lifecycle contract — published contract, versioned snapshots, rejection events (Realm 20 E3, SPE-51388) (#412) (ae2a0f4d)

## [0.18.27] - 2026-12-17

### Changed
- No user-facing changes recorded.

## [0.18.26] - 2026-12-17

### Fixed
- fix(daemon): SPE-51270 seed handover — kept records reach their flight (#410) (312f1c1b)

## [0.18.25] - 2026-12-17

### Changed
- No user-facing changes recorded.

## [0.18.24] - 2026-12-17

### Added
- feat(sandbox): bake bun 1.4.0 into the sandbox image (SPE-48101) (#407) (41c86aa8)

## [0.18.23] - 2026-12-17

### Changed
- No user-facing changes recorded.

## [0.18.22] - 2026-12-17

### Added
- feat(daemon): startup reconcile for stranded sessions + status-latency fix (SPE-51270) (#405) (a600b5fb)

## [0.18.21] - 2026-12-17

### Fixed
- fix(runtime): give container start a 30-second libpod bound (SPE-48101) (#402) (259f454b)

## [0.18.20] - 2026-12-17

### Changed
- No user-facing changes recorded.

## [0.18.19] - 2026-12-17

### Fixed
- fix(capability): recognise the git tool at the gate and the stdio boot guard (SPE-51174) (#400) (57e10667)

## [0.18.18] - 2026-12-16

### Changed
- No user-facing changes recorded.

## [0.18.17] - 2026-12-16

### Added
- feat(tools): daemon-side git tool on the bound workspace (P-SPE-26, ruling B) (#398) (eb15e499)

## [0.18.16] - 2026-12-16

### Changed
- No user-facing changes recorded.

## [0.18.15] - 2026-12-16

### Fixed
- fix(fs): opt-in createMode on the atomic write path; workspace writes create new files 0644 (#396) (29acf624)

## [0.18.14] - 2026-12-16

### Maintenance
- ci(sandbox): smoke the polyglot image in CI and name Muse as the review gate (#394) (c9cf7d33)

## [0.18.13] - 2026-12-16

### Added
- feat(sandbox): polyglot toolchains in the image and run_code tool (#393) (b9ff3282)

### Fixed
- fix(muse-ssh): grant muse-bin 1.5.0 its startup enumeration, rules file and /dev/tty (#395) (c5b466a7)

## [0.18.12] - 2026-12-16

### Added
- feat(omp): keep MCP and operator-listed plugin tools callable in fail-closed mode (#392) (6f5734e0)

## [0.18.11] - 2026-12-16

### Changed
- No user-facing changes recorded.

## [0.18.10] - 2026-12-16

### Added
- feat(git-broker): opt-in host-side git credential broker for sandbox pushes (#389) (27675869)

## [0.18.9] - 2026-12-16

### Added
- feat(omp): persist plugin enablement and add sandbox-off commands (#388) (6d88cc18)

## [0.18.8] - 2026-12-16

### Added
- feat(init): enable shell in the init policy template and name the fix in SHELL_NOT_ALLOWED (#387) (4584b8ff)

## [0.18.7] - 2026-12-15

### Fixed
- fix(muse-ssh): grant /dev/null in Landlock confinement rules (#385) (6151f11e)

## [0.18.6] - 2026-12-15

### Fixed
- fix(muse-ssh): allow legacy-home and settings supersede on reinstall (#384) (9139a30c)

## [0.18.5] - 2026-12-15

### Changed
- No user-facing changes recorded.

## [0.18.4] - 2026-12-15

### Fixed
- fix(muse-ssh): resolve absolute agent, grant marker dir, label settings host (#381) (b0d05c8a)

## [0.18.3] - 2026-12-15

### Added
- feat(ssh): folder pin activation for ssh-session (Phase 102) (#382) (a8af0b30)

## [0.18.2] - 2026-12-15

### Added
- feat(ssh): byte-proxy broker for the muse-ssh control channel (Phase 101) (#379) (53185b63)

## [0.18.1] - 2026-12-15

### Fixed
- fix(confinement): grant the agent binary dir (RO) and agent state dir (RW) in Landlock rules (#380) (eeaee853)

## [0.18.0] - 2026-12-15

### Changed
- No user-facing changes recorded.

## [0.17.4] - 2026-12-15

### Changed
- No user-facing changes recorded.

## [0.17.3] - 2026-12-15

### Fixed
- fix(sandbox): /sandbox symlink to baked home on scratch volume (Phase 100 follow-up) (#372) (0409918c)

## [0.17.2] - 2026-12-15

### Fixed
- fix(sandbox): HOME on the scratch volume, baked state read-only (Phase 100 follow-up) (#371) (79b3f718)

## [0.17.1] - 2026-12-15

### Fixed
- fix(sandbox): create pnpm store parent chain in image (Phase 100 follow-up) (#370) (f776939c)

## [0.17.0] - 2026-12-15

### Fixed
- fix(runtime): grant /sandbox in the sandbox filesystem policy (Phase 100) (#369) (877dbfca)

## [0.16.3] - 2026-12-14

### Changed
- No user-facing changes recorded.

## [0.16.2] - 2026-12-14

### Fixed
- fix(sandbox): targeted tool envs; egress covers git/curl/ssh (Phase 99 follow-up) (#367) (931a82ad)

## [0.16.1] - 2026-12-14

### Added
- feat(sandbox): bake git, pnpm and dev commands into sandbox image (Phase 99, SPE-48914) (#365) (050263b9)
- feat(doctor): template registry+github egress and dev-tools readiness check (Phase 99, SPE-48914) (#364) (a797d5a4)

## [0.16.0] - 2026-12-14

### Changed
- No user-facing changes recorded.

## [0.15.7] - 2026-12-14

### Fixed
- fix(ssh-session): probe the host Landlock ABI and adapt the ruleset to it (P-SPE-26 / SPE-48298) (#362) (189aa1b4)

## [0.15.6] - 2026-12-14

### Fixed
- fix: compile Landlock launcher into dist + verify ssh host entries by receipt hash (P-SPE-26 / SPE-48298) (#361) (b1199fc7)

## [0.15.5] - 2026-12-14

### Fixed
- fix(knowledge): substrate loopback-bearer opt-in hardening (from #357 stack) (#359) (e6bc94d5)

## [0.15.4] - 2026-12-14

### Added
- feat(doctor): workspace-traversable check + heal o+x repair (Phase 98, V15-ADOPT) (#358) (68b8e888)

## [0.15.3] - 2026-12-14

### Added
- feat(knowledge): host-local lessons/skills/KB tools (Phase 96, SPE-48445) (#356) (7351a77c)

## [0.15.2] - 2026-12-14

### Added
- feat(doctor): self-healing realm heal — CLI+MCP+Omp (Phase 94, SPE-48443) (#355) (b85d74eb)

## [0.15.1] - 2026-12-14

### Added
- feat(daemon): concurrent tool dispatch — all_parallel (Phase 95, SPE-48444) (#354) (4d21caf5)

## [0.15.0] - 2026-12-14

### Changed
- No user-facing changes recorded.

## [0.14.4] - 2026-12-14

### Changed
- No user-facing changes recorded.

## [0.14.3] - 2026-12-13

### Maintenance
- chore(gitignore): ignore local agent-state dirs (.gsd, .qwen, .runs) (#351) (0246173e)

## [0.14.2] - 2026-12-11

### Added
- feat(web3): wire equivocation + principal-batch cadence (10/10 live) (#350) (5484c91f)

## [0.14.1] - 2026-12-11

### Added
- feat(web3): wire doctor cadence source + fix #345 review F-1/F-2/F-3 (#349) (50190fc8)

## [0.14.0] - 2026-12-11

### Added
- feat(web3): wire binary-digest + rollback-receipt cadence sources (Phase 93) (6748db1e)
- feat(web3): anchor digest cadence features (Phase 93 anchors) (3b34e86a)
- feat(privacy): status --minimal 2-state view + monitoring-tee contract (Phase 93 surfaces) (7b4f12b6)
- feat(web3): devnet anchor keypair, v3 pseudonym memos, anchor-verified rollback (Phase 92) (822cb4ed)
- feat(capacity): structured admission refusal + 8-sandbox live proof (Phase 90) (#342) (6d548e3e)
- feat(tools): checkpoint/rollback/edit command suite (Phase 91) (f48563cc)
- feat(ci): re-roll hardened three-bot Muse Review template (#341) (4f794232)
- feat(ci): update Muse Review caller to three-bot template (#337) (db446b5e)
- feat(host): session-wide Muse enforcement via ssh-session + Landlock (Phase 89) (a5ab011f)
- feat(doctor): multi-stack isolation guard check (SPE-47115) (318f6a5c)
- feat(gates): expand coverage floors to 8 dirs with waivers (SPE-47110) (b7cfb183)
- feat(gates): mutation survivor budget + breaking-guard in ci.yml (SPE-47111) (fd2048f7)
- feat(host): add muse-ssh host id and exact tailnet-IP egress (af7fc3cb)

### Fixed
- fix(ci): publish job unblocked (breaking-guard transitive-need skip) + audit pubkey correction (#348) (8cc8045f)
- fix(gates): replace stale W-2026-12-10-12 with W-2026-12-11-13 for v14 audit-status (3a226984)
- fix(tools): review round-1 — guard checkpoint tools, close edit race, seq-0 refusal (621c4735)
- fix(host): green PR335 CI — usage pin, readiness hint, importer pin, Omp closure (3eab7e02)

### Documentation
- docs: refresh AGENTS milestone status through v14.0 + supported line 0.14.x (#347) (d0bf05a3)

### Maintenance
- test(doctor): e2e doctor list includes anchor item (rebase onto fixed P91) (2f9b98fb)
- test(tools): close src/tools coverage gap — scope fallbacks, tenancy guards, replay attribution (05c854a1)
- test(tools): behavioral tests for checkpoint/rollback/edit tools (Phase 91) (aa92a4fa)
- test(smoke): eleven-tool pins for mcp-smoke annotations (PR343 CI) (67dee007)
- test(tools): align Q9/names/timeline/OMPR-05 pins with 11-tool surface (c67029a7)
- test(doctor): multi-stack pin accounts for muse-ssh item (36d370ea)
- test(doctor): omp-plugin pin accounts for multi-stack + muse-ssh items (cc236c3d)
- ci: bump actions/setup-node (8e3f2b95)
- ci: retrigger checks on merged live-evidence gate fix (#334) (7f5e0f3e)
- ci: retrigger checks on merged live-evidence gate fix (#334) (bc489774)
- ci: retrigger checks on merged live-evidence gate fix (#334) (6ec00573)
- ci: retrigger checks on merged live-evidence gate fix (#334) (467350da)
- ci: retrigger checks on merged live-evidence gate fix (#334) (60f06c4d)
- test(host): update mcp-config closed sets for muse-ssh (22 hosts) (522ed702)

## [0.13.0] - 2026-12-10

### Added
- feat(gates): add live-evidence gate to check:gates (SPE-47109) (488545b4)

### Fixed
- fix(gates): skip audit-missing for in-progress milestone; drop stale W-04 (9c44cf31)
- fix(gates): allowlist quota FsSeams test-only exports (SPE-47116) (ac8bdf33)
- fix(daemon): single-flight quota walks for status replies (SPE-47116) (a9552fc4)
- fix(daemon): honest probe classification and causeCode on failure lines (SPE-47107, SPE-47108) (e1fcd89d)
- fix(audit): salvage malformed last line instead of bricking appends (SPE-47106) (b0b5590e)
- fix(session): thread load-time sha through SessionStore.save (SPE-47105) (11547c20)
- fix(session): poll bindings check-first with write-once temp and backoff (843ab8c9)

### Maintenance
- chore(gates): sign live-evidence waivers W-2026-12-10-01..11 (owner SomeRandmGuyy) (628d5a02)
- chore(gates): re-measure module-size ceilings on merged v13 tree (5c048ce3)

## [0.12.26] - 2026-12-10

### Fixed
- fix(daemon): refuse to launch or serve under seccomp confinement (#327) (edb779ff)

## [0.12.25] - 2026-12-10

### Added
- feat(capacity): raise concurrent sessions 5 to 10 on approved overcommit (45d1a9bf)

## [0.12.24] - 2026-12-10

### Changed
- No user-facing changes recorded.

## [0.12.23] - 2026-12-10

### Changed
- No user-facing changes recorded.

## [0.12.22] - 2026-12-10

### Added
- feat(rollback): reverse-order replay from the checkpoint chain (SPE-45731) (248d4a75)

### Changed
- ship: address muse review findings (round 4) (9d0208f6)
- ship: address muse review findings (round 3) (a3d07e91)
- ship: address muse review findings (round 2) (ffb360e2)
- ship: address muse review findings (round 1) (c149efdf)

### Fixed
- fix(rollback): keep step timeout module-private (export-usage gate) (cfe3e869)
- fix(rollback): type gate seam and narrow refusal code access (10158226)
- fix(realm): raise down queue-wait allowance 5s to 30s for cleanup under load (#321) (385d7ccf)

## [0.12.21] - 2026-12-08

### Added
- feat(audit): tool-call checkpoint chain + async anchor (Realm Native Graph Programme n2-3) (#315) (6da9740c)

## [0.12.20] - 2026-12-07

### Changed
- sync(caller): template b1ab73b4 - dispatch Resolve fix + REVIEWER_REF 9925625c (gate driver fixes) (#316) (ccbce320)

## [0.12.19] - 2026-12-07

### Fixed
- fix(capability): settle verified-session semantics — fail closed, records retained (#314) (8d76ef13)

## [0.12.18] - 2026-12-07

### Added
- feat(capability): verified session over the capability gate (Anda n2-2) (#310) (50479e55)
- feat(liveness): heartbeat and audited revive in the session health loop (#307) (52483a08)

### Changed
- Install Muse Review caller workflow (ADR-0021, SPE-46091) (#304) (7d77e580)

### Fixed
- fix(ci): wire the Muse Code Review App secrets into the caller driver step (#311) (5b695812)
- fix(ci): advance caller REVIEWER_REF to the Bot-identity driver (8ab7e8df) (#309) (570de21e)
- fix(ci): pin muse-review caller runner to ubuntu-24.04 (org template sync) (#308) (33ec393d)
- fix(ci): caller — uncapped driver pin (9b612eb9), job timeout 360m (SPE-46091) (#306) (a02fe68b)
- fix(ci): sync Muse Review caller with hardened template (SPE-46091) (#305) (54444d86)

### Maintenance
- chore: remove the bot-identity scratch proof file (#313) (ebe685e7)
- chore: bot identity scratch proof (do not merge) (#312) (edd02c42)

## [0.12.17] - 2026-12-07

### Added
- feat(hosts): SIWS two-step attach through the daemon, the host client and doctor (3f9160ab)
- feat(capability): rcap2 format and SIWS attach in the gate, policy and audit (ee0c87ad)
- feat(capability): add rcap2 did:key UCAN foundation (827d6829)

### Maintenance
- chore(gates): ratchet the size ceiling and declare the rcap2 seams (273af581)
- test(capability): move the contract pins to the rcap2 shape (28e7126b)

## [0.12.16] - 2026-12-07

### Fixed
- fix(doctor): guard owner-stat failure and thread probe timeout (Muse review) (4740de14)
- fix(doctor): gateway-store isolation check for the 362s session death (ffec9261)

## [0.12.15] - 2026-12-07

### Added
- feat(hosts): CLI agent auto-connect (Muse Code first) + clean Omp status UI (#301) (1b9f6e3c)

## [0.12.14] - 2026-12-07

### Maintenance
- build(deps-dev): bump the dev-tooling group across 1 directory with 5 updates (#286) (abfedaf3)

## [0.12.13] - 2026-12-07

### Maintenance
- build(deps): bump @rivet-dev/agentos-core from 0.4.7 to 0.4.9 (#258) (7433f377)

## [0.12.12] - 2026-12-06

### Added
- feat(capacity): raise concurrent sessions 4 to 5 on approved overcommit (#300) (e9e19c52)

## [0.12.11] - 2026-12-06

### Documentation
- docs(refresh): live proof evidence and runbook outcome (#299) (9c09d50f)

## [0.12.10] - 2026-12-06

### Added
- feat(session): transparent refresh on sandbox identity loss (#298) (d0ceb597)

## [0.12.9] - 2026-12-06

### Added
- feat(capacity): concurrent sessions 2 to 4 on measured headroom, frictionless attach notes (3dd51ebf)
- feat(podman): rootful opt-in via REALM_ALLOW_ROOTFUL_PODMAN (b1b91031)

### Fixed
- fix(sandbox): CA tmpfs mode 1713 so upstream boundary accepts rootful sandboxes (9fc4fb1c)
- fix(escape-suite): g-resource uses its own clean workspace (6b1611f9)

### Documentation
- docs(live-debt): record root host OMP toggle persistence (647d901c)
- docs(live-debt): record corrected production suite outcome 39/0/1 (4a4f6d82)
- docs(live-debt): record 2026-12-05 production suite outcome (8eadee44)

## [0.12.8] - 2026-12-05

### Maintenance
- ci: retrigger for pull request #296 (eb83f03b)

## [0.12.7] - 2026-12-04

### Added
- feat(kit): verification kit v1.0.0 with conformance check (R8) (04887f41)

## [0.12.6] - 2026-12-04

### Added
- feat(capacity): capacity record, orphan reaping, honest admission (R7) (82f4aeec)

## [0.12.5] - 2026-12-04

### Added
- feat(containment): escape suite verdict, narrowed claim, scheduled lane (R6) (3edd96c1)

## [0.12.4] - 2026-12-04

### Added
- feat(checkpoints): checkpoint pairs, joint restore lookup (R5) (875ea7e9)

## [0.12.3] - 2026-12-04

### Added
- feat(conformance): three FSMs, one conformance table + gate consult (R4) (35d67e84)

## [0.12.2] - 2026-12-04

### Added
- feat(tenancy): tenancy records, structured refusals and per-tenant quotas (R3) (56b5273b)

## [0.12.1] - 2026-12-04

### Added
- feat(live-debt): Phase 78 live proof, scheduled (R2) (9488346d)

## [0.12.0] - 2026-12-04

### Added
- feat(graph): Phase 77 graph dialect published (R1) (79c3c823)

## [0.11.2] - 2026-12-04

### Changed
- No user-facing changes recorded.

## [0.11.1] - 2026-12-04

### Changed
- Stage 70: RDP desktop image proof (Ubuntu LTS, snapshot-pinned) (#285) (d18fb1fe)

## [0.11.0] - 2026-11-30

### Changed
- No user-facing changes recorded.

## [0.10.6] - 2026-11-30

### Changed
- No user-facing changes recorded.

## [0.10.5] - 2026-11-29

### Added
- feat(stage-66): nightly reconcile-stress CI and largest verified N=1024 (7e9fc7ba)
- feat(stage-61): cold/warm attach-latency harness with informative SLO row and hermetic CI gate (e48cba4d)

### Maintenance
- chore: Wave B R10 milestone v9.0 -> v10.0 in release/milestone.json (human review: release/** path) (1f56495e)

## [0.10.4] - 2026-11-29

### Changed
- No user-facing changes recorded.

## [0.10.3] - 2026-11-29

### Added
- feat(stage-63): residue-proof drill cleanup with gateway delete and Ready gate (4b859611)
- feat(stage-63): reboot-drill automation with as-realm live legs (05819c68)

### Fixed
- fix(tests): block-bodied arrows in drill settle helper (4c6ea519)

## [0.10.2] - 2026-11-29

### Documentation
- docs(template): record sibling-adoption BLOCKED verdict (74c5ba68)

## [0.10.1] - 2026-11-29

### Added
- feat(mcp): accept caller correlation id and join it across audit lines (40bb2487)
- feat(stages-65-66): verification template docs and reconcile stress harness code (b372c690)
- feat(quotas): disk/state inventory, quotas with measured defaults, hold-protected eviction, usage visibility (37e29795)

### Fixed
- fix(tests): stringify worktree index in reconcile stress harness (96ac70eb)
- fix(tests): declare failNextExec on LiveDaemon test harness (879266d0)
- fix(quotas): live doctor warns at full count cap (75ae3709)
- fix(tests): declare graphId in live reconcile stress test (f3b7fe9a)
- fix(quotas): discover projects from checkpoint dirs (38d6d021)
- fix(quotas): live create under active session refuses LOCK_CONFLICT (ab566b02)
- fix(doctor): e2e daemon report pins the disk-quotas tail (797c2e97)
- fix(doctor): absolute stateDir in quota config test (90e447af)
- fix(doctor): E4 pins the disk-quotas tail (7dc04f30)
- fix(doctor): E9 pins the disk-quotas tail (f99a8eed)
- fix(doctor): align order tests with disk-quotas appended last (3a42b5e5)
- fix(quotas): create bin dir before writing fixture tool (df8d75cb)
- fix(quotas): deterministic status usage on every surface, gate moved to src/quotas, lint clean (8e9b8dbc)
- fix(doctor,quotas): restore missing node imports and ConnectSocket re-export (c6716ec7)

### Maintenance
- chore(gates): allowlist quota test seams (a918052c)

## [0.10.0] - 2026-11-29

### Documentation
- docs(security): add Phase 1 transport addendum to threat model (215ae568)
- docs(roadmap): record v9.0 shipped, add v10.0 phases 60-66 (59afb3cb)

### Maintenance
- test(containment): add Podman-gated escape suite (Phase 60) (823afea3)

## [0.9.17] - 2026-11-29

### Added
- feat(session): multi-worktree graph-state substrate (registry, claim, events) (00d87e1b)

### Documentation
- docs(integration): worktree graph-state substrate note (048e0b98)

## [0.9.16] - 2026-11-29

### Fixed
- fix(omp): truthful tool-sync refusal with bounded settle (8e898d26)

## [0.9.15] - 2026-11-28

### Fixed
- fix(daemon): name the cause on workspace attach refusals (23f3c571)

## [0.9.14] - 2026-11-28

### Fixed
- fix(omp): named refusal causes and transition-only status notifications (44514b8d)

### Maintenance
- chore(gates): allowlist grown plugin file, drop self-only export (339407e7)

## [0.9.13] - 2026-11-28

### Fixed
- fix(daemon): keep gateway endpoint and CA in spawn env so doctor probes gateway (4cc2b311)

## [0.9.12] - 2026-11-28

### Fixed
- fix(host): name boot failures by binding to restore Omp writes (2bedac3)

## [0.9.11] - 2026-11-28

### Changed
- No user-facing changes recorded.

## [0.9.10] - 2026-11-27

### Changed
- No user-facing changes recorded.

## [0.9.9] - 2026-11-27

### Changed
- refactor(doctor): narrow PathReading stats to consumed members; revert duplicate dep bump (a72b30a)

### Fixed
- fix(tests): default fake uid to current account so ownership check passes on CI runners (7517be6)
- fix(cli): surface stdio shutdown failure at error level with typed code (fd8bf65)
- fix(tests): satisfy typescript-eslint 8.74 unsafe-assignment in test fakes (b76de88)
- fix(cli): log stdio driver shutdown failure; docs: coherent quality bar without HTTP surface (8d6c7be)

## [0.9.8] - 2026-11-26

### Documentation
- docs: ship Tb559r blueprint, specs, and ADRs 0005-0015 with v9 closeout records (6b3c2d4)
- docs: strip host-local paths and ship v9 closeout traceability for Tb559r (907cd4e)

## [0.9.7] - 2026-11-26

### Added
- feat(omp): render ultrathink advisory and reload-resume surfaces (W3 matrix) (4f379da)

### Changed
- phase56: emit daemon.stopped causeCode; window blocked, F-51-1 carried (b37b94c)

### Fixed
- fix(ci): export seams allowlist and docs reserved-frontmatter key (8c22206)

### Documentation
- docs(phase-56-58): phase records, v9 audit, STATE sync and docs-hygiene fixes (c2d3b66)
- docs(unity): n1-n7 ground truth, decomposition, comparison, design and wave plan records (404da2b)
- docs(verify): phases 44+55 re-verified at main 7ae9afc (c7d3f04)
- docs(verify): re-verify phases 20-43 at main 7ae9afc (full suite 5849 pass) (b7002a5)
- docs(19): re-verify resume and checkpoint at main 7ae9afc (61eb01d)
- docs(17): re-verify observability phase at main 7ae9afc (a8fda88)

## [0.9.6] - 2026-11-22

### Added
- feat(binding): cross-process workspace binding lock (CBIND-03) (#254) (b3fc8b8)

## [0.9.5] - 2026-11-22

### Fixed
- fix(omp19): widget paints as array lines for RPC emission (#253) (7ae9afc)

## [0.9.4] - 2026-11-22

### Added
- feat(omp): toggleable plugin, widget UI merge, start diagnose, local review fixes (#252) (a28d5e0)

## [0.9.3] - 2026-11-21

### Documentation
- docs(v9): Phase 59 concurrent-binding CONTEXT and PLAN (gated) (#251) (f227185)

## [0.9.2] - 2026-11-21

### Added
- feat(v9): Phase 55 doctor check, Phase 56 capture gap, Phase 58 recorder fix, HARN-03/CRASH-04 closeout (#250) (2f25bc0)

## [0.9.1] - 2026-11-20

### Added
- feat(v3): swarm orchestration, security remediation, Linear programming and phase plans (#249) (d97bb40)

## [0.9.0] - 2026-11-20

### Documentation
- docs(milestone): start v9.0 Doctor health and concurrent binding (phases 55-59) (07ad4d7)

## [0.8.3] - 2026-11-19

### Documentation
- docs(milestone): v8.0 shipped with accepted limitations (phases 49-54), audit (e6390c7)

## [0.8.2] - 2026-11-19

### Fixed
- fix(docs): strip host paths from 53-SUMMARY (6204e20)

### Documentation
- docs(phase-51): repeat windows: OTHER-FAILURE, new finding F-51-1, STOP not met (50b8964)
- docs(phase-52): legacy kimi cause round: NOT-ESTABLISHED, recorder indicted by code (c08e51a)
- docs(phase-53): concurrent binding design (file-lock identity) (703da8e)
- docs(phase-54): snapshots design (snapshot = retained RES-04 checkpoint) (834a616)

## [0.8.1] - 2026-11-19

### Fixed
- fix(docs): align grok-build matrix disposition with registry (rehearsed) (6d6998e)
- fix(host): create Grok config home in productionOverrides; Grok production tier passes live (50) (9ff6a5b)

### Documentation
- docs(phase-49): summarize calibration repeat and FINDING verdict (e91f47a)
- docs(phase-49): record FINDING verdict window and resolution (e7a6d66)

### Maintenance
- test(omp): freeze calibrated bounds from 16 recorded controls (49) (c392362)
- test(omp): pin bracket clamp rule on recorded failure shapes; restate feasibility (49) (fcb9af0)

## [0.8.0] - 2026-11-19

### Documentation
- docs(milestone): start v8.0 Shared sandboxes and durable recovery (phases 49-54) (170e4c9)

## [0.7.10] - 2026-11-19

### Fixed
- fix(docs): quote plans value in v7.0 audit frontmatter (ca9fddc)
- fix(docs): quote reason frontmatter in 45-04-SUMMARY (1394fd3)
- fix(test): accept run-*.scope leaves in scoped check; second calibration VOID with counted numbers (45-04) (48330e5)

### Documentation
- docs(milestone): v7.0 shipped: phases 45-48 verified, 11 of 19 requirements complete, audit with limitations (b8b4834)
- docs(host): record Phase 48: Muse Code proven, Grok failed on harness defect, Prime blocked (48-04) (2755c8d)
- docs(phase-45): calibration VOID on scope leaf mismatch; harness fix needed (45-04) (8de7617)
- docs(phase-46): second window recorded: b/c/s 20 of 20 clean each, window VOID (STOP-04 not met for full set) (4ebbce0)

## [0.7.9] - 2026-11-19

### Documentation
- docs(phase-45): feasibility record and frozen design: Branch S usable, Branch X in scope (45-01) (d29644e)

## [0.7.8] - 2026-11-19

### Documentation
- docs(phase-48): production tier window recorded: Muse passed, Grok failed on harness defect, Prime blocked (48-03) (24ec020)

## [0.7.7] - 2026-11-19

### Documentation
- docs(phase-46): verification window recorded: VOID, variant a 20 of 20 clean; variant b start failure under load observed (46-04) (#226) (c479c8d)

### Maintenance
- test(host): production-tier harness for Muse Code and Grok Build, Grok attribution tests, Prime Agent blocker (48-02) (#227) (999cb2f)

## [0.7.6] - 2026-11-19

### Documentation
- docs(host): record legacy kimi window in registry, gaps, matrix and snippet (47-04) (#225) (3775439)

## [0.7.5] - 2026-11-19

### Fixed
- fix(runtime): confirm a container end after a slow stop request instead of failing the teardown step (46-02, 46-03, STOP-02, STOP-03) (#222) (ea04e1c)

### Documentation
- docs(phase-47): legacy kimi window recorded: NOT-REPRODUCED, cause not established, ablation verdicts (47-02) (#224) (f34cc51)

### Maintenance
- test(omp): scoped contention gate, calibrated verdict rules and alternating-order arm test (45-03, OMPV-03..05) (#223) (7ff5430)

## [0.7.4] - 2026-11-19

### Maintenance
- test(host): Grok attribution matrix, host drive probes and gated validator cells (48-01, HTIER-01) (#221) (4bb244a)

## [0.7.3] - 2026-11-19

### Maintenance
- test(omp): deterministic in-process stall probe with min-of-5 rule and seeded red case (45-02, OMPV-02) (#220) (9ed99b7)
- test(host): wire timeline, frozen legacy-kimi classification and attribution rules, evidence and probes (47-01) (#219) (d4c92b8)

## [0.7.2] - 2026-11-19

### Maintenance
- test(daemon): rapid stop-then-up chain harness and frozen outcome rules (46-01, STOP-01) (#218) (a30d330)

## [0.7.1] - 2026-11-19

### Changed
- No user-facing changes recorded.

## [0.7.0] - 2026-11-19

### Documentation
- docs(milestone): start v7.0 Carried findings closure (phases 45 to 48), release line 0.7.x (#216) (fae4c27)

## [0.6.8] - 2026-11-19

### Documentation
- docs(milestone): complete and archive v6.0 (phases 38 to 44), audit, bookkeeping, status docs (#213) (2fe19dc)
- docs(phase-44): paired loaded A/B window recorded: VOID (3 valid pairs of 5), no effect claim (#212) (b7720c8)

## [0.6.7] - 2026-11-19

### Changed
- perf(omp): split the daemon launch out of the CLI and defer the Omp attach start one turn (44-02, OMPR-05) (#211) (1c7fac8)

## [0.6.6] - 2026-11-19

### Maintenance
- test(omp): corrected responsiveness window, frozen paired A/B rule and paired arm test (44-01) (#210) (d568ae4)

## [0.6.5] - 2026-11-19

### Documentation
- docs(plan): plan phase 44, Omp non-blocking cold attach (owner-directed, OMPR-04..06) (#209) (445d2e1)
- docs(phase-42): close phase 42, evidence debt (#208) (ea5f749)

## [0.6.4] - 2026-11-19

### Documentation
- docs(phase-38): quiet-host window outcome VOID (six attempts, one valid run); measurement, summary and verification (#207) (a0b56de)

## [0.6.3] - 2026-11-19

### Maintenance
- ci: breaking change guard workflow (42-02, option A, needs owner review of the exact head) (#205) (1c16b3a)

## [0.6.2] - 2026-11-19

### Added
- feat(host): host ids and recipes for Muse Code, Prime Agent and Grok Build; launchers carry --host (40-02) (#196) (dbd42cf)
- feat(host): json-merge seed and refuseIfPresent, multi-line toml args in the contract checker (40-01) (#192) (8c4c62b)

### Fixed
- fix(exec): end a timed-out exec's process group inside the sandbox (39-02, EXEC-02) (#194) (d80c79a)
- fix(daemon): derive the teardown bound from the stage bounds so a stop no longer expires at 30 s with REALM_STOPPING (41-01) (#193) (4accb71)

### Documentation
- docs(phase-38): quote the plan frontmatter entries that broke the docs site build (#206) (d188721)
- docs(phase-42): whole-suite non-root result (Set B), summaries and verification (#204) (57181f9)
- docs(phase-39,40,41,43): close four v6.0 phases (#202) (de54c49)
- docs(phase-40): host id validator-tier results, summaries and verification (#201) (5de4180)
- docs(phase-42): guard replay on PR 162 and 168, D42-1, CI wiring options awaiting the owner (42-02) (#200) (9b1697b)
- docs(phase-41): live stop-after-session result, finding F-41-1, summaries and verification (#198) (500ea73)
- docs(phase-43): kimi and kimi-code live rehearsal results, gaps and verification (#195) (1632571)
- docs(plan): plans for phases 38 to 43 (v6.0) (#188) (59b18dd)

### Maintenance
- test(exec): the watchdog tests deny group kill through an exported bash function so a scrubbed environment keeps the denial (#203) (62b85fe)
- test(host): live validator tiers for Muse Code (real install), Prime Agent and Grok Build; Q10 migration table (40-03 code) (#199) (2faf19a)
- test(daemon): live repeat of stop-after-session with a container timeline (41-02 code) (#197) (24e7722)
- test(host): kimi and kimi-code live tiers, gate and registry (43-01) (#191) (6063212)
- test(exec): process-tree kill proof for timed-out exec, live closeout C rewritten, C2 and D added (39-01, baseline) (#190) (34b6dd2)
- test(omp): frozen decision rule as code, control run and per-run record for the responsiveness window (38-01 code) (#189) (861b8ff)

## [0.6.1] - 2026-11-18

### Added
- feat(scripts): breaking-change guard for the ! marker convention (42-01, report-only) (#187) (cb6e38e)

## [0.6.0] - 2026-11-18

### Added
- feat(milestone)!: start v6.0, responsiveness, exec kill proof, host ids and evidence debt (release line 0.6.x) (2e59bab)

## [0.5.9] - 2026-11-18

### Documentation
- docs(milestone): complete and archive v5.0 (phases 33 to 37), audit, bookkeeping, AGENTS.md status (#185) (1f4d1e5)
- docs(phase-36): OI-13 accepted (Q11 stdin trust boundary); OI-11 loaded-host result (#184) (1528fb6)
- docs(phase-35): close phase 35, capability token evidence (#183) (bb4d021)

## [0.5.8] - 2026-11-18

### Documentation
- docs(phase-34): close phase 34, capability tokens enforce by default (#182) (b3606bd)
- docs(phase-35): record EVID-03, D35-1, spike section 10, summaries and verification (#181) (9208a7b)
- docs(phase-34): record the stale-client live result, summaries and verification; correct the doctor item description (#180) (0fb9b2a)
- docs(phase-36,37): close phases 36 and 37 (#179) (98743dd)

## [0.5.7] - 2026-11-18

### Maintenance
- test(capability): scripted provider and live enforce proof harness, EVID-03 pins (35-03 code) (#178) (995170a)

## [0.5.6] - 2026-11-18

### Documentation
- docs(phase-36): record the live re-verification of the v1.0 open items (dispositions, summary, verification) (#177) (2d8f631)
- docs(phase-33): close phase 33, cold attach (#173) (38ac81c)
- docs(phase-35): record EVID-01 and EVID-02 live results (2026-11-18) (#175) (8a67886)
- docs(phase-33): record the cold-attach live results; close GAP-23-02 and GAP-31-04; summaries and verification (#171) (745d5de)

### Maintenance
- test(capability): make the memory-probe self-check deterministic (off-heap buffer needle) (#176) (04ca807)
- test(live): live MCP sessions carry a host label so they attach under enforced capability tokens (#174) (c9130d1)
- test(live): wait until the session is served before the first tool call in the live suites (serve-early) (#172) (7c44538)
- test(capability): non-root memory probe with frozen verdict rule; evidence page EVID-02 design (35-02, no results yet) (#170) (d2fc568)

## [0.5.5] - 2026-11-18

### Added
- feat(capability): per-client enforce proofs, refusal hint, labelled launchers, migration docs (34-03) (#168) (e4f7bea)

### Fixed
- fix(test): host health-check tiers assert a bounded connect and the six tools, not a ready session (#169) (dbdbf23)

## [0.5.4] - 2026-11-18

### Fixed
- fix(test): the cold probe lists the workspace root with its required depth (#167) (439e9eb)

### Documentation
- docs(phase-35): capability token evidence page and its guard test (35-01, not-run placeholders) (#165) (fda1b77)
- docs(mcp): serve-early boot window documented; GAP-23-02 and GAP-31-04 narrowed (33-02) (#164) (77922ea)

### Maintenance
- test(mcp): cold production tier without warm-up and the direct cold-attach probe (33-03 code) (#166) (1b0b077)

## [0.5.3] - 2026-11-18

### Added
- feat(mcp): realm mcp serves the handshake before up completes (33-01, COLD-01..03) (#163) (1d7d6d9)

## [0.5.2] - 2026-11-18

### Added
- feat(capability)!: enforce capability tokens by default; set capabilityTokens.mode to off to opt out (2637d9a)

### Fixed
- fix(test): drop the redundant nullish fallback (df6ecec)

## [0.5.1] - 2026-11-18

### Documentation
- docs(phase-36): v1.0 open item dispositions, Anda closure, supply-chain re-verification (36-02) (#160) (5af036f)
- docs(plan): plans for phases 33 to 36 (v5.0) (#158) (745c19f)
- docs(spec): retire the Anda bridge statements in realm-spec.xml (SPEC-01) (#157) (90e7127)

### Maintenance
- test(phase-36): Muse live validator, Hermes gate bootstrap, Omp responsiveness harness (36-01) (#161) (32fac98)
- test(capability): decouple the non-token tests and rigs from the capability default (34-01) (#159) (e7b4d57)

## [0.5.0] - 2026-11-18

### Added
- feat(milestone)!: start v5.0, cold attach, enforced capability tokens and evidence (release line 0.5.x) (2159258)

## [0.4.15] - 2026-11-18

### Documentation
- docs(milestone): complete v4.0, audit, archive and bookkeeping (#155) (3b6fdc8)

## [0.4.14] - 2026-11-18

### Documentation
- docs(phase-32): close phase 32, capability tokens for stdio hosts (#154) (56363c7)

## [0.4.13] - 2026-11-18

### Added
- feat(capability): realm host token status and rotate, doctor item, recipe guard, docs and decision record (32-03) (#153) (0910e14)

## [0.4.12] - 2026-11-18

### Documentation
- docs(phase-31): close phase 31, wave 1 production boot rehearsals (#152) (f9aaa6d)

## [0.4.11] - 2026-11-18

### Documentation
- docs(phase-31): codex production tier passed on the production stack (2026-11-18) (#151) (6bab500)

## [0.4.10] - 2026-11-18

### Added
- feat(capability): capability-attach frame, gate before dispatch, audit attribution, client and host wiring (32-02) (#150) (3fc89b9)

### Documentation
- docs(phase-31): wave 1 production rehearsal results, registry and matrix; codex exit-race fix (#149) (6ddaa84)

## [0.4.9] - 2026-11-18

### Fixed
- fix(test): the production tier accepts the modern handshake (server/discover); record the 2026-11-18 live results (#148) (efa7847)

## [0.4.8] - 2026-11-18

### Added
- feat(capability): token core, keyring, policy key and redaction (32-01) (#145) (c1d1b8f)

### Fixed
- fix(test): host PATH puts the production podman first; warm-up uses the production PATH (#147) (e709d03)

## [0.4.7] - 2026-11-18

### Fixed
- fix(test): production host tier cleanup runs every step and warm-up uses the host environment (#146) (acc009a)

## [0.4.6] - 2026-11-18

### Fixed
- fix(test): warm the session before the production host tier; re-pin the OpenCode jsonc contract; record GAP-31-04 and the codex session result (#144) (5678978)

## [0.4.5] - 2026-11-18

### Fixed
- fix(test): create the host-boot project before naming its sandbox; correct the OpenCode uninstall contract (observed 2026-11-17) (#141) (9da42cf)

### Documentation
- docs(phase-30): close phase 30, capability token spike (#143) (1f15910)
- docs(phase-32): plan capability tokens for stdio hosts (CAPT-02..09) (#142) (8ae8cc5)
- docs(phase-30): capability token spike with measured results (CAPT-01) (#140) (5503b98)

## [0.4.4] - 2026-11-18

### Documentation
- docs(phase-28): close phase 28, remove the Anda bridge (#139) (29137f4)

## [0.4.3] - 2026-11-17

### Added
- feat(core)!: remove the degraded state and display.degraded (ANDAX-03, ANDAX-04) (a56bc15)
- feat(anda)!: remove the Anda bridge, the andaUrl key and the ANDA error codes (ANDAX-03) (2dda45d)

### Documentation
- docs(anda)!: retire the Anda documents, document the andaUrl and degraded-state removal (ANDAX-04, ANDAX-05) (8827afd)

### Maintenance
- chore: allowlist DEFAULT_REQUEST_TIMEOUT_MS as a test seam after the bridge removal (54b6b41)

## [0.4.2] - 2026-11-17

### Added
- feat(mcp): tool annotations for every Realm tool in both protocol eras (Phase 29) (#134) (63f89c0)

### Documentation
- docs(phase-29): close phase 29, MCP tool annotations (#137) (0f76b85)
- docs(phase-27): close phase 27, Anda disposition (#135) (803bbbc)

### Maintenance
- test(host): wave 1 boot rehearsal harness and boot matrix (31-01) (#136) (8a687e4)

## [0.4.1] - 2026-11-17

### Documentation
- docs(phase-27): Anda disposition, carry list reconciliation and decision record (ANDAX-01, ANDAX-02) (#133) (4f136dc)

## [0.4.0] - 2026-11-17

### Documentation
- docs(v4.0): plan phases 27 to 31 (#131) (85ea2bb)
- docs(milestone): start v4.0 (phases 27 to 31), release line 0.4.x, Anda replacement research (#130) (20a3eb8)

### Maintenance
- test: close archived v1.0 gaps (MCP notification and id handling, reaper null container record, lockfile integrity gate) (#132) (842d5ca)
- test(live): live closeout test for the archived v1.0 doctor, socket-mode and timed-out exec gaps (#129) (379c9a5)

## [0.3.54] - 2026-11-17

### Documentation
- docs(milestone): complete v3.0 Containment by Default (#128) (d87c770)
- docs(milestones): re-verify archived v1.0 phases 03 to 07 against later live evidence (#126) (cae9172)

## [0.3.53] - 2026-11-17

### Documentation
- docs(roadmap): add checklist entries and progress rows for phases 21 to 26 (#125) (dacb9b8)
- docs(phase-26): close phase 26 and ratchet the src/host coverage floors (#124) (73d7574)

## [0.3.52] - 2026-11-17

### Documentation
- docs(host): author guide, support matrix, gaps page and their tests (TEST-HOST-07, 08) (#123) (db535c1)

### Maintenance
- test(host): boot matrix over every stdio host and conformance mutants (26-02) (#121) (7ced16a)

## [0.3.51] - 2026-11-17

### Maintenance
- test(host): cross-host contract checker, registry and lifecycle matrix (26-01) (#122) (0768950)

## [0.3.50] - 2026-11-17

### Documentation
- docs(phase-26): plan plugin tests and author docs, register TEST-HOST-01 to TEST-HOST-08 (#120) (772c6ee)

## [0.3.49] - 2026-11-17

### Documentation
- docs(phase-25): close phase 25, host adapters wave 2 (#119) (9df0e87)

## [0.3.48] - 2026-11-17

### Added
- feat(host): eight JSON recipes for the wave 2 hosts (25-01) (#118) (2540115)

## [0.3.47] - 2026-11-17

### Documentation
- docs(phase-25): plan host adapters wave 2 (WAVE2-01..08) (#116) (a34041a)

### Maintenance
- test(omp): scope the host-boot recorder to the test's own sockets (BOOT-08 flake) (#117) (f2895e1)

## [0.3.46] - 2026-11-17

### Documentation
- docs(phase-24): close phase 24, host adapters wave 1 (#115) (f3fa7d7)

## [0.3.45] - 2026-11-17

### Fixed
- fix(host): own the Codex mcp table by header instead of comment markers (#114) (c157149)

## [0.3.44] - 2026-11-17

### Added
- feat(host): host adapters wave 1 engine and recipes (24-01, 24-02) (#113) (9212949)

## [0.3.43] - 2026-11-17

### Documentation
- docs(phase-24): plan host adapters wave 1, register ADPT-01 to ADPT-09 (#112) (2446cba)

## [0.3.42] - 2026-11-17

### Documentation
- docs(phase-23): close phase 23, boot integration (#111) (7528a46)

## [0.3.41] - 2026-11-17

### Added
- feat(host): boot integration for host plugins (Phase 23) (#110) (82928b6)

## [0.3.40] - 2026-11-17

### Documentation
- docs(phase-22): close phase 22, Omp plugin on boot (#109) (81befb7)

## [0.3.39] - 2026-11-17

### Maintenance
- test(omp): live boot rehearsal for the installed shim (OMPB-06); record results (#108) (4dfefff)

## [0.3.38] - 2026-11-17

### Documentation
- docs(phase-23): plan boot integration, register BOOT-01 to BOOT-09 (#107) (929366f)

## [0.3.37] - 2026-11-17

### Added
- feat(omp): Omp on the host contract, install recipe and auto-open (Phase 22) (#106) (819014d)

## [0.3.36] - 2026-11-17

### Documentation
- docs(phase-22): plan Omp plugin on boot, register OMPB-01 to OMPB-08 (#104) (1945220)

## [0.3.35] - 2026-11-17

### Documentation
- docs(phase-21): close phase 21, host plugin contract (#103) (f55ff87)

## [0.3.34] - 2026-11-17

### Added
- feat(host): host plugin contract, installer engine and realm host CLI (Phase 21) (#102) (bf70847)

## [0.3.33] - 2026-11-17

### Documentation
- docs(phase-21): plan the host plugin contract (HOST-01..09) (#100) (7ed1ab7)

## [0.3.32] - 2026-11-17

### Documentation
- docs(phase-20): close phase 20, release pipeline hardening (#99) (58d974e)

## [0.3.31] - 2026-11-17

### Documentation
- docs(release): drop stale omega-ci comments and fix release-state wording (phase 20) (#97) (339674c)

## [0.3.30] - 2026-11-16

### Added
- feat(release): rollback passes the verified commit SHA and Pages revalidates it before checkout (plan 20-01) (52a5d67)
- feat(daemon): bounded health re-attach after a probe failure (plan 19-01) (b77f128)
- feat(driver): record the sandbox supervisor stderr to supervisor.log (plan 19-01 diagnosis) (56da493)
- feat(driver): log sandbox supervisor spawn, exit and spawn errors (plan 19-01 diagnosis) (845c65c)
- feat(checkpoint): pin a stopped project in memory for realm checkpoint (phase 19, RES-04) (21a3b17)
- feat(observability): 17-02 T1 upId on lifecycle.transition (a74d7c7)
- feat(observability): 17-02 log control.request for unrecognized control lines (5028c9b)
- feat(onboard): realm init and doctor --fix for zero-config onboarding (phase 15) (0f141fe)

### Changed
- diag(driver): log a failed OpenShell create's exit code and redacted stderr (338db2f)

### Fixed
- fix(driver): rebuild the runtime channel when an adopted sandbox's container restarts (plan 19-01) (2ff6df9)
- fix(daemon): re-attach restarts the runner on the recorded container, never replaces it (plan 19-01) (02be0c0)
- fix(driver): short adoption restart grace; poll the workload after a driver restart (plan 19-01) (b21e992)
- fix(driver): name the cause and failed hardening properties when the driver fails to start (c9fa34b)
- fix(driver): restart an adopted sandbox's container before respawning its supervisor (plan 19-01) (4ba8ab4)
- fix(driver): keep the supervisor log across respawns; mark each spawn (plan 19-01 diagnosis) (ddd0d6c)
- fix(driver): keep supervisor exit log fields as strings (plan 19-01 diagnosis) (af1e430)
- fix(driver): respawn the sandbox supervisor of an adopted container after restart (plan 19-01) (bd583ad)
- fix(checkpoint): verifyWorkspacePin matches the in-memory pin (phase 19, plan 19-01) (ec31518)
- fix(daemon): a failed registry cleanup at startup is a reap failure (phase 18, plan 09 T2) (1775047)
- fix(runtime): keep the cause of a failed AgentOS stop in phase 17 (e06f7ac)
- fix(checkpoint): record symlinks whose target climbs a file or loops, not SCHEMA_INVALID (ef9f68a)
- fix(runtime): free a stale gateway sandbox name before a session create (0abcb80)

### Documentation
- docs(driver): restart of an adopted sandbox and the bounded health re-attach (plan 19-01) (acbd799)
- docs(runtime): C5 follows plan 18-01 (ffbff0d)
- docs(spec): list OPENSHELL_GATEWAY_LOST in the frozen error codes (78ea260)
- docs(runtime): reconcile AgentOS stop comment with no-removal path in phase 17 (cb03c81)
- docs(observability): 17-05 T3 record S17-b and gateway-lost re-run results (891c7ad)
- docs(observability): 17-04 record O-b and O-d per session as owner choice (3cf9d64)
- docs(observability): 17-04 correct audit.head timing and file in runtime-decision (a5ae315)
- docs(observability): 17-04 record audit.head per session in H2 (2afd9b5)
- docs(phase-16): summary for plan 16-01 (OMPX-02/03/04) (4f5b5ba)
- docs(onboarding): finish phase 15 plan 16 documentation items (58b671d)
- docs(spec): annotate remaining advisory-default lines as superseded by D4 (fc07976)
- docs(spec): annotate the advisory-default lines as superseded by D4 (237048c)
- docs(spec): record the fail-closed default (D4); owner-directed spec edit (fabc4b7)
- docs(onboard): status and down with --workspace work from another directory (e84b39c)
- docs(onboard): status and down need the workspace while a daemon runs; L-D2 active frame (727391f)
- docs(onboard): quickstart and Omp install record from the current build (phase 15) (1f80f7a)

### Maintenance
- ci(release): run the release, publish, rollback, pages and mutation jobs on GitHub-hosted runners (plan 20-02) (5c9ac7e)
- test(release): behavior tests for the ci.yml release decision steps (plan 20-03) (d97c7c5)
- test(live): start each scenario after the previous scenario's host supervisors are gone (plan 19-01) (40a0aec)
- chore(gates): export-usage allowlist for the test-only seams and drop stale entries (phase 19) (4cb5e14)
- test(driver): mark the FakeRuntime override explicitly (plan 19-01) (236324f)
- test(live): drop redundant optional chain on the inspected volume (phase 19, plan 19-01 gap c lint) (52d2428)
- test(live): add scenario 5c and the driver-restart scenario (phase 19, plan 19-01 gap c) (f031064)
- test(live): gate the stopped checkpoint round trip and root device/inode checks (phase 19, plan 19-01 gap b) (93457e5)
- test(checkpoint): cover the stopped-project round trip (phase 19, plan 19-01 gap a) (2dd0008)
- test(fixture): down takes the project (plan 18-11 T1) (85eeccf)
- test(daemon): key the MULTI-03 leftover registry entry by its workspace (phase 18 gap fix) (4ad91be)
- test(daemon): startup line test uses a real leftover entry and record (phase 18, plan 09 T2) (ec94fec)
- test(daemon): close phase 18 plan 18-06 gaps for T1 (g) and OBS-02 (99edfda)
- test(mcp): assert the MCP write reply in the two-project case (phase 18, plan 18-11 T2) (eb6e846)
- test(runtime): pin retry-only contract of gateway-lost hold in phase 17 (e11a283)
- test(live): remove scenario 13's checkpoint so the next run can reuse its id (d46e322)
- build(deps): bump @rivet-dev/agentos-core from 0.4.4 to 0.4.7 (4b73f77)
- test(live): clean each scenario's own state and workspace files (41e890e)
- test(live): pass the pinned workspace to realm metrics (02c902a)
- test(live): run a scenario against the driver's own state root (0192120)
- test(live): carry the host OpenShell registration into each scenario (13e7267)
- test(live): opt-in keep of a scenario's state for diagnosis (6b75278)
- build(sandbox): repin the agentos runner digest for the current source (98fd655)

## [0.3.29] - 2026-11-13

### Changed
- No user-facing changes recorded.

## [0.3.28] - 2026-11-13

### Added
- feat(checkpoint): pin a stopped project in memory for realm checkpoint (RES-04) (455671a)
- feat(checkpoint): add the typed no-daemon signal and the shared workspace entry constructor (835fb9c)
- feat(policy): cap startupBudgetMs at the client up wait in the schema (a7b765c)
- feat(15-07): plain doctor names an absent or invalid config and passes its paths (5b8b401)
- feat(15-07): the daemon passes configPath and driverSocketPath to its doctor (42749a0)
- feat(15-06): one-item report names the config problem keys; DoctorOptions carries configPath, configProblems and driverSocketPath (bb6ed18)
- feat(15-06): gateway runs openshell status; the TLS dial and the daemon's gateway names are removed (35ae71f)
- feat(15-06): driver-socket takes its path and checks the socket and parent owner (78e5292)
- feat(15-06): runtime-roots checks the channel path, canonical form, owner, overlap and config location (819c20a)
- feat(15-04): refuse overlapping explicit roots and describe config problems by key (7bb6316)
- feat(lifecycle): carry the recovered and failed-write codes on the next transition (58c3e23)
- feat(daemon): keep a removal's own code when the listing proves the container gone (c207665)
- feat(observe): count the file-sink lines that went to stderr as logLinesFallback (277b155)
- feat(daemon): count the start-failure scan's non-JSON lines and report the count (92cd86e)
- feat(mcp): answer a line that is not JSON with a parse error (2d548e1)
- feat(daemon): name a failed log close, and count failed teardowns on daemon.stopped (2268202)
- feat(daemon): name each startup removal's cause and each adopted container in daemon.startup (47fbbef)
- feat(driver): log each adoption's kept and removed containers (RES-02) (6fdc7ea)
- feat(session): keep a workspace pin per session (7b511e2)
- feat(phase-19): refuse to adopt a session whose runner cannot be proven gone (row 39) (15c81ea)
- feat(phase-19): add the selected-project checkpoint CLI over the snapshot library (RES-04) (47470e6)
- feat(phase-19): snapshot and restore a workspace with a manifest check, a registry pin and a cross-process lock (RES-04) (c9a59d5)
- feat(phase-19): verify the stored pin before hydration, bound hydration, and serve while sessions hydrate (row 38, D19-7) (a8fa08d)
- feat(phase-19): rebuild the driver registry and respawn supervisors at startup, cut over from the sweep (CS-3, CS-6) (466f1b4)
- feat(phase-19): grant the scratch mount point read-write in the sandbox policy (R3) (3cb0a11)
- feat(phase-19): persist a scratch volume per session and verify its exact mount (R2) (d7094b6)
- feat(phase-19): cut the driver startup over to selective adoption (RES-02) (15cf3a7)
- feat(phase-19): cut the daemon startup over to selective adoption (RES-02) (b3411bc)
- feat(phase-19): adopt verified driver sandboxes beside the destroy-all startup sweep (RES-02) (679aad0)
- feat(phase-19): hydrate an adopted survivor without a second create (RES-02) (87743e7)
- feat(phase-19): verify adopted sandboxes in one shared verdict and select survivors in the startup reaper (RES-01) (e355079)
- feat(phase-18): Omp attach checks the session of a refused up and follows a session switch (MULTI-02, MULTI-03, plan 10) (e7c2cb6)
- feat(phase-18): attribute startup orphan removals to their session and reap registry entries (MULTI-03, plan 09) (c42b312)
- feat(phase-18): CLI addresses each project by its selection (MULTI-02, MULTI-03, plan 08) (b42cb35)
- feat(phase-18): selected dispatch, session down and signal shutdown (MULTI-02, MULTI-03, MULTI-06, plan 06 T2) (bd43453)
- feat(phase-18): per-project sessions, selection resolution and admission (MULTI-02, MULTI-03, plan 06 T1) (552434e)
- feat(phase-18): bind the session's own workspace per request, not the configured pin (MULTI-02, plan 04b) (ff80844)
- feat(phase-18): selection-tagged control requests and per-client detach (MULTI-03, plan 05) (5b90aad)
- feat(phase-18): resolve the driver sandbox mount from the workspace registry (MULTI-02, MULTI-04, plan 04) (276e64e)
- feat(phase-18): aggregate admission ledger and derived maxSessions (MULTI-06, plan 03) (c7469dc)
- feat(phase-18): session identity, workspace registry and runtime stateDir (MULTI-02, MULTI-04, plan 02) (86e5cc2)
- feat(release): publish rollback docs from a validated known-good tag, and drop features removed without revert (REL-03, REL-04) (60b3934)
- feat(release): add a rollback workflow and drop reverted features from the changelog (REL-03, REL-04) (b9658df)
- feat(daemon): log lifecycle, control, and startup events as JSON lines (1829d4f)
- feat(omp): re-attach the plugin after a dropped link, behind REALM_OMP_REATTACH (phase 16, O4) (984d758)
- feat(omp): keep bash for the guard in fail-closed and bound host tool changes (phase 16, OMPX-02/03/04) (2e5e6c5)
- feat(release): add a rollback workflow and drop reverted features from the changelog (REL-03, REL-04) (148559e)

### Changed
- address greptile review feedback (093e34a)
- address greptile review feedback (a508ea2)
- address greptile review feedback (90b00f5)
- address greptile review feedback (f6f7c3b)
- address greptile review feedback (d27c2ed)
- address greptile review feedback (5d224b5)
- refactor(lifecycle): move session-state, bounds and adoption out of the controller (6bf1628)
- refactor(driver): move compute-driver helpers into create, state and output modules (451414f)
- refactor(daemon): split startup maintenance and seams out of daemon.ts (f813448)
- refactor(driver): move sandbox tree guards out of lifecycle.ts (fc72a7f)
- refactor: split host-binary checks and re-attach policy out of large modules (bcfabcb)
- refactor(driver): add one shared containment guard module (3068e6c)
- refactor(phase-19): one process-identity parser, a lock that is never empty, and REALM_NOT_ACTIVE from the library (6b929f5)
- refactor(quality): assert the dialers resolve with doesNotReject instead of a type cast (f746474)
- refactor(quality): share one dial, one sleep and one LibpodClient constructor; reject with catalogue codes (fe5c20e)
- refactor(agentos): give the backoff wait its own helper, so settle always has a timeout (680ef47)
- refactor(audit): drop export from readTailHead, which only its own file uses (7c044b6)
- refactor(audit): share leaf and node hashing between the chain and the anchor (334c1ad)
- refactor(runtime): remove qualified unused loader and refusal seams (4de1b4a)

### Fixed
- fix(omp): report a delivered write whose reply is lost or malformed as unknown outcome (95494ab)
- fix: close defects from the codebase quality audit (89aba92)
- fix(omp): refuse guarded calls when the daemon status cannot be read (CR-01) (38d5778)
- fix(checkpoint): require name and label absence before restore (dd568c6)
- fix(release): smoke-check repair tarball before handoff (75631f4)
- fix(omp): disclose host-tool guard limits (63f4262)
- fix(daemon): read the start-failure log by identity so a rotation cannot hide a failure (5c79211)
- fix(cli): name the failing config key when a state-directory command cannot load the config (eb056f1)
- fix(15-06): route the gateway status argv through openshell.ts and move runtime option building out of checks.ts (8d0be55)
- fix(daemon): pass the gateway CA into a spawned daemon (e34da60)
- fix(audit): report a listing error with no catalogue code as AUDIT_WRITE_FAILED (708cca0)
- fix(daemon): close the startup cause set in the type, and test the label-mismatch cause (b62f2e1)
- fix(audit): count an unparseable log on each start without rescanning it (5c12560)
- fix(driver): satisfy the export-usage gate after the adoption cause set (9b7a82a)
- fix(audit): count an unparseable audit line as a failure of its log (682e6df)
- fix(daemon): treat every dial failure but a refusal or a missing path as unknown (52300a3)
- fix(audit): keep pre-chain logs continuing past the lookback (D-1702) (6641d34)
- fix(audit): fail closed on an unparsable chain tail line (164282d)
- fix(daemon): refuse the start when the socket probe times out (6cf801e)
- fix(doctor): name the catalogue code in driver, gateway and andaUrl check details (2e80985)
- fix(fs): count a refused exclusion audit line as a failure (4a924d1)
- fix(driver): refuse a create whose stale check cannot read the directory with the read's code (17d3abc)
- fix(runtime): route runner dispose failures to the fixed line and fail a rejected backoff wait (7c45667)
- fix(mcp): name the code on the malformed-line diagnostic (cf897ae)
- fix(cli): print the catalogue code on stderr for anchor, down, audit and checkpoint refusals (8f3421f)
- fix(daemon): carry the probe code on a start timeout and the refusal code on startup (baba70b)
- fix(lifecycle): keep a stop-owned overtaken failure for the next destroy (4ac65e3)
- fix(observe): keep the log open when the tail probe fails (e068496)
- fix(daemon): keep new events out of the closed list and count delivered request lines as delivered (2d5604f)
- fix(audit): count reconcile run failures and carry sweep codes into the startup report (d7c16ce)
- fix(driver): write cause lines apart from refusals (89b9e62)
- fix(audit): record sweep and reconcile failures with their codes, and mark a failed listing incomplete (120b4f3)
- fix(driver): record refusal and cleanup codes, and refuse DeleteSandbox during the rebuild (72691ca)
- fix(runtime): carry the cleanup cause through agentos stop and start (4e82fb4)
- fix: fail closed on an owner that cannot be proven gone, and report unreadable audit directories (87459fd)
- fix(daemon): report startup and stop failure codes instead of dropping them (d3bbafc)
- fix(observe): count log drops by category instead of discarding them (cb03d46)
- fix(checkpoint): open every checkpoint source without blocking (31d74ce)
- fix(session): let up bind a replaced directory instead of refusing it (6a27a81)
- fix(checkpoint): keep the lock tombstone on any link failure, climb only on ENOENT, clear partial checkpoints (bd9aa8c)
- fix(driver): hold List, Get and Watch until the registry is rebuilt (b6138ad)
- fix(checkpoint): resolve a stopped project's workspace from its pin (47ab96c)
- fix(daemon): pin the workspace on up and keep the pin across down (4a7f2e8)
- fix(checkpoint): settle a rejected in-flight start before dropping its share (881bc07)
- fix(cli): exit explicitly after a checkpoint command writes its output (ed56d79)
- fix(checkpoint): refuse a non-regular manifest without blocking (fde798b)
- fix(gate): exempt public-signature exports from the export-usage gate (abdab8b)
- fix(checkpoint): bound cleanup waits and report committed-work cleanup as warnings (0c5abbd)
- fix(phase-19): hold the session's checkpoint lock for every sandbox start (row 58, RES-04 quiescence) (60c35c3)
- fix(phase-19): recover a restore that crashed after a snapshot-only name moved in (RES-04) (967ff98)
- fix(quality): name a missing allowlisted file in the module-size message (d218b2d)
- fix(phase-19): keep the create contract, narrow the attach refusal, pin the scratch options, keep the driver sweep (R2) (59f0fc7)
- fix(quality): log a non-RealmError listener failure as listener_error; pin the CI skip policy and the spawn-env signal (1cdd511)
- fix(phase-18): clear lint errors in plan 06 to 11 code and tests (5ddc95e)
- fix(docs): keep GitHub expressions in inline code from interpolating on the site (b7b66a5)
- fix(driver): refuse secret-entry removal outside the secret directory (e689071)
- fix(audit): report a typed anchor-check error by its code, not as unreadable (343cba6)
- fix(doctor): verify the gateway certificate against REALM_DRIVER_GATEWAY_CA (4909fc4)
- fix(anda): log a failing bridge listener with its catalogue code (Q0-012) (a559e68)
- fix(observe): put the up correlation id on tool-call audit lines (OBS-02, O-g) (3a6decc)
- fix(audit): read the audit head from the file tail (OBS-02) (4eba167)
- fix(daemon): log control refusals for unrecognized lines (OBS-02) (757a6b2)
- fix(daemon): write entry records to the rotating daemon.log sink (a044d12)
- fix(audit): redact NAME=value in linear time (1fa6c98)
- fix(onboarding): safely initialize roots and expose doctor repairs (3e53dcf)

### Documentation
- docs(12): record current Phase 12 verification state (ecfdba3)
- docs(phase-12): reopen HARN-02, HARN-04 and OMP-05 pending current-source live evidence (a6e947e)
- docs(12-03): summary for the HARN-02 registered-write tests and guard alignment (86ee9b9)
- docs(omp): describe the guard suite cases after the owner ruling (17a7900)
- docs(12-02): summary for the CR-01 unreadable advisory status fix (422e043)
- docs(omp): describe the refusal on an unreadable advisory status (82d8654)
- docs: redact host-local paths in evidence references (check:docs) (571d474)
- docs(quick-261108-puz): reconcile milestone evidence (7ade102)
- docs(quick): record checkpoint and driver diagnostics (759187e)
- docs(quick): record verified Omp and release fixes (6aa5091)
- docs(verification): refresh phases 13 through 17 evidence (f625453)
- docs(quick-261108-puz): Reconcile the v3.0 planning records with the integration line: stale STATE progress, REQUIREMENTS checkboxes, phase 13, 14, 17, 18, 19 and 20 verification and held-owner notes, scenario counts in AGENTS.md, README.md and openshell.md, and the live window results (f581e5c)
- docs: reconcile runtime logging and live suite descriptions (09ec888)
- docs(quick-261108-q1v): Fix three live-suite test defects found by the first non-gateway window: scenario 5 marker cleanup, scenario 5b audited write before the stop, scenario 6 metrics with the workspace argument (daef02d)
- docs(quick-261108-qkn): Fix gateway live scenario metrics workspace selection and stale log rotation comment (131b4a9)
- docs(quick-261108-ncc): Live scenarios 5b and 5c and the audit-pair validator (Phase 14 and 17 live suite) (c39abe6)
- docs(quick-261108-ncb): Rewrite live scenario 5 to the startup re-adoption behaviour (Phase 14 and 17 live suite) (21693b1)
- docs(quick-261108-nci): Drop actions write from the mutation workflow by cherry-picking 33dd980 (QR-08, D-1308) (b16a828)
- docs(quick-261108-ovn): Pin the in-place truncation branch of the start-failure reader (Phase 17, OBS-02): a test-only change (c05cc22)
- docs(quick-261108-nch): Phase 20 offline release-script coverage: rollback script and changelog fixtures (REL-03, REL-04) (520eba7)
- docs(quick-261108-ncd): Close the offline Phase 17 gaps: rotation-aware startup reader, anchor export, audit tests (9ee3d81)
- docs(quick-261108-ncf): Pin the daemon invalid log level warning in test/daemon/main.test.ts (Phase 17 gap 2) (52388dd)
- docs(quick-261108-nca): Commands that cannot load the config name the failing key and point at realm doctor (097256f)
- docs(quick-261108-ncg): Finish the QR-05 timing migration: caps and the two blind sleeps (Phase 13) (6784dbb)
- docs(quick-261108-nc8): realm checkpoint pins the workspace itself for a stopped project (RES-04 owner decision) (f1e3cac)
- docs(quick-261108-nc7): Cap policy startupBudgetMs at the client up bound in the schema (Phase 18 owner item b) (91d4afe)
- docs(15-09): record post-verification correction in summary (d22aa5d)
- docs(15-09): replace false driver-restart reap claim with adoptSurvivors behaviour (8d4d9c0)
- docs(15-09): add plan summary, update state and roadmap (252367c)
- docs(15-09): name spawn-env.ts and runtime-checks.ts in the layout (f6e547b)
- docs(15-09): date the eleven-item doctor record (4daa9ce)
- docs(15-09): describe the three runtime doctor items and the driver-roots cutover (bc4989d)
- docs(15-09): name secretRoot and sandboxStateRoot in the runtime config section (a6470d2)
- docs(15-07): drop a host-local path from the summary (e894e6e)
- docs(15-07): add plan summary, update state and roadmap (fe73e12)
- docs(15-08): add plan summary, update state and roadmap (c2c755b)
- docs(15-08): correct the live suite header; the driver roots live in the scenario config.json (4cd8cc7)
- docs(15-06): correct summary after orchestrator verification (54deb09)
- docs(15-06): update state and roadmap for plan 06 (7f6ef64)
- docs(15-06): add plan summary (621a288)
- docs(15-05): update state and roadmap for plan 05 (f0412bd)
- docs(15-05): add plan summary (196f676)
- docs(15-04): update state and roadmap for plan 04 (84d63bc)
- docs(15-04): add plan summary (93455cb)
- docs(15-03): complete plan 03 summary, state and roadmap (b2803b8)
- docs(15-03): add the doctor sentence to the policy-reference Upgrading subsection (0643ad3)
- docs(15-03): name the doctor and its exit code in the README Upgrading paragraph (5402dcb)
- docs(15-02): update state and roadmap for plan 02 (866d509)
- docs(15-02): add plan summary (092844d)
- docs(15-01): update STATE and ROADMAP for plan 15-01 (7aa759d)
- docs(15-01): complete the default-policy-mode reconcile plan (6afaade)
- docs(omp): move the plugin tool-list observation out of the enforcement spike section (17d0355)
- docs(integration): record which removal-code result reaches a log (43b6ead)
- docs(integration): record the 2026-11-07 rulings on the open runtime-decision items (30ece2e)
- docs(integration): correct the item 2 ruling's premise and scope the RES-02 ruling (c6d0ccd)
- docs(integration): correct the RES-05 record for scenario 11 and the scenario 5 checks (0ece29d)
- docs(integration): record the round 13 ruling on the RES-05 items not authored (3d2b167)
- docs(integration): correct the scenario 5 note for the adoption expectations (c6b28de)
- docs(integration): record the round 13 rulings for audit item 2 and RES-02 (4b29d25)
- docs(integration): record the refused subagent yield as an OMPX-03 finding (3cea96b)
- docs(integration): point the Adopted definition at the pin and runner checks (D19-7, D19-8) (048904b)
- docs(integration): correct the S11 warm attribution and record the 2026-11-06 runs (6db9f23)
- docs(integration): align the phase 19 adoption clause to the openshell labels (D19-1) (c375f2c)
- docs(audit): align the parseLine comment with the item 15 refusal (e15fc8b)
- docs(integration): record the owner's acceptance of the torn-tail consequence (item 15) (528ddf5)
- docs(integration): record the S11 lever run on Omp 18.16.0 (scripted, proxied) (57e7fdf)
- docs(integration): correct the item 12 note: phase 18 plan 06 is already in this branch (0e3e700)
- docs(integration): record the phase 18 overlap in the item 12 note (322ae6a)
- docs(integration): correct the HARN-03 attribution and record the llama.cpp discovery port (0477035)
- docs(integration): record the bounded HARN-03 probe on Omp 18.16.0 (a341199)
- docs(integration): record the owner rulings of 2026-11-06 for items 9, 12, 15 and D19-1 (be253b8)
- docs(runtime): state the refused exclusion-line failure and reword owner item 3 (d918e45)
- docs: name the export gate in the layout and record the silent-path decisions (30f7ae2)
- docs(runtime): record the review fixes and the owner items of 2026-11-05 (4c1af71)
- docs: correct stale source paths and check:gates lists (ef4f897)
- docs(runtime): restore the D19-5 readiness clause and record the restart recovery route in D19-10 (d5e7dcc)
- docs(runtime): record D19-10 for the workspace pin and update the layout (eb26673)
- docs(openshell): record the open question on UNAVAILABLE during reconcile (125ecd2)
- docs(checkpoint): document realm checkpoint, its refusal codes and its limits, and record D19-9 (092c255)
- docs(cli): correct the checkpoint known-gap comment now that the start lock closes the race (2a73d9b)
- docs(agents): list the round 4 paths, correct the D19-8 runner sentence, and put D19-6 in order (79225d8)
- docs(phase-19): record the RES-04 spike and select a copy with a manifest check (D19-6) (966fdf7)
- docs(agents): record the module-size ratchet in the Commands, Layout and Conventions (83e3e0a)
- docs(phase-18): correct the T2 deviations to match the tests (8e14a09)
- docs(phase-18): record the final gate run, plan status and held items (6ef2bf2)
- docs(phase-18): cleanup residue check names the scenario's own sandboxes (b1378dd)
- docs(phase-18): document per-project sandboxes, selection, switch rule and status (plan 12) (a7f2ce2)
- docs(phase-18): replace host paths in lane summary with repo-relative references (5ba3421)
- docs(phase-18): clarify 18-06 T1 case (m) reservation wording (84b6ed5)
- docs(phase-18): record the lane run status; plan 06 BLOCKED at T1 (MULTI-01..06) (ea6feea)
- docs(phase-18): add waitMs to the withSessionLock signature in plan 06 (fe0c231)
- docs(phase-18): apply the review fixes to the admission design and record the final plan-check verdict (d521561)
- docs(hosts): name REALM_DRIVER_GATEWAY_CA among the doctor gateway inputs (cb1ef3c)
- docs(core,contract): document every export of src/core and src/contract (7314650)
- docs(phase-18): record the per-project session contract (MULTI-01..06, plan 01) (4bfca1a)
- docs(phase-18): apply plan-check round 9 to session plans (f9dbc54)
- docs(phase-18): serialize admission per session id in plan 06 (4deee5e)
- docs(phase-18): reword plan 12 external-gate ordering so the frontmatter parses (fa98fcc)
- docs(phase-18): apply plan-check round 7 step 5 release justification (fd6b587)
- docs(phase-18): apply plan-check round 6 fixes to session admission (2fedd99)
- docs(phase-18): apply plan-check round 5 fixes to up admission (e036fac)
- docs(phase-18): fix up admission reservation and selection plan text (8962b53)
- docs(phase-18): apply plan-check round 3 fixes (56be821)
- docs(phase-18): fix five plan-check blockers and one external gate (ebf55f3)
- docs(phase-18): fix plan 03 memory-term case and host-misfit stop rule; record owner decisions D18-1 and D18-2 (17f0b26)
- docs(phase-18): apply owner rulings for C1, C2 and C7 (8d1c0f9)
- docs(release): describe the build and publish jobs, attestation and rollback (8782614)
- docs(omp): record the owner rulings on the audit head, the unreadable warn and driver-only loss (6902860)
- docs(omp): document the OBS-02 logs, audit.head, and the open decisions (9e6ed08)
- docs(state): record the run's decisions, kickoff, and phase 13-14 evidence (1fa69c1)
- docs(state): defer phase 12 verification gaps (owner decision) (d475923)
- docs(release): describe the build and publish jobs, attestation and rollback (a6eb46b)

### Maintenance
- test(live): scenario 5 asserts the destroyed-stray notice after the restart (73c99e4)
- test(omp): treat an exited process's /proc read as not alive (8b626f8)
- ci: run the PR gate jobs on GitHub-hosted runners (82a25d6)
- test(omp): align the native guard cases with the owner ruling (C4, C4b) (f2e1e9e)
- test(omp): cover registered writes through the real dispatcher (HARN-02) (bff9168)
- test(omp): pin the owner ruling on an unreadable advisory status (19c86b1)
- chore(check): allowlist five lane-added D-1306 test-only seams so check:gates passes (9181e80)
- test(omp): state Omp's text-part separator in the O2 read-back assertion (6a6635e)
- chore(cli): drop unwired config-problems and its refusal test; origin/main refusal wording is the shipped behavior (6d98e22)
- test: take backlog versions of three lane tests that target APIs absent from backlog source (6f18cb7)
- chore: stop tracking node_modules re-added by recovery WIP snapshot (f641413)
- chore: drop stray node_modules symlink carried in wave9 WIP snapshot (0da7ded)
- chore(wip): preserve uncommitted worktree changes from gsd/autonomous-phase18-gap (55832e6)
- chore(wip): preserve uncommitted worktree changes from gsd/v3-integrate-p19 (5264d20)
- chore(wip): preserve uncommitted worktree changes from wave9-integrate (was integrate/omp-18142) (ff2df3c)
- chore(wip): preserve uncommitted worktree changes from recovery-oct31 (was swarm/realm-v3-recovery-oct31) (96bce71)
- test(driver): distinguish workspace registry refusal causes (315b4fd)
- test: fix live gateway metrics workspace (e9e0c39)
- test(live): fix three production-suite defects found by the first non-gateway window (a8cee97)
- test(live): add scenarios 5b and 5c and the audit-pair validator (9cdbe8e)
- test(live): rewrite scenario 5 to startup re-adoption (a833ece)
- ci(mutation): drop unneeded actions write permission (9e2142f)
- test(daemon): pin the in-place truncation branch of the start-failure reader (OBS-02) (b9cd28c)
- test(release): cover rollback shell steps and changelog removal fixtures (27c9782)
- test(audit): pin the unreadable-file exit and the audit head look-back boundaries (6735d4b)
- test(audit): pin merkleRootOfLeaves against roots computed with node:crypto (74ce823)
- test(daemon): pin the invalid REALM_LOG_LEVEL warning on the request log (94590fd)
- test: tolerate a process that exits before the safety-net SIGKILL in omp-live-helpers (26e9470)
- test: observe the daemon health probe through a hand-fired interval instead of sleeping 12 s (98a20e7)
- test: scale the outer timeout caps of three timer suites with testTimeout (e46b4b1)
- test(15-07): pin the CLI spawn environment and the one-item config report (1514106)
- test(15-08): pin the live suite's roots from the config file, the loader-refused gate reason and the scenario config (ONB-03) (3ac8949)
- test(15-05): prove the allowlisted environment through runCli up with the default spawn (7501c37)
- test(15-05): pin daemonSpawnEnv selection and stale root on both start paths (7fa5b46)
- test(15-04): pin the driver config-home resolution and the absent root variables (05312cd)
- test(15-04): daemon start refuses an overlapping explicit root before startDaemon (067e448)
- test(15-02): assert check:docs wiring and repo tree pass the default-mode guard (3ec9398)
- test(15-01): correct the comment on which CLI path reads the policy file (490783c)
- test(15-01): pin the schema mode default and the loader provenance contract (ea4d00d)
- test(runtime): the sweep keeps a lost reply's code when its container is gone (35ecd47)
- test(daemon): inject the log sinks' file system, and test the close failure and the fallback count (8247796)
- test(live): make scenario 11 reach the verifier, and check the stray in scenario 5 (8d11af3)
- test(live): author the RES-05 scenarios and migrate scenario 5 to adoption (9b11336)
- test(omp): point the proxied runs at llama.cpp 8080 for HARN-03 (owner lever) (21ea64f)
- ci(mutation): drop actions write from the job permissions (5a78c67)
- test(observe): assert the REALM_LOG_LEVEL warn line (P17-O4) (bd1aa12)
- chore(gate): drop the stale DaemonPresence export-usage allowlist entry (d0dd220)
- chore(gate): run the export-usage gate in check:gates (E-11) (b61fa8a)
- chore(ratchet): retire the compute-driver entry and lower the controller ceiling (f815416)
- chore(ratchet): retire allowlist entries for the split modules (cb1d91c)
- test(mutation): give the baseline campaign headroom (4d7d277)
- test(driver): reword the residual sweep wording (3a7ed99)
- test(daemon): assert the hydration budget ordering directly (2a84343)
- chore(quality): re-measure the module-size ceilings on the merged candidate, and record D19-8 (f2f64f5)
- chore(quality): gate src module size with a ratchet allowlist (6768a0d)
- test(phase-18): two-project live scenario with derived sandbox names, skipped by default (MULTI-04, MULTI-05, plan 13) (b18b20e)
- test(phase-18): two projects on one daemon across the CLI, MCP, ACP and Omp paths (MULTI-03, MULTI-05, plan 11) (7eb19f7)
- test(phase-18): pin proofs for symlink, nested, sibling, rename-aside and relative roots (MULTI-02, MULTI-05, plan 07) (e2baed6)
- test: satisfy the lint rules on the Q0-001 and Q0-009 tests (83b2545)
- chore(scripts): hold check:exports out of npm scripts until the owner decides the public-signature rule (a6ab242)
- test(anda): assert the listener diagnostic as one structured record (66d315e)
- test(check): gate src exports that no other file imports (Q0-007) (06ff73a)
- test(fs): fail the cross-device sweep test on CI instead of skipping (Q0-015) (a710667)
- test(daemon): read the spawn env child file only after its rename (Q0-014) (5ca26cc)
- ci: skip a release in build only when it is published with every expected asset (e2c3761)
- ci: create releases as drafts and publish them only after every asset is uploaded (a2f94da)
- ci: make publish retries idempotent, check ancestry first and use one release date (b29db2e)
- ci: regenerate the release commit in publish instead of applying build output (9752048)
- ci: split the release job into an unprivileged build job and a publish job (REL-01, REL-02) (cbec121)
- test(runtime): hold OBS-04 overtake probe deadlines so a loaded host cannot time them out (f3e76ee)
- test(check): fail real tarballs that omit host snippets and prime-agent guides (e8e0eeb)
- test(live): assert recordsDeleted in the startup reap line helper (CRASH-04) (652919a)
- test(live): assert the OBS-02 request log and correlation join in scenario 6 (6ae7530)
- test(audit): pin fail-closed oversize appends and over-bound chain tails (2640681)
- test(omp): add fake-backed consumer controls and bounded guard evidence (phase 16, OMPX-02/03/04) (2af03b6)
- test(omp): ignore the coverage env in the spawned-child assertion (d3dffb5)
- test(omp): repair native create and isolate measured tool traces (31f3185)
- ci: skip a release in build only when it is published with every expected asset (cd87368)
- ci: create releases as drafts and publish them only after every asset is uploaded (14d2fc3)
- ci: make publish retries idempotent, check ancestry first and use one release date (ac972e4)
- ci: regenerate the release commit in publish instead of applying build output (61032cf)
- ci: split the release job into an unprivileged build job and a publish job (REL-01, REL-02) (da68a18)

## [0.3.27] - 2026-11-02

### Added
- feat(omp): forward the registered write to a reachable daemon while the realm is inactive, and refuse when unreachable (phase 16, OMPX-04) (4cea401)
- feat(audit): verify --anchor against realm anchor records by lineCount and Merkle root (phase 17, OBS-01) (d91deb0)
- feat(tools): record the sha256 of a write's input on its admission line (phase 16, OMPX-05) (6639cf6)
- feat(audit): wire checkpoint verification into realm audit verify with --file, --session, --head and --anchor (phase 17, OBS-01) (1fa8f1b)
- feat(omp): hide the same-name Realm write while disconnected in advisory mode, and restore built-ins on drift (phase 16, OMPX-02, OMPX-03, OMPX-04) (b0055ae)
- feat(daemon): write startup and early-failure lines as JSON with ts, event and code (phase 17, OBS-02) (2e48073)
- feat(audit): name the successor line and verify tail loss, prefix change and legacy lines (phase 17, OBS-01) (2aafd01)

### Changed
- refactor(runtime): remove qualified unused loader and refusal seams (a884c7d)

### Fixed
- fix(doctor): report a created state directory before its open can fail (fcb3d56)
- fix(audit): read unparsed lines in one scan and stream the anchor prefix (59804f5)
- fix(omp): keep a refused attach only for the daemon's own root (ea486f4)
- fix(runtime): a permission error on the driver socket is no answer, not driver loss (5a68eea)
- fix(omp): show the refusal code when up is refused with a live daemon (dccd974)
- fix(omp): never spawn the daemon under a Bun host (600d1a7)
- fix(omp): load the realm plugin inside the compiled Omp binary (27891df)
- fix(runtime): an unprobeable driver socket is not driver loss (76a5dc0)
- fix(runtime): report a compute driver that does not answer as OPENSHELL_GATEWAY_LOST (a24cdc2)
- fix(onboarding): safely initialize roots and expose doctor repairs (b6eaf27)

### Documentation
- docs(omp): describe the refused-up rule and its pre-upgrade case (618a579)
- docs(omp): the pinned root is the directory itself; a subdirectory is refused too (069b73b)
- docs(omp): a session outside the pinned root is refused with POLICY_DENIED (0aba1ea)
- docs: name REALM_DRIVER_SOCKET in the live prerequisites; realm up, then /realm-retry (b26b062)

### Maintenance
- test(omp): kill the MCP child when its exit deadline is missed (df728fd)
- test(omp): ignore the coverage env in the spawned-child assertion (5527882)
- test(omp): start the OMPX-05 Omp in the pinned project (8196485)
- test(daemon): wait for the spawn-env probe's complete output (c522c74)
- test(omp): add the gated real-stack OMPX-05 case and export its shared live helpers (phase 16) (beb2a28)
- test(omp): repair native create and isolate measured tool traces (6444eb2)

## [0.3.26] - 2026-10-30

### Documentation
- docs(omp): record the live isolated-profile plugin install (ONB-05) (#45) (685f3f3)

## [0.3.25] - 2026-10-30

### Documentation
- docs: state the fail-closed default and the containment limit accurately (ONB, DEF-02) (#44) (713a3db)

## [0.3.24] - 2026-10-30

### Added
- feat(omp): register the five Realm tools and enforce the fail-closed allowlist (phase 16) (#42) (4e714b8)

### Maintenance
- test(omp): rescope the no-network claim to the loopback stub with one recorded exception (#41) (318f2cb)

## [0.3.23] - 2026-10-30

### Added
- feat(doctor): report each driver root once and add the safe state-directory fix (#39) (db2f966)

## [0.3.22] - 2026-10-30

### Documentation
- docs(runtime): record per-project sessions and the reaper decision before the code (#36) (0d299a0)

## [0.3.21] - 2026-10-30

### Changed
- Drive the gsd-autonomous milestone through every remaining ROADMAP.md p… (#37) (19f234f)
- Drive the gsd-autonomous milestone through every remaining ROADMAP.md p… (#38) (01f72f3)

## [0.3.20] - 2026-10-30

### Maintenance
- test(integration): live evidence for phase 17 (scenarios 5, 6, 10) (#34) (5292d2c)

## [0.3.19] - 2026-10-30

### Changed
- refactor: drop the export keyword from self-only exports (phase 13, QR-06 slice 2) (#35) (9376984)

## [0.3.18] - 2026-10-30

### Added
- feat(daemon): expose metrics over the control socket (#33) (0ecd784)

## [0.3.17] - 2026-10-30

### Added
- feat(daemon): log one correlation id for each up and tool call (#32) (7e122b3)

## [0.3.16] - 2026-10-30

### Fixed
- fix(daemon): write the startup report as a daemon.startup JSON record (#31) (50fe21f)

## [0.3.15] - 2026-10-30

### Fixed
- fix(daemon): report start failures as daemon.failed JSON lines (#30) (f27e70e)

## [0.3.14] - 2026-10-30

### Added
- feat(runtime): read sandbox roots from config and allowlist the daemon environment (#29) (4037f84)

## [0.3.13] - 2026-10-30

### Maintenance
- ci: add a scheduled non-blocking mutation run (#27) (28be68b)

## [0.3.12] - 2026-10-30

### Added
- feat(audit): chain each line and add realm audit verify (#28) (c898823)

## [0.3.11] - 2026-10-30

### Maintenance
- test: add the three-case Omp write-guard suite (#26) (96fd339)

## [0.3.10] - 2026-10-30

### Added
- feat(observe): add the JSON logger, file sink and metrics registry (#25) (82e3928)

## [0.3.9] - 2026-10-30

### Added
- feat(runtime): add OPENSHELL_GATEWAY_LOST and tell a lost gateway from a dead runner (phase 17, part 1) (#22) (a3f87df)

### Maintenance
- chore: add the export reference analysis and drop self-only exports in the quiet directories (phase 13, part B-exports, slice 1) (#16) (edb8555)
- test: make six recurring load-sensitive tests deterministic (phase 13, part B-2) (#20) (aab94af)
- test: add the scripted-provider Omp harness and the enforcement spike (phase 12, part 1) (#21) (3f5c035)
- ci: enforce the coverage floors on the Node 22 leg (#24) (995a2cc)

## [0.3.8] - 2026-10-29

### Fixed
- fix(daemon): a connection error on a served socket must not stop the daemon (#23) (aabeece)

## [0.3.7] - 2026-10-29

### Maintenance
- ci: add the coverage ratchet script and print its report on the Node 22 leg, report-only (phase 13, part B-coverage) (#18) (d79a8be)

## [0.3.6] - 2026-10-29

### Added
- feat(daemon): sweep and reconcile at start, log the reap and show a notice (phase 14, part 2) (#15) (5719f81)

## [0.3.5] - 2026-10-29

### Security
- security!: default the policy mode to fail-closed (phase 15, part 1) (#19) (84f335b)

## [0.3.4] - 2026-10-29

### Maintenance
- test: add property tests for the canonicalizer and the policy parser, with fast-check (phase 13, part C-props) (#17) (9ef8b04)

## [0.3.3] - 2026-10-29

### Added
- feat: add the crash-safety libraries, the lost-container retry and the daemon cause code (phase 14, part 1) (#11) (157ebfe)

## [0.3.2] - 2026-10-29

### Maintenance
- test: replace fixed-timeout waits with injected clocks, gates and a scaled-timeout helper (phase 13, part B) (#14) (15a3651)

## [0.3.1] - 2026-10-29

### Maintenance
- ci: audit production dependencies, add Dependabot and smoke the release tarball (phase 13, part A) (#12) (fe76536)

## [0.3.0] - 2026-10-29

### Documentation
- docs: start milestone v3.0 Containment by Default (#10) (6fe70ee)

## [0.2.3] - 2026-10-29

### Documentation
- docs(omp): record the lifecycle findings and add a runbook (#9) (b3e90e3)

## [0.2.2] - 2026-10-29

### Maintenance
- chore(milestone): archive milestone v2.0 and record its audit (#8) (be10b1e)

## [0.2.1] - 2026-10-29

### Fixed
- fix(omp): wait for a daemon that holds the socket instead of spawning over it (f70c236)
- fix(mcp): serve the legacy initialize era beside the modern one, with spec-shaped results and descriptors (edb28e5)
- fix(omp): tolerate the daemon's bind race the way the CLI does (b93d1d8)
- fix(acp): advertise the package version instead of 0.0.0 (8620576)

### Documentation
- docs: record the MCP protocol eras, the real-host evidence and the descriptor rule (6906676)
- docs(core): correct the error catalogue header count (4b52015)

### Maintenance
- test(mcp): pin the element type of the exec argv descriptor (8e22802)

## [0.2.0] - 2026-10-29

### Added
- feat(release): list the version files, omit planning commits and write release assets (943e15e)
- feat(driver): pin the host supervisor by digest and report host binaries and the ptrace scope in realm doctor (f8f368a)
- feat(hardening): deny nested user namespaces and the mount family, and verify 11 more container properties at create (7cc2765)
- feat(driver): run the in-container runtime as the main process, with no exec route (20a81b6)
- feat(driver): start the in-container runtime on the built-in path (217c157)
- feat(driver): advertise the isolation-backend capability and accept the configured backend only (7aa12d1)
- feat(isolation): accept the gateway's launch material and store it in the secret root (df29a10)
- feat(isolation): answer DiscoverPolicy as the supervisor's startup requires (835c385)
- feat(isolation): bind handles in OpenBoundary and pin the gateway identity (0d6e7ec)
- feat(gateway): render the supervisor isolation backend section (dbea9e8)
- feat(driver): start the isolation backend in the driver process (686244a)
- feat(isolation): verify the supervisor bearer and serve Attach (237d743)
- feat(isolation): bind handles to a sandbox and invalidate them on delete (f4c78ac)
- feat(isolation): add the isolation protocol protos and the backend skeleton (1228c0b)
- feat(driver): add the compute driver process entry (4c5b1da)
- feat(driver): serve the ComputeDriver over a user-only unix socket (fae17e2)
- feat(driver): implement the ComputeDriver service with profile-checked create (440fe97)
- feat(driver): add the pinned admission acknowledgement and the gRPC status table (184d5d1)
- feat(runtime): remove launch and active files on sandbox delete (ad6222c)
- feat(runtime): harden the container lifecycle for phase 9.3 (1f714ac)
- feat(sandbox): add the native enforcement helper and its image definition (497b63f)
- feat(runtime): render the production gateway profile with TLS and JWT tables (d54e051)
- feat(runtime): add the AgentOS sandbox driver and key sandboxes by OpenShell labels (0a5e208)
- feat: host adapter bundles, MCP startup fix, and opt-in devnet anchoring (H1) (b7e9e1c)

### Changed
- refactor(anchor): give AnchorError a catalogue error code (3b0c15d)
- refactor(driver): remove the vendored protos that only the registered backend used (05bf7c0)
- refactor(runtime): require the image ref on sandbox create and trim stale comments (10032c9)
- refactor(sandbox): remove the retired realm helper and its image stages (c0a071b)
- refactor(runtime): make the session sandbox the only sandbox and drop the workload command from the runtime config (2007997)
- refactor(isolation): remove the registered backend code the built-in path makes dead (edb1053)

### Fixed
- fix(ci): dispatch Pages when the tip of main is a release commit (2b468a7)
- fix(acp): serve the tool method as the spec-reserved _realm/tool and advertise it (86bcb36)
- fix(agentos): do not let a check made during the initial start hold the supervisor (17cba3f)
- fix(anchor): turn audit log read failures into a controlled AnchorError (c3a65d4)
- fix(agentos): make a failed probe terminal, as the amended RT-04 says (0813010)
- fix(driver): claim the socket before the startup sweep and refuse creates until it resolves (1c029bc)
- fix(control): let the up request outlast the default startup budget (993e294)
- fix(session): refuse a sandbox whose mounted root is not the policy-approved workspace (94b401d)
- fix(image): exit 2 for a copy failure that is not an absent file, and refuse bad arguments before podman runs (482ca81)
- fix(doctor): read the driver's supervisor pin exactly as the driver does (6faf200)
- fix(doctor): bound the host binary digest separately from the process probe (cac8420)
- fix(libpod): send rlimit types in the form the engine's REST API expects (074f28e)
- fix(driver): bound the gRPC shutdown so SIGTERM exits within a grace period (cce4438)
- fix(egress): refuse private and special IPv4 literals in every notation (363bcae)
- fix(daemon): move the session to error when the AgentOS runner dies (1f99c97)
- fix(fs): pin the atomic write's directory by descriptor, fsync audit lines and widen the credential deny list (45aa633)
- fix(driver): reclaim the state and secret directories of a sandbox whose container is gone (d2db549)
- fix(tools): run exec and write on an active session that has no Anda bridge configured (82e099e)
- fix(runtime): force-remove leftover realm containers within the sweep bound (3a16a46)
- fix(runtime): check the sandbox name length after the create-time configuration checks (abe8b86)
- fix(runtime): refuse a session whose sandbox name exceeds the gateway's 19 character limit (3faf43a)
- fix(runtime): give the slow libpod info call its own 30 second timeout (a20abd6)
- fix(sandbox): point the sandbox resolver at the runtime's DNS relay (4671467)
- fix(hardening): verify the keyring syscalls are denied from the container's OCI seccomp config (f33e9d9)
- fix(hardening): read the seccomp profile from HostConfig.SecurityOpt, where Podman 5.7.1 reports it (24c9fd1)
- fix(driver): run sandboxes under Podman's default seccomp profile with the keyring syscalls denied (87c6269)
- fix(runtime): allow /dev/null, /dev/zero and /dev/random in the sandbox policy (3d79800)
- fix(runtime): keep the AgentOS heartbeat in scratch space, not in the workspace (6af73ce)
- fix(daemon): bind a session's sandbox state to the driver's state root (61cce5c)
- fix(driver): hold a pinned root for every live container, including after a restart (cc99538)
- fix(core): raise the default startup budget to cover an AgentOS start (799b762)
- fix(driver): refuse a second live sandbox on the same pinned root (ceef799)
- fix(daemon): take the AgentOS sandbox image from the configured digest only (6fc3e58)
- fix(lifecycle): reach active without an Anda bridge when no andaUrl is configured (efe2503)
- fix(hardening): verify zero capability sets from the live process, not KernelCaps (9dc731e)
- fix(runtime): verify sandbox containers with one binding for the driver and the session (9a43f53)
- fix(driver): mount the pinned workspace root and never remove it on delete (4473535)
- fix(check): drop the removed workloadArgv key from the MCP smoke config (54a6928)
- fix(runtime): take the sandbox name from the session and close the stop and create races (d4d778e)
- fix(runtime): delete session sandboxes on stop and close the stop-during-create and overlapping-start gaps (e01dabd)
- fix(driver): disable IPv6 in the sandbox network namespace (57a7692)
- fix(runtime): start the AgentOS runner as a managed exec child after create (cc4fe6d)
- fix(driver): start the supervisor's SSH access on a socket outside every container mount (7902a48)
- fix(driver): set the runtime's low-port sysctl in the sandbox create body (b41889d)
- fix(image): allow the dynamic loader's own soname in the runtime dependency gate (d7caa03)
- fix(driver): stop refusing the built-path create at podman, and log the create refusals by check (6a8b56b)
- fix(driver): observe the supervisor's exit and make delete report what happened (7dda8f1)
- fix(isolation): remove the TLS keys once the listener is confirmed, and check the socket path limit (3ce4f7a)
- fix(driver): require launch material at create, not at validation (538c0ef)
- fix(isolation): match the gateway's launch-material encoding and log refusals by check (dfe3050)
- fix(driver): prefix sandbox names and accept an empty command (3606f4b)
- fix(driver): create the workspace and state directories before a sandbox create (8565dc8)
- fix(driver): advertise the package version as the extension implementation version (fa235c6)
- fix(runtime): close review minors for the phase 9.3 lifecycle (aea0d50)
- fix(runtime): verify the container's kernel capability sets instead of the literal cap-drop list (57690a8)
- fix(runtime): send libpod requests under the /_ping API version (4579214)
- fix(check): assert declared pack entries; clean mcp scratch on early failure (3d8fcb7)
- fix(release): sync the Hermes JSON manifest and stage adapter manifests (6c9aa50)
- fix(ci): run the Pages deploy after a superseded or skipped release plan (23e6257)
- fix(adapters): Muse Code and Hermes Agent bundles pass their validators (c816d36)
- fix(daemon): report a refused start with the daemon's own code (e8f93bd)
- fix(omp): take the host's (event, ctx) arguments in session_start (ef91b81)

### Security
- security(pages): grant each Pages job only what it calls and deploy only after a release (ef0f1a0)
- security(ci): keep the release token away from dependency and build code (7746e1a)

### Documentation
- docs: state the Pages dispatch rule as the code now implements it (7141b5e)
- docs: align the contributor docs and the support window with the release flow (d524d23)
- docs(legal): attribute the vendored Apache-2.0 material and ship its licence text (2e4e833)
- docs: record the review outcome, the final evidence and two late observations (278005a)
- docs: record the round-two fix, the pull request and the review rounds (2c401b5)
- docs: record the five fixes made in answer to the Greptile review of the pull request (7639cf0)
- docs: record the live evidence of 2026-10-28, the live-proof fixes and the final review dispositions (b227499)
- docs: record the phase 9.7 hardening, host binaries, image build and review dispositions (0d06c13)
- docs(integration): refresh the Omp runbook, the driver RPC status and the drifted references (3a4f139)
- docs(integration): record the accepted residual risks and the open review items of the production sandbox (40684e0)
- docs(integration): record the sandbox DNS relay's synthetic answers and the final-build evidence (fdd335b)
- docs: match the integration docs and AGENTS.md to the production stack (3a96585)
- docs(integration): record the OpenShell 0.1.5 CLI pin and the create-command finding (164b942)
- docs(integration): record the phase 9.4 call sites and limits (64de730)
- docs(integration): record the compute driver RPC table and the PD-08 default (e0887b5)
- docs(policy): record the workspace-root breadth residual (a563c83)
- docs(omp): record the OQ-P5-02 re-read and the Podman 5.7.1 live run (3762e60)
- docs: record the owner's 2026-10-23 decisions (f0202b0)
- docs: record the live Omp run, validator results, and refreshed host snippets (3822494)
- docs(omp): verified live-run procedure with expected results on this host (5f99e62)

### Maintenance
- test(driver): cover a zero shutdown grace and a socket that is already gone, and correct the close comment (1176449)
- build(sandbox): compile the runner in the image, gate every input and commit the expected digests (0a0f3fc)
- ci: pin actions to commit SHAs, add job timeouts and persist-credentials false (439f4f7)
- test(integration): add live scenarios for TOOL-04, RT-04 and OMP-01 to the gated production suite (afc3659)
- test(integration): add crash recovery and MCP exec to the production live suite (1915b22)
- test(integration): remove the live bodies the production live suite supersedes (82895d9)
- test(integration): download the live suite's transfer file from the sandbox workspace (2086281)
- test(runtime): keep the libpod timeout tests independent of host speed (9c9147a)
- test(lifecycle): freeze the controller clock in the create-interrupt and idempotent budget tests (403c1cc)
- test(runtime): freeze the controller clock in the startup-budget tests (22a30ce)
- test(integration): add the gated live suite for the production stack (f067b54)
- test(runtime): keep the startup-budget tests independent of host speed (f6bbea8)
- build(image): build the in-container runtime in a pinned bookworm builder with a glibc gate (14abfbc)
- build(lint): allow child_process in the two supervisor spawn modules (03c0382)
- build(pack): assert the isolation protos in the packed package (6c85e37)
- build(pack): assert the vendored driver protos in the packed package (9e93a21)
- build(driver): pin grpc packages exactly and vendor the compute driver protos (351c725)
- test: remove wording-pin tests and enable noUncheckedSideEffectImports (00daeaf)
- test: remove source-text pins of documentation wording (0b65719)
- chore(changelog): drop branch edits; the release job owns CHANGELOG.md (54c29d7)
- chore(site): ignore generated adapters pages (9015268)

## [0.1.3] - 2026-10-23

### Changed
- 00057 - CI: run all jobs on Omega CI runners (8510529)

## [0.1.2] - 2026-10-22

### Changed
- Archive milestone v1.0 with its audit and deferred verification (#4) (58d2daa)

## [0.1.1] - 2026-10-22

### Changed
- Add the GitHub Pages docs site built from the repository markdown (#3) (118499c)

## [0.1.0] - 2026-10-22

### Added

- Strict ESM TypeScript package with typecheck, lint, test, and build scripts (FOUND-01).
- Frozen shared contracts: six-state machine, typed error catalogue, tool, session-record, and policy schemas, with schema rejection tests (FOUND-02).
- Integration notes under `docs/integration/`, each citing its official URL and read date (FOUND-03).
- State machine that rejects disallowed transitions, one display-label mapping ("realm active" or "realm disconnected") with reason and transition time, and a typed event bus (CORE-01, CORE-02, CORE-04).
- Policy engine with advisory mode as the default and a visible warning, and fail-closed mode as an opt-in per project (CORE-03).
- Mutation gate on state `active` with a bounded queue wait, and idempotent lifecycle operations (CORE-05, CORE-06).
- Filesystem lockdown: root-allowlisted canonical paths that reject escapes with `PATH_ESCAPE`, credential-path denial, advisory write locks with content-hash re-check, and atomic writes that report `WRITE_NOT_ATOMIC` (FS-01, FS-03, FS-04, FS-05).
- User-only control socket: directory 0700, socket 0600 (RT-06).
- Session record written before container creation (RT-07).
- Redacted JSONL audit log, and no host environment injected into the sandbox (AUD-01, AUD-02).
- `realm up` reports `PODMAN_MISSING` and exits promptly when Podman is absent; `realm doctor` lists each prerequisite with its fix (CLI-02, CLI-03).
- Six tools behind one schema, with every input validated before any sandbox call; argv-first exec, with shell mode gated by policy (TOOL-01, TOOL-02).
- Suite taxonomy with Podman-gated skips, and the policy reference and security and supply-chain reviews in `docs/policy-reference.md` (QUAL-02, QUAL-03).
- Silent-catch rule for the codebase, with a named list of exceptions (QUAL-01, amended 2026-10-22).
- Omp status as one item that carries the reason and transition time in its text (OMP-03, accepted approximation: the host has no tooltip API).

Open items, not part of 0.1.0:

- RT-04 (in-sandbox AgentOS runner) and CLI-01 (`realm up` reaching active) are deferred to a follow-up milestone.
- `realm up` fails closed with `AGENTOS_NOT_CONFIGURED` until an AgentOS driver exists.
- Live verification is deferred to a host running Podman 5.x. The affected requirements are RT-01, RT-02, RT-03, RT-05, RT-08, RT-09, TOOL-03, TOOL-04, TOOL-05, OMP-01, OMP-02, OMP-04, OMP-05, CLI-04, ANDA-01, ANDA-02, ANDA-03, and ANDA-04.
- FS-02 (race-resistant path resolution) is a partial, accepted approximation that awaits confirmation.

### Changed

- Licence is AGPL-3.0-only (`LICENSE`, `NOTICE`).
- Release automation runs from CI: it computes the next version, syncs the version, generates the changelog and release notes, tags the release, and creates the GitHub release.
- Documentation is published as a GitHub Pages site.
