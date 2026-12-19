# 116 Deliverable B - Whole-Realm review: 20 additional Bot/Agent features, Realm 20 fix-forward, and accounting input

Linear: SPE-51418 (Realm 20 Enhancements). Phase 5 parent: SPE-51386. Accounting consumer: SPE-52109.
Tree reviewed: `origin/main` at `86d17b6b` (v0.18.34 line, includes PRs #412 to #419 and #425). Read-only review: no code, tests, builds, gates or git state were changed; this file is the only artefact. Building any suggestion is out of scope (owner ruling on the follow-on).

## 0. How to read this

- Section 1 proposes exactly 20 features for two classes that work on the same project directory: **Bots** (Muse, Grok Bot; they own machines and reach the tree from the host, Muse through the `muse-ssh` forced command) and **Agents** (Omp, Hermes Agent; no machines, they work in or through the Realm sandbox). Every feature cites a named limitation, accepted residual, open question or incident with a file path and line, and is argued separately for each class.
- Grok Bot itself is not in this repo: `docs/specs/realm-spec.xml:19,173,196` treat it as a separate application whose code is reference only, and the only Grok host id in the repo is `grok-build`. Bot-class arguments for Grok Bot therefore rest on the Muse (`muse-ssh`) seams and on the generic raw-host-writer model; that is stated where it matters.
- Section 2 reviews the Realm 20 mechanisms already on `main` (66 findings, each with `path:line` evidence, severity and a proposed Linear title for the Realm 20 Enhancements milestone).
- Section 3 is the accounting input for all 20 enhancements.
- Evidence discipline: findings came from six parallel adversarial reads of the code and tests plus two limitation harvests; the lead re-read the cited lines for the headline findings and for every citation used in Section 1 (list in Section 4). Items I could not verify are marked `[INFERENCE]` or listed in Section 4.

### Why 'no duplicate of the 20 enhancements' holds

The nearest neighbours and why each feature below is a distinct capability, not an extension:

| Enhancement | Nearest new feature | Difference |
|---|---|---|
| E5 leases/fencing (one driver per sandbox) | F01 path claims, F02 identity tree, F17 peer identity | E5 is a per-session token; F01 is per-path and per-actor inside one sandbox, F02 names actors, F17 authenticates the transport. |
| E8 lineage / E2 boundary snapshots | F13 selective restore, F08 lanes | E2/E8 are whole-workspace checkpoints and a hash chain; F13 restores a subtree with third-party-change safety, F08 is concurrent editing with a content merge. |
| E13 crews (in flight) | F08, F20 | E13 hands off between sandboxes via checkpoint under a fencing token with no shared mounts; F08 and F20 are same-directory work. |
| E19 events | F03 change feed, F15 bypass ledger | E19 is lifecycle events outward; F03 is a content-change feed inside the project; F15 records out-of-Realm episodes. |
| E15 budgets / E12 health | F10 jobs, F18 flight recorder | Budgets limit and SLOs watch; neither starts long jobs nor retains a destroyed sandbox's output. |
| E9 brokers / E17 images | F19 dependency cache | Credentials and image pins, not a runtime package cache. |
| E16 proof, E20 break-glass (in flight) | F06, F11, F15 | E16 proves what a sandbox can touch; E20 widens one sandbox's policy for a time; F06 detects planted host-executable files, F11 delegates execution across machines, F15 records bypasses. |

### Considered and cut

Cut for lacking a verified citation or for being an extension of an existing enhancement: a request-level fairness/QoS layer for the control socket (the 2026-12-10 starvation incident, `.planning/phases/85-p0-daemon-hot-path/85-CONTEXT.md:7-8`, is real but the fix shipped as #325 and the remaining work is E12/E15 territory); a stop-free hot checkpoint (this is fix-forward FF-S-2, not a new feature); a per-class sandbox-cap quota (E7's fair queueing, which FF-K-5 shows is not built); a Bot confinement self-test (overlaps E16).

## 1. Twenty additional features

### 1.1 Summary

| # | Feature | Class that gains more | Size | Named limitation (key citation) |
|---|---|---|---|---|
| F01 | Cross-actor path claims (intent leases on paths, spanning a read-modify-write) | Agent | M | `src/fs/locks.ts:1-4` - the lock table is in memory, held only for one write, and 'non-cooperating writers bypass locks'. |
| F02 | Actor identity tree: instance-level and child (subagent) identities | Agent | L | `src/capability/gate.ts:14-22` - one live token record per (session, host); a re-attach supersedes the previous token at once, so two Omp or two Herme... |
| F03 | Workspace change feed with cursor (what changed since I last looked) | Both (Bot slightly: it is the only way to see agent exec writes) | M | `docs/integration/events.md:36-41` - the event vocabulary has lifecycle, receipt, reap, reconcile and budget names and none for workspace file changes... |
| F04 | Git lane: serialized index-mutating operations with foreign-lock awareness | Agent | M | `src/tools/git.ts:1-8` - the daemon-side git tool runs host-side against the bound root, with no serialization. |
| F05 | `git integrate`: trial merge/rebase in a throwaway tree with a conflict packet | Agent | L | `src/tools/git.ts:1-8` - 'force-push, merge, rebase and every other unlisted operation are unrepresentable'. |
| F06 | Host-executable-surface tripwire (planted hooks, `.envrc`, tasks, pins) | Bot | M | `docs/integration/openshell.md:527` (F3) - the workload runs as the host realm uid and can plant `.git/hooks`, `.git/config`, `.envrc`, `.vscode/tasks... |
| F07 | Kernel-attributed writers: a distinct sub-uid for the sandbox workload plus default ACLs | Bot | L | `docs/integration/openshell.md:253` - the runtime's user namespace maps the realm account to uid and gid 1001 (`keep-id`); sandbox and host writers ar... |
| F08 | Actor lanes: per-actor copy-on-write working views with a 3-way merge-back | Agent | L | `.planning/REQUIREMENTS.md:421-422` - V2-02 (one container per workspace with cross-session leases) and V2-03 (per-subagent isolation) are deferred. |
| F09 | Path-scoped capability tokens and sub-bindings inside one bound root | Agent | M | `.planning/phases/53-concurrent-binding-design/53-DESIGN.md:31` - an ancestor or descendant root of a bound root is refused `POLICY_DENIED` ('the refu... |
| F10 | Detached job service (long-running exec with job ids, logs and shared results) | Agent | L | `docs/policy-reference.md:550` - `execWallMs` is 1000 to 28000; one `exec` or `run_code` call cannot exceed 28 s. |
| F11 | Machine lending: Agent-to-Bot declared-job relay | Agent | L | `docs/integration/toolchains.md:39` and `sandbox/run-code:12-23` - every writable mount is `noexec`, Landlock grants execute nowhere writable, runs ar... |
| F12 | Binary and large-file lane (chunked, digest-addressed, rollback-safe) | Agent | M | `src/contract/tools.schema.json:198-202` - `read` is capped at 1,048,576 bytes. |
| F13 | Selective (pathspec) restore with third-party-change safety | Both | M | `docs/checkpoint.md:68-70` - restore replaces the whole workspace; 'anything created in the workspace after the checkpoint is lost', including a Bot's... |
| F14 | Edit rebase and typed conflict diagnosis | Agent | S | `src/fs/write.ts:65-66` - a hash mismatch throws the same `LOCK_CONFLICT` as lock contention, so a caller cannot tell stale from busy. |
| F15 | Bypass ledger: every out-of-Realm episode leaves a visible record | Bot | S | `docs/integration/omp.md:187` - 'Sandbox-off is not containment and carries no audit line: the operator chose to leave the realm'. |
| F16 | Hot daemon handover (`realm daemon upgrade`) with a version-skew gate | Both | L | `.planning/ROADMAP.md:381-385` - each merged phase is served only after the live checkout is fast-forwarded, rebuilt and the daemon restarted. |
| F17 | Peer-authenticated control channel (per-uid profiles; foreign-uid Bots) | Bot | L | `docs/architecture/threat-model.md:10` - the only control-channel protection is socket dir 0700 and socket 0600. |
| F18 | Sandbox flight recorder: logs that outlive the sandbox | Agent | M | `.planning/STATE.md:27` - creates on the bun image fail `OPENSHELL_START_FAILED`; 'in-sandbox mechanism undetermined; logs die with the sandbox'. |
| F19 | Shared, integrity-pinned read-only dependency cache | Agent | L | `.planning/v17.0-MILESTONE-AUDIT.md:20` - sandbox HOME is per-session scratch; the pnpm store persists only within one session's volume. |
| F20 | Project blackboard: attributed notes, questions and typed handoff packets | Both | M | `src/knowledge/local.ts:1-4` - the knowledge tools are read-only and host-local; an Agent has no Realm-side channel to leave lessons. |

Size key: S = about a week, one module; M = a phase, two to four modules, hermetic proof; L = several phases, a contract or hardening change, or an owner ruling.

### 1.2 Feature detail

#### F01 - Cross-actor path claims (intent leases on paths, spanning a read-modify-write)
**What.** Actor-named, TTL-bounded claims on path globs that live across several calls, with a typed refusal that names the holder and expiry, handover to another actor, and claim state visible in `status`. Today a lock exists only inside one synchronous write.

**Cited limitation / incident class.**
- `src/fs/locks.ts:1-4` - the lock table is in memory, held only for one write, and 'non-cooperating writers bypass locks'.
- `src/fs/write.ts:61-79` - the lock is taken, the hash observed and the lock released inside one call; the contract has no lock tool.
- `src/tools/workspace.ts:156` - the lock owner is `deps.sessionId`, so two actors attached to one session never conflict with each other.
- `docs/leases.md:131-137` - the E5 lease is per session and not per path; it stops a stale driver, not a second actor.

**Bot class (Muse, Grok Bot).** What changes: a Bot (Muse over `muse-ssh`, Grok Bot) writes raw on its own machine, so a claim cannot stop it. It gets (a) `realm claim check <path>` for a wrapper or pre-commit hook on its side and (b) a violation event when F03 sees a raw write under another actor's claim. Value: medium. Risk: a claim looks like protection and is not; a dead Bot's claim blocks Agents until TTL, so claims need heartbeat expiry on a monotonic clock (see FF-L-6).

**Agent class (Omp, Hermes Agent).** What changes: every Realm `write`/`edit`/`git add` by an Agent is checked against the claim table, so two Omp or two Hermes instances on one session finally see each other (today they share one lock owner). Value: high, and higher than for Bots because Agent writes all pass through Realm. Risk: exec writes inside the sandbox are outside the lock table, so a claim holds against tool writes but not against `exec`; that residual is stated, not hidden.

**Gains more:** Agent.

**Touch points.** `src/fs/locks.ts`, `src/fs/write.ts`, `src/tools/workspace.ts`, `src/contract/tools.schema.json` (new `claim_*` tools; the contract is frozen, so an owner-ratified schema bump), `src/daemon/daemon.ts`, `src/audit/log.ts`, new `src/cli/claim.ts`.

**Size:** M. **Hard limit / risk.** Cannot constrain non-cooperating writers (the `locks.ts:1-4` limit stands); table must be bounded and TTL-expired; must not widen across sessions or the 10-sandbox cap.

**Proof.** Hermetic: two actor ids, overlapping globs, refusal names holder; expiry on an injected monotonic clock; claim table bounded. Live: a Bot raw write under an Agent's claim produces a violation event within the feed interval; the Agent's own write is accepted.

**Not a duplicate because.** E5 fences one driver per sandbox; this is path-granular and actor-granular inside one sandbox. Not an extension of the lease token.

#### F02 - Actor identity tree: instance-level and child (subagent) identities
**What.** Mint an instance-level actor id (host id + instance id + optional parent) at `capability-attach`; carry it into the token, the audit lines, the lock owner, the git author and F01 claims; derive narrower child tokens for subagents.

**Cited limitation / incident class.**
- `src/capability/gate.ts:14-22` - one live token record per (session, host); a re-attach supersedes the previous token at once, so two Omp or two Hermes instances collide.
- `src/audit/log.ts:107-110` - the only verified attribution is the host id and key id of the token; there is no per-instance id.
- `src/tools/workspace.ts:156` - lock owner is the session id.
- `docs/integration/omp.md:469-473` (OMPX-03) - a guarded subagent in a lane worktree cannot report its own refusal; the subagent has no identity of its own.

**Bot class (Muse, Grok Bot).** What changes: Muse and Grok Bot sessions, and several sessions of one Bot, become distinguishable in the audit chain and in claims. Value: medium. Risk: the label is still a same-uid signed label (`docs/integration/mcp.md:201`), so attribution is cooperative, not proof; do not present it as authentication.

**Agent class (Omp, Hermes Agent).** What changes: two Omp instances stop superseding each other's token; a task subagent gets a derived child token with a narrower ceiling and a reporting path for its refusals (the OMPX-03 gap). Value: high. Risk: changing supersede semantics can break the daemon client's reconnect attach; the audit line schema grows and the chain verifier must still verify old lines.

**Gains more:** Agent.

**Touch points.** `src/capability/{token,gate,admit}.ts`, `src/audit/log.ts` and its verifier, `src/tools/workspace.ts`, `src/daemon/channel.ts`, `src/host/attach.ts`, `src/omp/extension.ts`.

**Size:** L. **Hard limit / risk.** Same-uid forgery (`mcp.md:201`) remains: this separates cooperative actors, it does not authenticate them (that is F17). Audit schema change is additive and versioned.

**Proof.** Hermetic: two instances of one host coexist with distinct audit identities; a child token cannot exceed its parent; the chain verifies across mixed old and new lines. Live: two Omp sessions on one workspace, each call attributed to its own instance.

**Not a duplicate because.** No Realm 20 enhancement touches capability identity; E5's holder label is a free string (FF-L-2).

#### F03 - Workspace change feed with cursor (what changed since I last looked)
**What.** A per-session, monotonic-cursor feed of `{path, op, size, sha256, source}` for every change to the bound tree, whatever its source (`realm-write`, `exec`, `host`), served by a `changes` tool and `realm changes tail`, with an explicit overflow marker that forces a rescan.

**Cited limitation / incident class.**
- `docs/integration/events.md:36-41` - the event vocabulary has lifecycle, receipt, reap, reconcile and budget names and none for workspace file changes.
- `src/fs/atomic-write.ts:1-5,188-190` - an atomic replace swaps the inode, so a watcher or open fd on another actor silently keeps the old file.
- `docs/checkpoint.md:62` - a host writer is noticed only by a before/after scan during a snapshot.
- `src/fs/locks.ts:1-4` and the exec path - exec and host writes never enter the lock table or the per-file audit.

**Bot class (Muse, Grok Bot).** What changes: the Bot learns what the Agent changed without polling git, and its own raw writes are recorded with `source: host`, which is the only attribution the uid model allows (`docs/integration/openshell.md:253`: sandbox and host share uid 1001). Value: high. Risk: inotify watch limits and overflow; the Bot must not treat the feed as an ordered transaction log.

**Agent class (Omp, Hermes Agent).** What changes: an Agent has no machine and cannot watch the tree itself; the feed tells it a Bot edited a file before it sends a stale CAS. Value: high. Risk: feed volume flooding the model context; page size and path filters are mandatory.

**Gains more:** Both (Bot slightly: it is the only way to see agent exec writes).

**Touch points.** new `src/workspace-feed/` (watcher, ring, spool), `src/tools/dispatch.ts` and `src/contract/tools.schema.json`, `src/daemon/daemon.ts`, `docs/integration/events.md`.

**Size:** M. **Hard limit / risk.** Linux inotify only (the verified platform), bounded by `fs.inotify.max_user_watches`; a bounded ring that reports overflow instead of dropping silently; path names only, no content.

**Proof.** Hermetic fake watcher: ordering, cursor resume, overflow forces rescan. Live: a Bot raw write and an Agent `exec` write both appear with the right source within a stated interval.

**Not a duplicate because.** E19 publishes lifecycle events (up, bind, checkpoint, wedge, reap) toward Substrate; this is a content-change feed inside the project and writes nothing to Substrate.

#### F04 - Git lane: serialized index-mutating operations with foreign-lock awareness
**What.** A per-repository lane in the daemon's git tool: index-mutating ops (`add`, `commit`, `checkout`, `pull`) queue behind one holder; a foreign `index.lock` is detected, aged and its owner probed, and the caller gets a typed `GIT_LANE_BUSY` naming the holder instead of git's raw failure.

**Cited limitation / incident class.**
- `src/tools/git.ts:1-8` - the daemon-side git tool runs host-side against the bound root, with no serialization.
- `src/tools/git.ts:173-181` - the only `.lock` handling is a ref-name rule; a grep of `src/` for `index.lock` finds no handling at all.
- `src/daemon/git-broker-host.ts:145-186` - the host git runner has a 120 s timeout and no queue.
- `.planning/v15.0-MILESTONE-AUDIT.md:32` - tool frames are concurrent (cap 64 per connection), so concurrent git calls are possible by design.

**Bot class (Muse, Grok Bot).** What changes: a Bot's raw `git` cannot be queued; the lane can only detect its lock and wait, and the Bot may opt into `realm git-lane -- git ...` over SSH. Value: medium. Risk: stale-lock removal is dangerous; the lane must report, never delete, a lock whose owner might be alive.

**Agent class (Omp, Hermes Agent).** What changes: all Agent git traffic (daemon tool and sandbox exec) is serialized, so two Agents committing at once produce two commits, not an `index.lock` failure. Value: high. Risk: head-of-line blocking up to the 120 s bound.

**Gains more:** Agent.

**Touch points.** `src/tools/git.ts`, `src/daemon/git-broker-host.ts`, `sandbox/gitconfig` and a lane wrapper in `sandbox/`, `src/doctor` (stale-lock item).

**Size:** M. **Hard limit / risk.** Cannot serialize a raw `git` run by a Bot outside the wrapper; never auto-deletes a lock.

**Proof.** Hermetic: two concurrent commit calls from two actor ids both succeed in order; a stale lock with no live owner is reported, not removed. Live: a Bot raw commit during an Agent commit yields `GIT_LANE_BUSY` with holder info, then success.

**Not a duplicate because.** No Realm 20 enhancement addresses git concurrency.

#### F05 - `git integrate`: trial merge/rebase in a throwaway tree with a conflict packet
**What.** A new daemon-side op that merges or rebases another branch in a temporary worktree and returns either a clean result or a conflict packet (files, hunks, both sides' actor attribution via F02); nothing touches the shared working tree until an actor accepts.

**Cited limitation / incident class.**
- `src/tools/git.ts:1-8` - 'force-push, merge, rebase and every other unlisted operation are unrepresentable'.
- `src/tools/git.ts:405-409` - `pull` is `--ff-only`; two actors with diverged branches have no reconcile path through Realm.
- `src/tools/git.ts:76-139` (and `.planning/ROADMAP.md:381`) - hostile `.git/config` keys are scanned and refused; a merge needs the same pins for merge drivers and attributes.

**Bot class (Muse, Grok Bot).** What changes: the Bot already can merge natively; what it gains is a staged trial that does not litter the directory the Agent is working in. Value: low to medium. Risk: it may duplicate what the Bot does by hand, so only worth it as the shared path both classes use.

**Agent class (Omp, Hermes Agent).** What changes: an Agent can finally integrate instead of stopping to ask. Value: high. Risk: merge machinery enlarges the git attack surface (merge drivers, textconv, hooks from `.gitattributes`), which the existing hostile-config scan does not cover.

**Gains more:** Agent.

**Touch points.** `src/tools/git.ts`, `src/daemon/git-broker-host.ts`, `src/contract/tools.schema.json`, `src/audit`.

**Size:** L. **Hard limit / risk.** Must disable merge drivers, textconv and hooks from repository attributes; force-push stays unrepresentable; temp tree is under the daemon's own state, not the workspace.

**Proof.** Hermetic repo fixtures: clean merge, conflicting merge, hostile `.gitattributes` driver (must be refused). Live: an Agent integrates a Bot branch and the packet names both authors.

**Not a duplicate because.** E8 merges a checkpoint branch through the lineage DAG; this is a git-level integrate between two live actors.

#### F06 - Host-executable-surface tripwire (planted hooks, `.envrc`, tasks, pins)
**What.** A manifest of files that a host tool will later execute or trust (`.git/hooks/*`, `.git/config` exec keys, `.envrc`, `.vscode/tasks.json`, `package.json` scripts, `.realm-muse-pin`, project-level host config), baselined at `up` and at each boundary, with `realm surfaces diff` and `realm surfaces verify` (non-zero on a dirty surface) that a Bot's login hook or direnv wrapper can call before it executes anything.

**Cited limitation / incident class.**
- `docs/integration/openshell.md:527` (F3) - the workload runs as the host realm uid and can plant `.git/hooks`, `.git/config`, `.envrc`, `.vscode/tasks.json`, `package.json` scripts and symlinks; 'the read-only mounts ... and the post-session diff ... are not implemented'.
- `docs/integration/host-plugin-gaps.md:48` (GAP-24-04) - a workload can plant project-level host config that shadows Realm's entry; accepted residual, not mitigated.
- `docs/integration/muse-ssh.md:100-111` - the nearest `.realm-muse-pin` wins; a planted nearer pin steers discovery.
- `src/fs/credentials.ts:13-38` - the deny list has no `.git/**` or `.envrc` pattern.

**Bot class (Muse, Grok Bot).** What changes: the Bot is the class that executes host tools in a directory an Agent can write; it gets a cheap pre-execution check and a named diff. Value: highest of the 20 for Bots. Risk: false positives from legitimate `package.json` edits need a per-surface allowlist and a diff-first workflow; the Bot cannot be forced to run the check.

**Agent class (Omp, Hermes Agent).** What changes: Agent writes to these surfaces get a clear classification (warn, require approval) instead of a silent later compromise accusation. Value: medium. Risk: legitimate tasks (editing scripts) need an escalation path, otherwise the tripwire blocks normal work.

**Gains more:** Bot.

**Touch points.** `src/fs/credentials.ts` (surface classes), new `src/session/surface-manifest.ts`, new `src/cli/surfaces.ts`, `src/daemon/boundary.ts` (baseline at boundary), `src/doctor`.

**Size:** M. **Hard limit / risk.** Detection, not prevention, for planting from `exec` (same uid); a read-only mount of `.git/hooks` is a separate runtime hardening decision the owner has not made.

**Proof.** Hermetic: plant each surface kind and the diff names it; allowlisted edit is clean. Live: an Agent `exec` plants `.git/hooks/pre-commit` and `realm surfaces verify` exits non-zero before a Bot commit.

**Not a duplicate because.** E11 detects environment drift of the image, not of files the workload plants in the workspace; E16 (in flight) proves what a sandbox can touch, not what it left behind.

#### F07 - Kernel-attributed writers: a distinct sub-uid for the sandbox workload plus default ACLs
**What.** Replace the single keep-id mapping with a sandbox workload uid that is distinct from the host realm account, and give the workspace default ACLs (or a shared group with setgid) so both classes can edit each other's files; on-disk ownership then names the writer class.

**Cited limitation / incident class.**
- `docs/integration/openshell.md:253` - the runtime's user namespace maps the realm account to uid and gid 1001 (`keep-id`); sandbox and host writers are the same uid.
- `.planning/quick/261217-bwf-broker-write-create-mode/261217-bwf-SUMMARY.md:7-12` - broker-created files were `root:root 0600` and unreadable to the sandbox workload (uid 1001).
- `.planning/v15.0-MILESTONE-AUDIT.md:35` - a workspace root `0770 root:root` made uid 1001 unable to `cd /workspace` and held the session in `AGENTOS_CRASH_LOOP`.
- `docs/integration/tool-adoption-runbook.md:32-38` - the owner/mode mismatch is a recurring runbook row.

**Bot class (Muse, Grok Bot).** What changes: Bot-written files are owned by the host account and Agent-written files by the sandbox uid, so `ls -l` attributes the class. Value: medium (attribution, plus the permission mismatch stops recurring). Risk: git's 'dubious ownership' on the Bot machine, and workspaces already on keep-id need a migration.

**Agent class (Omp, Hermes Agent).** What changes: the Agent's files get a distinct owner; ACLs keep Bot-written files writable. Value: medium. Risk: this changes the mapping the seccomp/keyring decision rests on (`openshell.md:409`) and could re-open the crash-loop class if an ACL is missed.

**Gains more:** Bot.

**Touch points.** `src/runtime/session-execution.ts` and the libpod create spec, `src/runtime/hardening.ts` (verifier), `src/doctor` (`workspace-traversable` successor), `sandbox/Dockerfile`.

**Size:** L. **Hard limit / risk.** Rootless Podman 5.x with subordinate uid ranges; requires a hardening re-verification; only attributes the writer class, not an actor (F02 does that cooperatively).

**Proof.** Live only: a file written by `exec` is owned by the sub-uid, one written by a Bot by the realm uid, both can edit each other's files; doctor matrix passes; the production live suite still passes.

**Not a duplicate because.** No Realm 20 enhancement changes the uid model; E9 brokers credentials, not file ownership.

#### F08 - Actor lanes: per-actor copy-on-write working views with a 3-way merge-back
**What.** Each actor can take a lane (a git worktree or reflink copy of the project, bound as its own session under the cap) and merge it back into the shared directory under a claim; conflicts return as a packet and never as markers in the shared tree.

**Cited limitation / incident class.**
- `.planning/REQUIREMENTS.md:421-422` - V2-02 (one container per workspace with cross-session leases) and V2-03 (per-subagent isolation) are deferred.
- `docs/integration/worktree-graph-substrate.md:98-107` - binding several worktrees under one graph overturns the one-sandbox-per-session posture; 'proposed, not decided'.
- `.planning/phases/53-concurrent-binding-design/53-DESIGN.md:31` - nested roots are refused `POLICY_DENIED`.
- `docs/integration/project-session-contract.md:39` - concurrent sessions must have disjoint workspace trees; ancestor/descendant overlap refuses `LOCK_CONFLICT`.

**Bot class (Muse, Grok Bot).** What changes: the Bot already has its own checkout on its machine, so it uses a lane only as the exchange point for merging with an Agent. Value: low to medium. Risk: a split-brain between the Bot's machine clone and the lane.

**Agent class (Omp, Hermes Agent).** What changes: concurrent Agents stop sharing one writable tree; each edits its lane and merges. Value: high. Risk: every lane is a sandbox against the derived 10-session cap (`src/runtime/hardening.ts:131-152`, `src/daemon/admission.ts`), so lanes compete with bound sessions and warm slots.

**Gains more:** Agent.

**Touch points.** `src/session/worktree-claim.ts`, `src/session/worktree-registry.ts`, `src/session/workspace-binding.ts`, `src/daemon/admission.ts`, new merge service next to F05.

**Size:** L. **Hard limit / risk.** Needs an owner ruling to overturn S-08/D-46/D-47 (`worktree-graph-substrate.md:101-107`); consumes cap slots; a merge-back must hold F01 claims.

**Proof.** Hermetic: two lanes with disjoint and overlapping edits; the merged tree equals the 3-way result; conflict yields a packet. Live: blocked on the owner ruling.

**Not a duplicate because.** E8 merges a checkpoint branch through the lineage DAG and E13 (in flight) hands off across sandboxes 'via checkpoint under a fencing token; no shared mounts'. Lanes are concurrent same-directory editing with a content merge; neither enhancement provides that.

#### F09 - Path-scoped capability tokens and sub-bindings inside one bound root
**What.** Let a second actor attach to an already-bound session with a token scoped to a subtree (read/write path allowlist), instead of being refused as a nested root.

**Cited limitation / incident class.**
- `.planning/phases/53-concurrent-binding-design/53-DESIGN.md:31` - an ancestor or descendant root of a bound root is refused `POLICY_DENIED` ('the refusal is shape, not contention').
- `src/capability/admit.ts` - capability profiles map tool names to capabilities with no path dimension (a grep of `src/capability/admit.ts` and `token.ts` for `path` finds nothing).
- `docs/integration/omp.md:469-473` (OMPX-03) - subagents in lane worktrees are contained as a whole, with no way to grant a narrower slice.

**Bot class (Muse, Grok Bot).** What changes: a Bot owning the repo root can delegate a subtree to its own subagents without a second bind. Value: low to medium. Risk: a Bot's raw access is unscoped, so path scope only limits Realm-mediated calls.

**Agent class (Omp, Hermes Agent).** What changes: an Agent is attached to `packages/web` only; its Realm `write`, `edit`, `read` and `git add` cannot leave it. Value: high. Risk: `exec` inside the sandbox sees all of `/workspace`, so scope cannot bind exec unless Landlock is narrowed per call; until then scoped Agents must run with exec off or accept the residual.

**Gains more:** Agent.

**Touch points.** `src/capability/{token,admit,gate}.ts`, `src/fs/canonicalize.ts`, `src/tools/workspace.ts`, `src/tools/git.ts`, `src/session/workspace-binding.ts`.

**Size:** M. **Hard limit / risk.** Does not constrain exec; tokens remain same-uid labels (`mcp.md:201`); must keep `capabilityTokens.mode` enforce for the scope to mean anything (the E4 overlay ceiling is already inert when mode is off, FF-C-4).

**Proof.** Hermetic: write outside the scope refused with a typed code; symlink escape refused; scope cannot widen on re-attach. Live: scoped Omp subagent edits inside and is refused outside.

**Not a duplicate because.** E4 derives a session-wide policy overlay from a phase graph; this is a per-attachment runtime scope. E10 scopes egress per phase, not paths per actor.

#### F10 - Detached job service (long-running exec with job ids, logs and shared results)
**What.** `job_start`, `job_status`, `job_logs`, `job_cancel`: a detached, budgeted in-sandbox process that outlives the client connection, with a bounded log ring in the state directory, readable by any actor holding the capability.

**Cited limitation / incident class.**
- `docs/policy-reference.md:550` - `execWallMs` is 1000 to 28000; one `exec` or `run_code` call cannot exceed 28 s.
- `docs/clean-room.md:68` - the clean-room command is bounded by the exec path's 30 s, 'so long test suites do not fit'.
- `docs/integration/omp.md:144-150` - an over-deadline exec ends in a retryable `TOOL_TIMEOUT`; the in-sandbox watchdog kills the tree.

**Bot class (Muse, Grok Bot).** What changes: a Bot can start a test suite, drop its SSH session and read the result later; the Agent can read the same job. Value: medium (Bots have their own machines for long work). Risk: Bots may treat the sandbox as free compute; job CPU and pids must be charged to budgets.

**Agent class (Omp, Hermes Agent).** What changes: an Agent can finally run a real build or test suite, today impossible beyond 28 s. Value: high, the single largest capability gap for Agents. Risk: orphaned processes and pid/CPU exhaustion; the watchdog and process-tree kill (Phase 39) must cover jobs.

**Gains more:** Agent.

**Touch points.** `src/tools/dispatch.ts`, `src/contract/tools.schema.json`, `src/runtime/session-execution.ts` (watchdog), `src/budgets/gate.ts`, `sandbox/run-code`, a job store under the state dir. The exec gate modules' import closure rule (`npm run check:gates`, TOOL-02) must still hold.

**Size:** L. **Hard limit / risk.** Job wall clock needs its own bound and a hard cap; bash watchdog needs bash 5.0+; jobs run under the same hardening, no new privilege.

**Proof.** Hermetic: a job longer than 28 s completes and a second client reads its logs; cancel kills the process tree; log ring bounded. Live: a real `npm test` under a job, with the budget event firing on breach.

**Not a duplicate because.** E15 limits a sandbox's resources; it does not create a long-running execution mode. E13 (in flight) is multi-sandbox crews.

#### F11 - Machine lending: Agent-to-Bot declared-job relay
**What.** An opt-in, allowlisted relay by which an Agent submits a declared job (argv class plus input artifact digest) to a Bot machine that has agreed to run it under its own confinement; the Bot returns a receipt and output artifacts.

**Cited limitation / incident class.**
- `docs/integration/toolchains.md:39` and `sandbox/run-code:12-23` - every writable mount is `noexec`, Landlock grants execute nowhere writable, runs are offline, and Rust is compile-checked only: a binary cannot be built and run in the sandbox.
- `docs/policy-reference.md:550` - exec is capped at 28 s.
- `docs/hosts/snippets/muse-ssh.md:77` - the `muse-ssh` forced command refuses scp, SFTP, port forwarding and any arbitrary remote command, so the Bot side has no job intake.

**Bot class (Muse, Grok Bot).** What changes: a Bot becomes a compute provider with native toolchains and its own egress. Value: high to the platform, mixed to the Bot owner. Risk: the highest of the 20: an Agent causes execution on a machine that holds the owner's secrets; default must be per-event owner approval, never a raw shell, and Landlock ABI below 5 leaves the broker advisory (`docs/integration/muse-ssh.md:56-58`).

**Agent class (Omp, Hermes Agent).** What changes: an Agent gets native builds, GPU or longer runs without owning a machine. Value: high. Risk: output from a Bot machine is untrusted input back into the Agent (and its context); artifacts are digest-pinned and never executed in the sandbox.

**Gains more:** Agent.

**Touch points.** new `src/relay/`, `src/cli/ssh-session.ts` (forced-command intake), `src/daemon/channel.ts` (new control method), policy key `lending`, `src/audit`.

**Size:** L. **Hard limit / risk.** Blocked until P5, the raw-bypass probe for `muse-ssh` (`docs/hosts/snippets/muse-ssh.md:87`), has run; per-event owner approval and an argv-class allowlist are non-negotiable; no secrets cross the relay.

**Proof.** Hermetic with a fake Bot side: approval gate, allowlist, receipt digest. Live only after P5: an approved job runs under Landlock and a denied one never starts.

**Not a duplicate because.** E20 (in flight) is a time-boxed policy widening on one sandbox; this is cross-machine execution delegation.

#### F12 - Binary and large-file lane (chunked, digest-addressed, rollback-safe)
**What.** `write_blob` and `read_blob` with offset/length, sha256 verification and atomic assembly; pre-images stored as bytes so rollback and replay cover binaries.

**Cited limitation / incident class.**
- `src/contract/tools.schema.json:198-202` - `read` is capped at 1,048,576 bytes.
- `src/contract/tools.schema.json:216-218` - `write` content is `type: string`; a binary file cannot be written through Realm.
- `docs/rollback.md:59-61` - binary pre-images stop the replay at that step because the write tool is string-shaped.

**Bot class (Muse, Grok Bot).** What changes: a Bot using Realm's MCP tools (Muse) can move binaries with the same audit as text. Value: medium (it can already write raw on its machine). Risk: bloat and secrets inside blobs; the credential deny list must apply to blob paths.

**Agent class (Omp, Hermes Agent).** What changes: an Agent can create images, fixtures, archives and lockfile-adjacent binaries it cannot produce today. Value: high. Risk: large reads flood context, and `diskMb` measures only checkpoint bytes (FF-H-1), so blob growth is not budgeted.

**Gains more:** Agent.

**Touch points.** `src/contract/tools.schema.json` (frozen contract: additive tools), `src/tools/workspace.ts`, `src/fs/atomic-write.ts`, `src/rollback/*`, host adapters that enumerate the tool set.

**Size:** M. **Hard limit / risk.** The tool contract is frozen; new tools need an owner-ratified bump and every host adapter's allowlist updated; size caps from policy.

**Proof.** Hermetic: 50 MiB random file round-trips by hash; rollback restores a binary pre-image; over-cap and credential paths are refused.

**Not a duplicate because.** No Realm 20 enhancement touches the file tool contract.

#### F13 - Selective (pathspec) restore with third-party-change safety
**What.** `realm checkpoint restore --paths <glob...>`: restore only chosen subtrees from a checkpoint, with a plan and digest (like rollback's plan) that refuses or skips any file changed by someone else since the checkpoint.

**Cited limitation / incident class.**
- `docs/checkpoint.md:68-70` - restore replaces the whole workspace; 'anything created in the workspace after the checkpoint is lost', including a Bot's later commits.
- `docs/rollback.md:54-61` - audit replay covers only this session's Realm writes and stops at an unrestorable step.
- `docs/checkpoint.md:57-62` - restore needs a stopped sandbox and refuses a running one with `LOCK_CONFLICT`.

**Bot class (Muse, Grok Bot).** What changes: an Agent's mistaken directory can be reverted without discarding the Bot's concurrent commits. Value: high. Risk: a partial restore can leave an inconsistent tree (a manifest and its lockfile restored separately).

**Agent class (Omp, Hermes Agent).** What changes: an Agent can undo its own damage without rewinding the whole project. Value: high. Risk: the stopped-sandbox precondition makes it a down/up operation unless FF-S-2 (stop-free boundary path) is fixed first.

**Gains more:** Both.

**Touch points.** `src/session/checkpoint.ts`, `src/session/checkpoint-lineage.ts` (a `partial-restore` node carrying the path-set digest), `src/cli/checkpoint.ts`.

**Size:** M. **Hard limit / risk.** Keeps the stopped-sandbox proof; hash-verified like full restore; a path set that splits a dependency pair must warn.

**Proof.** Hermetic: restore a subtree and all other files stay byte-identical; a file changed by a third party is listed and skipped; lineage verify passes. Live: Agent subtree restore while a Bot's later commit survives.

**Not a duplicate because.** E2 and E8 snapshot and traverse whole-workspace checkpoints; selective restore is a new restore capability, and rollback replay (FF-S-11) is a separate mechanism.

#### F14 - Edit rebase and typed conflict diagnosis
**What.** Split the single `LOCK_CONFLICT` into `STALE_CONTENT` and `PATH_BUSY`; on a stale anchored edit, optionally re-locate anchors in the current content and apply the edit when unambiguous, returning `rebased: true`, the new sha and the intervening diff.

**Cited limitation / incident class.**
- `src/fs/write.ts:65-66` - a hash mismatch throws the same `LOCK_CONFLICT` as lock contention, so a caller cannot tell stale from busy.
- `src/tools/workspace.ts:204-206` - a concurrent writer between read and lock 'fails LOCK_CONFLICT instead of being silently overwritten'.
- `src/contract/tools.schema.json:219-222` - `ifMatchSha256` is optional, so a host that omits it is last-writer-wins.

**Bot class (Muse, Grok Bot).** What changes: a Bot using Realm's `edit` over MCP benefits only marginally; its raw edits are not affected. Value: low. Risk: none beyond a new error code.

**Agent class (Omp, Hermes Agent).** What changes: the commonest multi-actor failure for an Agent, an edit against content a Bot just changed, resolves in one call instead of a read-retry loop. Value: high. Risk: a silent semantic merge (a renamed symbol) can be wrong, so rebase is opt-in per call and audited.

**Gains more:** Agent.

**Touch points.** `src/tools/workspace.ts`, `src/fs/write.ts`, `src/core/errors.ts` (catalogue additions), `src/contract/tools.schema.json`.

**Size:** S. **Hard limit / risk.** Only unambiguous anchors rebase; overlapping hunks refuse; new codes are additive catalogue entries.

**Proof.** Property tests: edits on disjoint regions commute; overlapping regions refuse; audit line records `rebased`.

**Not a duplicate because.** No Realm 20 enhancement touches the edit path.

#### F15 - Bypass ledger: every out-of-Realm episode leaves a visible record
**What.** Sandbox-off, `REALM_OMP_ALLOW_TOOLS` use and detected guard-exempt writes append a record (actor, start, end, reason, files changed per F03) to the audit chain when the daemon is reachable and to a local state-directory log when not; the record is shown in `status` and to the other actors.

**Cited limitation / incident class.**
- `docs/integration/omp.md:187` - 'Sandbox-off is not containment and carries no audit line: the operator chose to leave the realm'.
- `src/omp/tools.ts:31-42` and `docs/integration/omp.md:183` - fail-closed keeps `bash`, MCP tools and operator-listed tools, which 'the realm cannot contain'; the guard is a backstop.
- `docs/integration/tool-adoption-runbook.md:12` - an SDK call or subagent surface edits the host directly with no session link.
- Evidence in this very run: both harvesting subagents reported `REALM_SANDBOX_OFF` refusals of Realm `read`/`exec`, which left no record.

**Bot class (Muse, Grok Bot).** What changes: a Bot owner can see that an Agent's changes between t1 and t2 were not contained or audited and review them first. Value: high. Risk: the record is self-reported by the Omp extension, so F03 is the independent evidence; notes can be noisy.

**Agent class (Omp, Hermes Agent).** What changes: Omp and Hermes can show they stayed inside the Realm, and an operator's deliberate bypass stops being invisible. Value: medium. Risk: sandbox-off is chosen when the daemon is unreachable, so the fallback log must be local and append-only.

**Gains more:** Bot.

**Touch points.** `src/omp/extension.ts`, `src/omp/plugin.ts` (`/realm-off`, `/realm-on`), `src/host/host-audit.ts`, `src/audit/log.ts` (new op names), a `bypass-notice` control method, `status`.

**Size:** S. **Hard limit / risk.** Cannot detect a bypass by a process that never talks to Realm except indirectly through F03; local fallback is same-uid writable.

**Proof.** Hermetic: toggling off then on writes a paired record and `status` shows it; chain verifies. Live: an Agent works under sandbox-off and the Bot sees the episode with a change list.

**Not a duplicate because.** E16 (in flight) attests what a sandbox can touch; this records when an actor was not in one. E19 events carry no bypass name.

#### F16 - Hot daemon handover (`realm daemon upgrade`) with a version-skew gate
**What.** Start a successor daemon on the same state directory, drain in-flight calls, hand over the control socket, session registry, capability records and lease table, and adopt running containers without recreation; refuse a successor whose driver or image digest does not match.

**Cited limitation / incident class.**
- `.planning/ROADMAP.md:381-385` - each merged phase is served only after the live checkout is fast-forwarded, rebuilt and the daemon restarted.
- `.planning/STATE.md:10` - SPE-51270: a restart stranded bound sessions in `{error, containerId null}`; fixed by #410.
- `.planning/phases/85-p0-daemon-hot-path/85-SUMMARY.md:16` - the 2026-12-10 incident's restart destroyed five sandbox records.
- `src/capability/gate.ts:14-22` - the gate record is daemon memory by design, so a restart ends every verified session until it re-attaches.

**Bot class (Muse, Grok Bot).** What changes: long Bot sessions over SSH survive a Realm upgrade instead of reconnecting and re-attaching. Value: medium to high. Risk: a handover bug yields two daemons or none, and `docs/leases.md:137` relies on the single owner of the control socket.

**Agent class (Omp, Hermes Agent).** What changes: an Omp or Hermes run in progress is not cut when a fix is deployed. Value: high. Risk: the same, plus in-flight tool calls must be completed or retried with an unambiguous retryable code.

**Gains more:** Both.

**Touch points.** `src/daemon/{daemon,startup,ensure,channel,sessions}.ts`, `src/capability/gate.ts` (state passes in memory or over an fd, never to disk), `src/session/reap.ts`, `src/daemon/lease-service.ts`.

**Size:** L. **Hard limit / risk.** Single-owner precondition (`53-DESIGN.md:11`, `src/session/reap.ts:11-14`) must be kept; no claim of zero downtime on a crash; fail closed beats continuity (`gate.ts:14-22`).

**Proof.** Hermetic with a fake driver: handover preserves registry, tokens and leases; skew refused. Live: an in-flight `exec` survives an upgrade and no session enters `error`.

**Not a duplicate because.** E12 restarts a sick session with receipts; this upgrades the daemon itself without stranding healthy sessions.

#### F17 - Peer-authenticated control channel (per-uid profiles; foreign-uid Bots)
**What.** Bind each control connection to its peer (uid, pid, executable) and require a per-uid profile in policy; `capability-attach` mints tokens only for hosts the peer is registered for, and a Bot can run under a dedicated Unix user.

**Cited limitation / incident class.**
- `docs/architecture/threat-model.md:10` - the only control-channel protection is socket dir 0700 and socket 0600.
- `docs/integration/mcp.md:201` - the token is a signed label; a same-user process can attach as any host.
- `docs/hosts/snippets/muse-ssh.md:91` - open question whether a dedicated Unix user for Muse SSH is acceptable instead of the per-key forced command.
- FF-L-4 (this review): no peer credential check exists in `src/daemon/channel.ts`; `capability-attach` mints for a self-named host.

**Bot class (Muse, Grok Bot).** What changes: a Bot runs as its own Unix user with a narrower profile, closing the open Muse question. Value: high. Risk: the socket is user-only today, so a second user needs a group-readable directory and an ACL, which widens the attack surface.

**Agent class (Omp, Hermes Agent).** What changes: another same-uid process can no longer impersonate Omp or Hermes by naming their host id. Value: low to medium, since Agents and any malicious local process share a uid and stay indistinguishable. Risk: peer executable checks are brittle across Node and Bun hosts (`src/daemon/node-runtime.ts`).

**Gains more:** Bot.

**Touch points.** `src/daemon/channel.ts`, `src/daemon/daemon.ts` (`capability-attach`), `src/capability/*`, the policy schema, a peer-credential helper or the Phase 101 fd-passing path.

**Size:** L. **Hard limit / risk.** Node has no built-in SO_PEERCRED API [not verified here]; a helper or fd passing is needed; this separates users, never processes of one user.

**Proof.** Hermetic with a fake peer provider: unregistered uid refused, registered uid limited to its profile. Live: a second Unix user is refused, then admitted with a narrow profile.

**Not a duplicate because.** E5 leases and E1 receipts are credentials a same-uid process can present; this is the transport-level identity they lack.

#### F18 - Sandbox flight recorder: logs that outlive the sandbox
**What.** Stream sandbox stdout/stderr, runner exit status and libpod container events into a bounded, redacted host-side ring per session, retained for the last N destroyed sandboxes; `realm flight <session> [--last-destroyed]` and a doctor item.

**Cited limitation / incident class.**
- `.planning/STATE.md:27` - creates on the bun image fail `OPENSHELL_START_FAILED`; 'in-sandbox mechanism undetermined; logs die with the sandbox'.
- `.planning/v9.0-MILESTONE-AUDIT.md:30-32` - F-51-1: a dirty stop has no established cause; row-absent stops leave an unknown teardown state.
- `.planning/phases/85-p0-daemon-hot-path/85-CONTEXT.md:7-8` - 2026-12-10: a probe misclassification (`OPENSHELL_GATEWAY_LOST`) hid the real persist failure.

**Bot class (Muse, Grok Bot).** What changes: a Bot owner can read the forensics after a destroy instead of losing them. Value: medium (a Bot can `podman logs` while the container lives). Risk: logs can contain secrets, so redact like `src/audit/redact.ts`.

**Agent class (Omp, Hermes Agent).** What changes: an Agent has no machine and cannot read container logs at all; a `flight_read` tool scoped to its own session lets it diagnose a failed `up`. Value: high. Risk: exposing host internals to an untrusted model; output is redacted, capped and only for the caller's session.

**Gains more:** Agent.

**Touch points.** `src/runtime/session-execution.ts`, the libpod client, `src/observe/log-file.ts` (reuse the capped rotated sink), new `src/cli/flight.ts`, `src/doctor`.

**Size:** M. **Hard limit / risk.** Container logs exist only while the container does, so they must be streamed from start; a daemon crash leaves a gap; ring bounded to a few MiB per session.

**Proof.** Hermetic: a failing-start fixture leaves a record after destroy; redaction test; ring bound. Live: reproduce an `OPENSHELL_START_FAILED` and read it after the sandbox is gone.

**Not a duplicate because.** E12 watches SLOs and E19 emits lifecycle names; neither keeps the process output of a destroyed sandbox.

#### F19 - Shared, integrity-pinned read-only dependency cache
**What.** A daemon-managed content-addressed package cache (npm/pnpm, later wheels) populated host-side with digests checked against the lockfile and mounted read-only in sandboxes, so installs work offline.

**Cited limitation / incident class.**
- `.planning/v17.0-MILESTONE-AUDIT.md:20` - sandbox HOME is per-session scratch; the pnpm store persists only within one session's volume.
- `docs/clean-room.md:25-26` - a clean room has no egress, so it cannot install dependencies at all.
- `AGENTS.md` (`realm init` template) - policy `egressAllow` allows only `registry.npmjs.org:443` and `github.com:443`.

**Bot class (Muse, Grok Bot).** What changes: Bots keep their own caches and gain little; the risk is that a Bot machine seeds the cache, so seeding by a Bot must re-verify lockfile integrity. Value: low to medium.

**Agent class (Omp, Hermes Agent).** What changes: an Agent installs without egress and without re-downloading each session, and clean-room verification can install offline. Value: high. Risk: cache poisoning across projects; entries keyed by integrity hash, read-only and noexec, never trusted over the lockfile.

**Gains more:** Agent.

**Touch points.** `sandbox/Dockerfile` and mount spec, `src/runtime/hardening.ts` (the verifier must assert read-only and noexec), a cache broker beside `src/daemon/broker-core.ts`, `src/doctor`.

**Size:** L. **Hard limit / risk.** Adds a mount to the hardening surface; population needs host egress, not sandbox egress; disk growth bounded by the state quotas (`src/quotas/quotas.ts:28-30`).

**Proof.** Hermetic: a tampered entry fails the integrity check; hardening verifier flags a writable cache mount. Live: `pnpm install --offline` succeeds in a clean room.

**Not a duplicate because.** E17 pins the image; E9 brokers credentials. Neither provides a runtime package cache.

#### F20 - Project blackboard: attributed notes, questions and typed handoff packets
**What.** A per-project, append-only, attributed board in the state directory (not the workspace) with `board_post` and `board_read` tools and a CLI; a `handoff` entry carries claim ids (F01), a checkpoint id, a git ref and open questions, and transfers the claims atomically to the accepting actor.

**Cited limitation / incident class.**
- `src/knowledge/local.ts:1-4` - the knowledge tools are read-only and host-local; an Agent has no Realm-side channel to leave lessons.
- `docs/integration/worktree-graph-substrate.md:98-99` - the handoff wire shape beyond `graphId` is undefined.
- `.planning/v15.0-MILESTONE-AUDIT.md:32` - concurrent tool frames mean actors act without any shared coordination surface.

**Bot class (Muse, Grok Bot).** What changes: a Bot gets a structured inbox instead of scraping git logs for what an Agent did and wants. Value: high for asynchronous owner-driven work. Risk: agent-authored text read by a Bot's model is a prompt-injection path; entries are untrusted data, length-capped and labelled.

**Agent class (Omp, Hermes Agent).** What changes: Agents share notes across sessions and hand work to a Bot or another Agent with the claims attached. Value: high. Risk: the same injection exposure; state growth.

**Gains more:** Both.

**Touch points.** `src/knowledge/*`, `src/tools/dispatch.ts`, `src/contract/tools.schema.json`, `src/audit`, `src/daemon/sessions.ts`, F01.

**Size:** M. **Hard limit / risk.** Realm is not a ledger (Substrate is the sole writer of its ledger); the board is local, non-authoritative and never executed; entries are redacted and bounded.

**Proof.** Hermetic: append-only, caps, redaction, claim transfer atomic. Live: a Bot reads an Agent's handoff and the claims move.

**Not a duplicate because.** E13 (in flight) hands off between sandboxes via checkpoint under a fencing token; this is same-directory handoff between actors with claim transfer. E19 is outbound lifecycle events.


## 2. Fix-forward: defects and gaps in the Realm 20 mechanisms on `main`

Scope: E1/E6 (receipts, preflight), E3 (lifecycle), E4/E10 (confinement, egress contracts), E5 (leases), E2/E8 (snapshots, lineage), E7 (warm pool), E9 (brokers), E11/E12 (drift, health), E14 (clean room), E15 (budgets), E17 (images), E18 (reset), E19 (events). E13, E16 and E20 are in flight and are not reviewed.

**66 findings: 15 High, 32 Medium, 19 Low** (Low includes the two 'Low-Medium' and one 'Low/Medium' items; 'Medium/High' counted as High). Every finding below was read in code by a reviewer; the lead re-read the headline ones (Section 4). None was run: no test, build or live check was executed.

### 2.1 Cross-cutting themes (lead synthesis)

1. **Enforcement at decision or create time, not on the running sandbox or in-flight work.** FF-C-1 (per-phase egress never reaches the running sandbox: `src/runtime/egress-contract.ts:16-19`), FF-L-8 (fence checked once at admission, `src/daemon/daemon.ts:893-904`), FF-H-1/2/3 (the disk budget measures the checkpoint directory, not the workspace), FF-K-1 (a confinement overlay re-opens egress inside a 'denied' clean room), FF-C-4 (overlay capability ceiling inert when `capabilityTokens.mode` is `off`).
2. **'Self-verifying' digests are not authentication.** Binding receipts, reap receipts, clean-room receipts, reset receipts, drift reports, warm slots and the lineage head are all unkeyed sha256 over public canonical JSON, so any same-uid process can forge a body that verifies: FF-R-1, FF-R-5, FF-L-9, FF-H-9, FF-K-8, FF-S-5. FF-R-2 adds that a receipt is not bound to a binding epoch or fence, so it replays across down/up, reap and reset.
3. **Wall-clock time where a monotonic clock is needed.** Lease expiry and wedge age (FF-L-6), SLI windows and heal cooldown (FF-H-6), broker rate windows (FF-C-10), receipt windows (FF-R-11), warm-slot age (FF-K-8): a backward step extends a dead driver's lease or hides failures; a forward step erases history.
4. **The fence and the capability gate are not applied uniformly.** `tool` frames and (wrongly) `rollback-execute` are fenced; `egress-phase`, `snapshot-boundary`, `verify-clean`, `lease`, `up`, `down`, checkpoint restore and reset are not (FF-L-3/4, FF-S-10, FF-C-3, FF-K-3), and the control socket has no peer identity (FF-L-4: only a 0700 directory and 0600 socket).
5. **Crash windows and multi-step state without a lock.** Reset rollback wedging (FF-S-1), unsynced checkpoint trees under a synced lineage node (FF-S-6), lock-free undo (FF-S-7), no reset effect mutex (FF-S-8), reap receipt lost between destroy and write (FF-L-9), clean-room stage leaks (FF-K-6), events spool lock stealing (FF-R-7).
6. **Specified but not wired to a caller.** No stock host acquires or presents a lease (FF-L-5), nothing refuses a phase start without a receipt (FF-R-3), the monitor's heal cannot restart anything (FF-H-5), the warm pool pre-creates nothing (FF-K-5), boundary snapshots are never taken automatically and need a stopped sandbox (FF-S-2).
7. **Documentation and AGENTS.md overstate.** See 2.4.

### 2.2 Recommended filing order (highest value first)

FF-R-1, FF-R-2 (receipt authenticity and epoch binding), FF-L-1 (acquire over a fenced lease un-fences the session), FF-L-3 (rollback fence is unpresentable), FF-C-1 and FF-C-2 (egress contract not applied; phase lost on restart), FF-K-1 (clean room not hermetic under an overlay), FF-S-1 (reset rollback wedge), FF-S-3 (retention silently deletes entry snapshots), FF-H-1 and FF-H-5 (disk budget scope; heal cannot restart), FF-L-4 and FF-S-10 (fence coverage).

### 2.3 Findings

Index (sorted by severity, then slice):

| ID | Severity | Proposed Linear title |
|---|---|---|
| FF-C-1 | High | Realm 20 fix-forward: apply per-phase egress to the running sandbox (live policy set or recreate-at-seam) and report applied/unapplied in the switch reply |
| FF-C-2 | High | Realm 20 fix-forward: persist egress phase per session (atomic, hash-chained with the switch audit) and restore it on adoption; status/drift to show phase |
| FF-H-1 | High | Realm 20 fix-forward: diskMb must bound the sandbox/workspace footprint (or a container storage quota), not just checkpoints |
| FF-H-10 | Medium/High | Realm 20 fix-forward: drift sentinel must cover warm-pool slots and emit a reprovision proposal |
| FF-H-2 | High | Realm 20 fix-forward: apply disk budget to boundary/reset/CLI snapshots and check projected size before copy |
| FF-H-5 | High | Realm 20 fix-forward: wire restart-session/ensure seams into the monitor heal path, emit receipts+events, escalate on repeat failure |
| FF-K-1 | High | Realm 20 fix-forward: clean-room policy must strip confinement overlay so room egress is really deny-all (and test the rendered sandbox policy) |
| FF-L-1 | High | Realm 20 fix-forward: refuse lease acquire while the session lease is fenced (SESSION_FENCED) until the reap ends the session |
| FF-L-3 | High | Realm 20 fix-forward: carry the lease fence on rollback-execute (channel key, client, CLI --fence) and test it against a held lease |
| FF-R-1 | High | Realm 20 fix-forward: authenticate binding receipts (signature or issued-receipt register) so a recomputed sha256 is not a credential |
| FF-R-2 | High | Realm 20 fix-forward: bind binding receipts to session epoch + lease fencing token (+ phase/nonce) so down/up, reap and reset invalidate them |
| FF-S-1 | High | Realm 20 fix-forward: reset rollback must not require a snapshot it never took (wedges in rollback-failed, sandbox left stopped) |
| FF-S-2 | High | Realm 20 fix-forward: boundary snapshot/rewind needs a stop-free path (or a defined down/up seam) and restore-by-phase/node |
| FF-S-3 | High | Realm 20 fix-forward: lineage-aware checkpoint retention (hold boundary/reset snapshots, tombstone evictions, evict only after a successful copy) |
| FF-S-4 | High | Realm 20 fix-forward: record (not refuse) escaping symlinks and special files in snapshots, or quarantine and report them, so contamination cannot block snapshot/reset |
| FF-C-3 | Medium | Realm 20 fix-forward: gate egress-phase behind the lease fence + capability/binding receipt, record actor in audit, validate target before writing audit begin |
| FF-C-4 | Medium | Realm 20 fix-forward: refuse (or doctor-fail) a confinement overlay with capabilityTokens.mode=off; apply capability ceiling at the dispatcher independent of token mode |
| FF-C-5 | Medium | Realm 20 fix-forward: consume the env-parity inventory in compare(), verify graph/inventory digests at load, scope tools/paths/brokers per phase, add retirement-proof receipt |
| FF-C-7 | Medium | Realm 20 fix-forward: broker must not hand reusable bearer tokens to the sandbox (host-side signing/proxy or per-request scoped token); drop npm config set suggestion; state path allowlist is advisory |
| FF-C-8 | Medium | Realm 20 fix-forward: kill the host credential child (process group) on resolver timeout and cap concurrent resolvers |
| FF-C-9 | Medium | Realm 20 fix-forward: refuse tokenFile under any workspace root/sandbox mount at policy load; doctor-fail |
| FF-H-11 | Medium | Realm 20 fix-forward: add wedge/broker/start-latency SLIs and stop counting user command timeouts as service faults |
| FF-H-3 | Medium | Realm 20 fix-forward: drive disk-budget observation from a daemon timer and test the status->observeDisk wiring |
| FF-H-4 | Medium | Realm 20 fix-forward: per-loop session budgets from the control surface and a burn-rate forecast event |
| FF-H-6 | Medium | Realm 20 fix-forward: use a monotonic clock for SLI windows, heal governor and write-rate window |
| FF-H-7 | Medium | Realm 20 fix-forward: window-bounded SLI store and heal budget that survives session recreate |
| FF-H-8 | Medium | Realm 20 fix-forward: realm drift must exit 1 on stale reports; delete reports on session teardown; observe at session up |
| FF-K-2 | Medium | Realm 20 fix-forward: clean-room policy must clear brokers/confinement and derive receipt isolation from the policy actually applied |
| FF-K-3 | Medium | Realm 20 fix-forward: gate verify-clean behind a capability (exec-equivalent) and a per-caller concurrency limit |
| FF-K-4 | Medium | Realm 20 fix-forward: clean-room receipt records resolved commit sha, ref-only gate mode, and a builder-vs-clean comparison test with contaminated fixture |
| FF-K-5 | Medium | Realm 20 fix-forward: E7 either pre-provision real spares (driver rebind verb) with cold-vs-warm timing and a fair wait queue at the cap, or rescope/retire the pool |
| FF-L-2 | Medium | Realm 20 fix-forward: same-holder re-acquire must not return the live token (require the token to renew; make acquire of a live lease LEASE_HELD) |
| FF-L-4 | Medium | Realm 20 fix-forward: apply the lease fence (and the capability gate) to egress-phase, snapshot-boundary, verify-clean and lease control methods |
| FF-L-5 | Medium | Realm 20 fix-forward: wire lease acquire/heartbeat/fence into the host boot driver (or bound a lease's maximum age and require a capability token to acquire) |
| FF-L-6 | Medium | Realm 20 fix-forward: measure lease expiry and wedge age on a monotonic clock (persist boot-id + monotonic base) and add clock-regression tests |
| FF-L-7 | Medium | Realm 20 fix-forward: append audit lines for lease acquire/renew/release/refusals and carry the verified principal into lease.reject |
| FF-R-3 | Medium | Realm 20 fix-forward: phase-boundary snapshot must verify the binding receipt (window, host, liveness) before recording its digest |
| FF-R-4 | Medium | Realm 20 fix-forward: audit + emit every binding-receipt seam verdict (accepted and refused) and anchor issuance in the audit chain |
| FF-R-5 | Medium | Realm 20 fix-forward: lease/clean-room/reset receipt verifiers must check the audit-chain anchor by default (or be signed) |
| FF-R-6 | Medium | Realm 20 fix-forward: bound and prune events spool seq state (clean-room session scopes) instead of failing new sessions at 4096 |
| FF-R-8 | Medium | Realm 20 fix-forward: emit checkpoint/lease-fence/wedge-reap/clean-room/reset events and correct the delivery guarantee (or add retry) |
| FF-S-10 | Medium | Realm 20 fix-forward: apply the session lease fence to checkpoint restore, boundary and reset |
| FF-S-11 | Medium | Realm 20 fix-forward: rollback replay must verify the file still matches the audited post-write sha256 before restore/delete |
| FF-S-5 | Medium | Realm 20 fix-forward: anchor the lineage head (audit line with node hash / Substrate ledger) and treat a vanished lineage as a finding once one existed |
| FF-S-6 | Medium | Realm 20 fix-forward: fsync checkpoint tree, write manifest atomically (tmp+fsync+rename+dir sync) before the lineage node |
| FF-S-8 | Medium | Realm 20 fix-forward: take an exclusive reset lock (daemon-side or lock file with owner proof) before any step or rollback effect |
| FF-S-9 | Medium | Realm 20 fix-forward: reset must read the recreated container's actual image digest and report non-preserved in-sandbox state as an explicit inventory section |
| FF-H-9 | Low/Medium | Realm 20 fix-forward: authenticate drift reports (daemon-keyed MAC or audit-chain anchor) before realm drift/doctor trust them |
| FF-L-8 | Low-Medium | Realm 20 fix-forward: re-check the lease fence before each queued mutation commits and bound exec to the lease expiry |
| FF-L-9 | Low-Medium | Realm 20 fix-forward: write the reap intent/receipt before destroy (journal), keep receipts per reap, and make realm lease verify read the audit chain |
| FF-C-10 | Low | Realm 20 fix-forward: use monotonic time for broker rate windows; do not count shape-invalid requests against capability window |
| FF-C-6 | Low | Realm 20 fix-forward: canonicalise (realpath) overlay roots and base roots before the narrowing test; refuse symlinked overlay roots |
| FF-K-10 | Low | Realm 20 fix-forward: per-RUN apt snapshot check, run the two-build comparison and record the result, pin pnpm by hash`

Checked and found sound (no finding): `tar-extract.ts` (refuses absolute/`..`/hard links/devices, duplicates, anything below an extracted link; O_EXCL|O_NOFOLLOW; 512 MiB / 200k-entry caps; git archive capped at 128 MiB, `git-broker-host.ts:219`). Its bomb limits are untested (`test/session/tar-extract.test.ts`). Warm claim is exactly-once by atomic rename with begin/end audit pairing (`warm-pool.ts:443-465`). A claim crash after rename loses the slot, never duplicates it. Slot ids `w<12hex>` cannot collide with session ids `p<12hex>` (`paths.ts:88-104`), so the ledger's id-union cannot be used to bypass the cap. Claim, reserve, evict and refill are synchronous with no await between check and reserve (`daemon.ts:608-609`, `warm-pool.ts:364-369`), so I found no in-process TOCTOU. A slot carries no workspace, pin or token, so it cannot carry another project's state. The image is fixed per daemon life, so `image-changed` slots are reaped only at adopt. The policy does not enter a slot. The drift sentinel has no warm-pool dimension (`grep -i warm src/health docs/env-drift.md` is empty), so 'pool templates included' (E11) has nothing to detect here. |
| FF-K-6 | Low | Realm 20 fix-forward: dispose late-settling clean-room stages, sweep .realm-clean-rooms at startup, retain/compact per-room audit files |
| FF-K-7 | Low | Realm 20 fix-forward: refuse or relocate clean-room staging when any live session's workspace contains the staging root |
| FF-K-8 | Low | Realm 20 fix-forward: warm slots: monotonic/validated age, clamp future readyAtMs, enforce size at runtime |
| FF-K-9 | Low | Realm 20 fix-forward: warm-pool slot listing must not fail admission when the pool is disabled |
| FF-L-10 | Low | Realm 20 fix-forward: add a typed recovery for an unreadable lease record (quarantine + counter floor) and verify file mode/owner |
| FF-R-10 | Low | Realm 20 fix-forward: make lifecycle programme-state mapping derivable (programmeStateOf(snapshot, checkpoints)) or drop unimplemented states |
| FF-R-11 | Low | Realm 20 fix-forward: bound clock-skew handling for binding-receipt windows`

Not found: Canonical JSON is key-sorted with no whitespace and uses `JSON.stringify`, which matches ES semantics. Binding-receipt fields are pattern-bounded and workspace is the only free string, so I found no cross-implementation ambiguity there beyond Unicode/escape behaviour of non-JS verifiers (unverified; no other implementation in repo). The spool torn-tail handling is correct (`src/observe/log-file.ts:83-90,117-138`). |
| FF-R-7 | Low | Realm 20 fix-forward: events spool lock ownership (token) and durable seq high-water so seq cannot repeat |
| FF-R-9 | Low | Realm 20 fix-forward: canonicalise (realpath) the workspace in binding receipts |
| FF-S-12 | Low | Realm 20 fix-forward: boundary needs an explicit iteration/attempt key and must report staleness |
| FF-S-13 | Low | Realm 20 fix-forward: exclude .realm-clean-rooms from checkpoint scans and the reset workspace digest |
| FF-S-14 | Low | Realm 20 fix-forward: lineage rotation/compaction with an anchored continuation record |
| FF-S-7 | Low | Realm 20 fix-forward: boundary/create undo must hold the session lock, skip removal when a node references the checkpoint, and bind the parent to the snapshot's head |


### 2.3.L Leases / control channel (FF-L)

#### FF-L-1 - `acquire` over a fenced lease silently un-fences the session and defeats the reap retry
- Severity: High. The fence is the E5 safety latch; any control-socket caller can clear it on a session whose reap is pending, failed or abandoned.
- Evidence: `src/session/lease.ts:185-198` — `acquire` only refuses when `isLeaseLive(held)`; `isLeaseLive` (`src/core/lease-contract.ts:105-107`) requires `status === "held"`, so a `fenced` record falls through to `token = counter+1` and is overwritten with a fresh `held` lease. `src/daemon/lease-service.ts:257-263` (`control`) only requires `input.live` (registry entry present, which is true throughout a pending/failed reap), no holder/token proof. `inspect` (`lease-service.ts:324-327`) then sees `held` with ~0 overdue and returns `undefined`. `attempts` is never reset except on success/`sessionEnded` (`:284`, `:369`), so after a later overdue the session is `abandoned` at once (`:338-344`). `docs/leases.md:22` documents 'a fenced lease issues the next token' but `:81-97` and the type comment (`lease-contract.ts:60-63`) promise the record stays fenced until the reap ends the session. Tests: `test/session/lease.test.ts:171-187` and `test/daemon/lease-service.test.ts:296-310` pin 'stays fenced' only without an intervening acquire; no test acquires over a fenced lease.
- Why it matters: the wedged driver wakes up (or any same-uid process runs `realm lease acquire --holder x`) during the up-to-100 s reap window (`REAP_TIMEOUT_MS`, `lease-service.ts:43`) or after the 3 failed attempts. The session is un-fenced with a new valid token, the detector stops reaping it, and the `SESSION_FENCED` refusal for tokenless callers (and the broker's `checkNotFenced`, `src/session/lease.ts:268-272`) disappears. The 'stays fenced for an operator' state is not stable.
- Proposed Linear title: `Realm 20 fix-forward: refuse lease acquire while the session lease is fenced (SESSION_FENCED) until the reap ends the session`

#### FF-L-2 - The holder label is public and re-`acquire` by label returns the live token
- Severity: Medium. The documented credential (the token) is obtainable by anyone who knows a label that `status` prints; it breaks 'one live driver' for any two drivers that pick the same label.
- Evidence: `src/session/lease.ts:185-189` — same holder acquiring while live returns `#renewed(...)` with the existing token; `grantOf` (`:409-419`) includes `token`. `leaseViewOf` (`src/core/lease-contract.ts:152-160`) puts `holder` in every status reply, and `statusFragment` is merged into `status`/`up`/`down` replies (`src/daemon/daemon.ts:451`). `lease-contract.ts:136-139` says the token is 'deliberately absent' from status because it is the holder's credential. `test/session/lease.test.ts:95-102` pins the keep-token behaviour. `docs/leases.md:133-135` says the token 'is not a secret' but only mentions reading the record or acquiring 'after expiry', not acquiring while live.
- Why it matters: a second driver that reuses a common label (`omp`, `loop`, a hostname) is treated as the same driver, shares the token and heartbeats the lease; neither gets `LEASE_HELD`. A same-uid process can read the label from `status`, take the token, renew it forever (no maximum lease age) and keep the true driver out of nothing while being indistinguishable from it.
- Proposed Linear title: `Realm 20 fix-forward: same-holder re-acquire must not return the live token (require the token to renew; make acquire of a live lease LEASE_HELD)`

#### FF-L-3 - `rollback-execute` can never present a fence: the holder is locked out and non-holders pass
- Severity: High. A documented guarantee is false and rollback is the recovery path.
- Evidence: `src/daemon/daemon.ts:399-402` — `fenceGuard` calls `leases.guard({ ..., tool: { rollback: {} }, fence: undefined })`. The frame carries no fence: `src/daemon/channel.ts:450-458` accepts exactly `selection,toSeq,planDigest`; `src/daemon/client.ts:85,522-525` `rollbackExecute(toSeq, planDigest)`; `src/cli/rollback.ts:152`. `decideFence` (`lease-contract.ts:90-102`) with a live lease and no token is `LEASE_HELD`. `AGENTS.md:41` and `docs/leases.md:36-37` say it 'runs only under the holder's current token'. `test/daemon/lease-service.test.ts:333` lists `rollback` only for the `guard` unit, never through the control method; no test runs `rollback-execute` against a held lease.
- Why it matters: while any driver holds a live lease, `realm rollback --yes` and `DaemonClient.rollbackExecute` fail `LEASE_HELD` for everyone, including the holder, so a leased session cannot be rewound until expiry/release. With no/expired lease any caller (stale driver without a token) rolls back freely, so the fence adds no protection exactly when a stale driver is the threat.
- Proposed Linear title: `Realm 20 fix-forward: carry the lease fence on rollback-execute (channel key, client, CLI --fence) and test it against a held lease`

#### FF-L-4 - The fence covers only `tool` frames and `rollback-execute`; every other mutating control method is unfenced and ungated
- Severity: Medium. 'One live driver per sandbox' does not hold for control-plane mutations, and the control socket has no caller authentication.
- Evidence: `src/daemon/daemon.ts:895-896` is the only `guard` call besides `:401`. `up` (`:840`), `down` (`:992-1002`), `egress-phase` (`:1012-1016`, `src/daemon/egress-phase.ts` has no lease reference), `snapshot-boundary` (`:948-955`), `verify-clean` (`:944-947`) and `lease` (`:936`) never consult the lease; `capabilityGate` is used only at `:877` (tool), `:968` (attach) and `:983` (desktop). Grep of `src/daemon/channel.ts` and `daemon.ts` for peercred/uid finds only the run-dir owner check (`channel.ts:1052-1054`) and the 0600 chmod (`:1066-1071`): no per-connection peer identity. `docs/leases.md:71-72` admits `lease` is not capability-gated. `capability-attach` under label auth mints a token for any host id the caller names (`daemon.ts:957-975`).
- Why it matters: a stale or second driver (or any same-uid process) can switch the leased session's egress phase, create boundary snapshots, `down` the session (which clears the holder's lease via `discardSession`, `daemon.ts:689`), or `acquire` the lease, without ever holding the token. The tool-level token requirement is therefore bypassable through the control plane.
- Proposed Linear title: `Realm 20 fix-forward: apply the lease fence (and the capability gate) to egress-phase, snapshot-boundary, verify-clean and lease control methods`

#### FF-L-5 - No stock host acquires or presents a fence, so one `lease acquire` locks every MCP/ACP/Omp tool call out of the session indefinitely
- Severity: Medium. A single unauthenticated control call turns every standard host's mutating tools into `LEASE_HELD`, and heartbeats can hold it forever.
- Evidence: grep finds `fence`/`lease` in no file under `src/omp`, `src/mcp`, `src/acp`, `src/host`; only `src/daemon/client.ts:76-78,490-498` (optional `fence`) and `src/cli/lease.ts`. `docs/leases.md:131-132` admits 'No host plugin acquires a lease by itself'. Default policy is `mode: enforce` (`src/core/policy.schema.json:121-131`). `renew` (`lease.ts:211-217`) has no maximum lease age.
- Why it matters: `realm lease acquire --holder x` followed by a renew loop makes every mutating call from the real agent host fail `LEASE_HELD` (retryable, so the host retries); the only exit is `down`. The E5 'one live driver' guarantee is also unusable by those hosts. [INFERENCE] about intended driver: the Realm 20 loop driver (not in this repo) is presumably the only acquirer.
- Proposed Linear title: `Realm 20 fix-forward: wire lease acquire/heartbeat/fence into the host boot driver (or bound a lease's maximum age and require a capability token to acquire)`

#### FF-L-6 - Lease ttl, heartbeat age and wedge age all use the wall clock persisted as ISO strings
- Severity: Medium. A backward clock step extends a dead driver's lease and delays wedge detection by the step; there is no monotonic component.
- Evidence: `src/daemon/daemon.ts:229,271` `clock = () => new Date()`; `src/session/lease.ts:174-175,211-216` (`expiresAt = now + ttl`, compare with `Date.parse`); `src/core/lease-contract.ts:95,106`; `src/daemon/lease-service.ts:324` `overdueMs = Math.max(0, clock() - lastHeartbeatAt)` clamps a negative age to 0. Only the tick `setInterval` (`:438`) is monotonic. Tests move an injected clock forward only (`test/daemon/lease-daemon.test.ts:210`, `lease-service.test.ts:187-189`); no backward-step test.
- Why it matters: an NTP step or VM resume of −N min makes a dead driver's lease 'live' for ttl+N and `overdueMs` 0, so other drivers get `LEASE_HELD` and the detector does not fence for that long; recovery is only `realm down`. A forward step expires every lease at once (holders get `LEASE_STALE_TOKEN` and must re-acquire).
- Proposed Linear title: `Realm 20 fix-forward: measure lease expiry and wedge age on a monotonic clock (persist boot-id + monotonic base) and add clock-regression tests`

#### FF-L-7 - Lease mutations are not audited and the identities in the records are self-declared
- Severity: Medium. The audit chain cannot say who acquired, renewed, released or took over a lease; `holder` is an arbitrary label.
- Evidence: `audit(` is called only at `src/daemon/lease-service.ts:216` (`lease.reject`) and `:386` (`session.reap`); `control` (`:257-277`) writes only `logger.info` and metrics. `FenceGuardInput` (`:~120-130`) has no principal, so `lease.reject` lines carry only session, tool name, code and correlation id even when the call's token was verified (`daemon.ts:877-892` computes `verdict.principal`, passed to the dispatcher at `:911`, not to the guard). The reap receipt's `holder` (`lease-contract.ts:154`) is the unauthenticated label. The channel does refuse client-named host keys (`channel.ts:388-401`), so tool-line attribution is token-derived, but lease ops have none.
- Why it matters: after a lease takeover (FF-L-1/2/4) or a stuck lockout (FF-L-5) the chain shows nothing about who did it or when; a refused stale driver cannot be tied to a verified host.
- Proposed Linear title: `Realm 20 fix-forward: append audit lines for lease acquire/renew/release/refusals and carry the verified principal into lease.reject`

#### FF-L-8 - The fence is checked only at admission; in-flight and queued mutations survive expiry, takeover and fence
- Severity: Low-Medium. Enforcement is at decision time, not on the running work.
- Evidence: `src/daemon/daemon.ts:893-904` calls `leases.guard` once, then `await resolved.entry.handle.dispatcher.call(...)` with the entry captured before the guard; neither the dispatcher nor the store is re-checked. A destroy only happens for the wedge case (runner unresponsive); an overdue lease on a responsive runner is left alone by design (`lease-service.ts:334-336`, `test/daemon/lease-daemon.test.ts:243-255`).
- Why it matters: driver A's long `exec`/queued `write` admitted before its lease expired keeps mutating after driver B acquires and is writing. The doc claim 'its stale driver's write is rejected' only holds for calls admitted after expiry.
- Proposed Linear title: `Realm 20 fix-forward: re-check the lease fence before each queued mutation commits and bound exec to the lease expiry`

#### FF-L-9 - Reap receipt durability: crash windows, a single overwritten receipt, and verify accepts any self-consistent forgery
- Severity: Low-Medium.
- Evidence: order is fence persist (`lease-service.ts:349`) → destroy, which also clears the lease and appends `session.destroy` (`daemon.ts:689-694`) → receipt issue → `writeReap` (`lease-service.ts:381`, failure only logged `:383`) → `session.reap` audit (`:386`, failure only logged). A crash after destroy leaves no receipt and no `session.reap` line; the action still reports `reaped`. `writeReap` (`lease.ts:~284-287`) writes one `<id>.reap.json`, so each reap overwrites the last; the chain keeps only the digest. `realm lease verify` (`src/cli/lease.ts:95-112`) recomputes the digest and checks the audit digest only if the operator passes `--audit-digest`; it never reads the chain; `docs/leases.md:108` concedes the digest 'proves no issuance'. The receipt hardcodes `runner: "unresponsive"` (`lease-contract.ts`) even when a previously fenced lease is reaped on a later tick without re-probing (`lease-service.ts:333-336`).
- Why it matters: E5 done-when needs 'the reap receipt lands'; a crash between destroy and write loses it, and earlier receipts cannot be re-verified. A forged receipt passes `verify` unless the operator supplies the right digest.
- Proposed Linear title: `Realm 20 fix-forward: write the reap intent/receipt before destroy (journal), keep receipts per reap, and make realm lease verify read the audit chain`

#### FF-L-10 - A corrupt lease record bricks the workspace's mutating tools with no in-product recovery; the store has no integrity binding
- Severity: Low.
- Evidence: `guard` fails closed on any read error (`lease-service.ts:206-226`); `sessionEnded` swallows a failing `end` (`:280-290`), so `down`/`up` cannot clear it; `heal` has no repair (`src/doctor/heal.ts:119-122`); doctor tells the operator to restore from backup or remove the file by hand (`src/doctor/lease-check.ts:~66-72`) while the same file says never to edit/delete. `lease.ts:402` writes records without any MAC, so a same-uid edit that lowers `counter` re-issues tokens (the invariant `lease.ts:3-6` relies on file integrity). The doctor fix text promises 'mode 600 records' but the code verifies only the directory mode (`lease.ts:77-81,306,377,400`; I found no file-mode check — not exhaustively verified inside `openCanonical`).
- Why it matters: one truncated/hand-edited file turns every mutating call on that session into `LEASE_STORE_FAILED` until an operator intervenes; a same-uid writer can also roll the fencing counter back.
- Proposed Linear title: `Realm 20 fix-forward: add a typed recovery for an unreadable lease record (quarantine + counter floor) and verify file mode/owner`


### 2.3.R Receipts / lifecycle / events (FF-R)

#### FF-R-1 - Binding receipt is an unauthenticated sha256: any process can forge a credential the seam accepts
- Severity: High. The credential E1/E6 hands to Core and Substrate has no secret, key or issuance proof, so the credential claim is hollow.
- Evidence: `src/core/binding-receipt.ts:120-125` `digestOf` is plain `createHash("sha256")` over canonical JSON; `:371-407` `verifyBindingReceipt` checks shape, recomputed digest, host, exact two-check set, workspace and sessionId equality, window and `bindingLive`. Nothing checks issuance (no HMAC or signature, no receipt id or nonce, no issued-receipt register). The module comment (`:12-14`) and `src/cli/preflight.ts:17-22` concede the digest is not an issuance proof. The tests (`test/core/binding-receipt.test.ts:167-198`, `test/cli/preflight.test.ts:174-201`) only reject forgeries that vary host or check set. Nothing pins that a forgery with the right host and checks is refused, and it is accepted. `realm.binding.receipt.issued` (`src/events/fabric.ts:65-77`) records the digest in the spool, but `runVerify` (`src/cli/preflight.ts:317-386`) never consults it.
- Why it matters: anyone who knows the workspace path can build a valid body. `sessionId` is a pure function of the path (`src/session/paths.ts:99-105`), `muse-ssh` is a constant, and the two check ids are constants. They set `issuedAt` to now and recompute both digests. `realm preflight --verify` then returns accepted whenever the session is live, and a cross-repo verifier that calls `verifyBindingReceipt` offline accepts it unconditionally. A loop therefore never has to run pre-flight. The `--receipt` provenance recorded by `checkpoint boundary` (FF-R-3) is likewise forgeable. Fix: sign receipts (the `realm anchor key` keypair already exists) or add a receiptId and a verify-time lookup in an issued-receipt register.
- Proposed Linear title: `Realm 20 fix-forward: authenticate binding receipts (signature or issued-receipt register) so a recomputed sha256 is not a credential`

#### FF-R-2 - Receipt is not bound to a binding instance, lease fence or phase: replay across down/up, reap and reset
- Severity: High. A pre-reap or pre-reset credential becomes valid again, and a fenced second driver can present it.
- Evidence: `src/session/paths.ts:99-105` derives sessionId from sha256 of the workspace path only. Receipt fields (`src/core/binding-receipt.ts:132-145`) are workspace, sessionId, host, window and checks, with no epoch, container id, lease fencing token, holder, nonce or phase. `purpose` is the constant `phase-start` (`:24`). `verifyBindingReceipt` has no one-time-use or audience check. The test "a receipt for ... a rotated session" (`test/core/binding-receipt.test.ts:137`) only works because the test injects a different sessionId. A real session id never rotates for the same workspace.
- Why it matters: (a) `realm down` then `up`, a wedge reap (`src/daemon/lease-service.ts:358-392`) followed by re-up, or a Great-Reset recreate all leave the same sessionId, so a receipt issued before the event is accepted after it, as long as the new session is active and the broker answers. (b) E5's fencing is bypassed: a stale driver holding an old receipt passes the seam. The receipt has no `fencingToken`. (c) The same receipt is replayable at every seam for 15 to 60 minutes. It is not scoped per phase, although E1 describes a "scoped" credential. The only revocation is the live re-check at presentation time (`src/cli/preflight.ts:317-355`), a point-in-time check with no TOCTOU protection. The phase starts afterwards, and nothing re-checks it. Fix: put an issuance epoch (container id or `session.upAt`) and the current lease fencing token in the body, and make verify compare them.
- Proposed Linear title: `Realm 20 fix-forward: bind binding receipts to session epoch + lease fencing token (+ phase/nonce) so down/up, reap and reset invalidate them`

#### FF-R-3 - "No live binding, no phase start" is enforced nowhere in Realm; the phase-boundary seam records any receipt without verifying it
- Severity: Medium. This is a design gap against E1's stated intent, and the sole in-repo seam that could enforce it does not.
- Evidence: `grep` shows `verifyBindingReceipt` has exactly two callers, `src/cli/preflight.ts:350` (the CLI `--verify`) and `src/session/reset.ts:569` (reset verifies a receipt it just issued itself, `:567`). The daemon, dispatcher and control methods never require or check a receipt. `checkpoint boundary --receipt` goes through `readReceiptDigest` (`src/cli/checkpoint-lineage.ts:147-172`), which checks only `isBindingReceipt`, digest recompute and workspace/session equality. It does not check expiry, host, check set or liveness. The daemon then accepts any 64-hex `receiptDigest` over the control socket (`src/daemon/channel.ts:467`, `src/daemon/boundary.ts:51`) and stores it as the lineage node's receiptDigest (`src/session/checkpoint-lineage.ts:188,258`).
- Why it matters: an expired, forged or other-host receipt gets recorded as "the binding receipt the loop held at the boundary". A same-uid process can write any digest with no receipt at all. Any caller that skips `realm preflight --verify` starts phases with no live binding. Realm's own record gives a false sense of E1 coverage. Fix: boundary verification runs `verifyBindingReceipt` (window, host, liveness) before recording the digest, and refuses with a catalogue code otherwise.
- Proposed Linear title: `Realm 20 fix-forward: phase-boundary snapshot must verify the binding receipt (window, host, liveness) before recording its digest`

#### FF-R-4 - Seam verdicts leave no record: accepted and refused presentations are neither audited nor emitted
- Severity: Medium. E1's "expired receipt refused at a seam" and E6's "receipts into the verdict provenance graph" cannot be evidenced from Realm's own records.
- Evidence: `runVerify` (`src/cli/preflight.ts:317-386`) returns stdout and stderr only. It calls no `appendAudit` and no emitter. Only issuance emits an event (`:304-309`), and only to the local spool, not the audit chain. The event vocabulary (`src/events/envelope.ts:25-31`) has no seam-verdict name. Docs: `docs/integration/events.md` lists no verdict event either.
- Why it matters: a refused (expired, mismatched) presentation, which is the interesting security signal, is invisible, as is an accepted one. The spool is an unauthenticated JSONL file (`eventIdOf`, `envelope.ts:69-72`, is a recomputable hash), so even issuance is not tamper-evident. A single audit pair (`binding.verify` begin/end) and a `realm.binding.receipt.verified|refused` event would fix it.
- Proposed Linear title: `Realm 20 fix-forward: audit + emit every binding-receipt seam verdict (accepted and refused) and anchor issuance in the audit chain`

#### FF-R-5 - All four receipt families verify as "accepted" (exit 0) for a forged body; reap and clean-room verifiers do not consult the anchor they have
- Severity: Medium. The CLI verifiers exit 0 on forgeries, and gate consumers will script on that exit code.
- Evidence: `src/cli/lease.ts:108` calls `verifyReapReceipt(parsed, args.auditDigest === undefined ? {} : {...})`. `auditDigest` and `sessionId` are optional in `ReapExpectation` (`src/core/lease-contract.ts:337-340`), and the audit chain is never read by default (`:355-366`). `src/core/clean-room-receipt.ts:292-302` `verifyCleanRoomReceipt` is shape plus digest only, and `realm verify-clean --verify` (`src/cli/verify-clean.ts:9,60-67`) is just that. The clean-room audit result line does carry the digest (`src/session/clean-room.ts:121`, `auditEnd(..., receipt)`), but nothing reads it. `src/core/reset-contract.ts:430-439` `verifyResetReceipt` checks shape, digest and session/workspace only, and never checks the cited `bindingReceiptDigest`.
- Why it matters: a hand-written `{outcome:"exited", exitCode:0, ...}` clean-room receipt with a recomputed digest returns valid, which defeats the "clean-room gate catches contaminated builder output" intent for any consumer that trusts `--verify`. A forged reap receipt is accepted unless the operator passes `--audit-digest`. Fix: `--verify` should resolve the session audit chain and require a matching result line, or the receipts should be signed (as in FF-R-1).
- Proposed Linear title: `Realm 20 fix-forward: lease/clean-room/reset receipt verifiers must check the audit-chain anchor by default (or be signed)`

#### FF-R-6 - Events spool seq state is unbounded and permanently fails new sessions after 4096 scopes (clean rooms mint one-shot sessions)
- Severity: Medium. It is a silent, permanent loss of lifecycle events for every new session once the cap is hit.
- Evidence: `src/events/spool.ts:31,215-217` refuses any session scope not already in seq.json once `seqs.size >= MAX_TRACKED_SESSIONS` (4096), with category `capacity`. Entries are never pruned. Clean rooms go through `newEntry` (`src/daemon/clean-room-host.ts:84`), and `newEntry` passes `events` to `buildHandle` (`src/daemon/daemon.ts:480`), which attaches the bus (`src/realm/compose.ts:184`). So every room's lifecycle transitions are spooled under a unique one-shot id, adding a seq entry that is never removed. `persistSeqs` (`spool.ts:190-199`) also rewrites the whole map on every delivery, synchronously and on the daemon event loop. No test covers the cap or growth (`test/events/spool.test.ts` has no such case).
- Why it matters: roughly 4096 gate runs (E14 is per gate) exhaust the table. After that, real new sessions' events drop with `capacity`, counted only in `health.json`. Per-event cost grows linearly (about 160 KB written per event at the cap). Fix: prune or expire scopes (clean-room and warm-slot scopes especially), and make seq.json append-only or per-session.
- Proposed Linear title: `Realm 20 fix-forward: bound and prune events spool seq state (clean-room session scopes) instead of failing new sessions at 4096`

#### FF-R-7 - Spool sequence lock can be stolen and then released by the wrong holder; seq "never a repeat" is not guaranteed
- Severity: Low. It needs a holder stalled over 2 s (a SIGSTOPped CLI or slow disk), but it breaks the documented invariant.
- Evidence: `src/events/spool.ts:152-176` takes over any lock whose mtime is older than 2000 ms with `rmSync` then `mkdir`. Two waiters that both read stale can each `rmSync` the other's fresh lock. The holder's release is an unconditional `rmSync(lockPath, ...)` (`:158`, no owner token). `persistSeqs` uses a fixed `seq.json.tmp` (`:190-198`) and never fsyncs. `recoverSeqs` (`:113-125`) restarts a scope absent from retained files at seq 1.
- Why it matters: A stalled holder wakes, writes its stale-read seq+1, and removes the live holder's lock, giving duplicate `(sessionId, seq)` and a third writer. A lost or corrupt seq.json also resets counters of rotated-out sessions, so consumers keeping a per-session cursor (as docs/integration/events.md instructs) drop the new events as repeats. This contradicts `docs/integration/events.md` "never a repeat" and `envelope.ts:12-13`. Fix: owner-token lock files (pid plus nonce, compare before release and takeover), and fsync plus never regress below a persisted high-water mark.
- Proposed Linear title: `Realm 20 fix-forward: events spool lock ownership (token) and durable seq high-water so seq cannot repeat`

#### FF-R-8 - E19 event coverage is a local spool only, with no wedge, checkpoint, lease, reset, clean-room or drift events; delivery is not at-least-once
- Severity: Medium. E19's own list is up, bind, checkpoint, wedge, reap, and half of it is absent.
- Evidence: the event names are exactly six (`src/events/envelope.ts:25-31`). Emitters exist only in `src/realm/compose.ts:184` (bus), `src/daemon/daemon.ts:1341` (startup reap), `src/cli/preflight.ts:307`, `src/daemon/reconcile.ts:278` and `src/budgets/report.ts:40`. `src/daemon/lease-service.ts` takes no emitter, so a fence or wedge reap writes audit and metrics only (`:386-391`). Checkpoint boundary (`src/daemon/boundary.ts:49-68`) emits only a log line. `docs/integration/events.md:8-9` states there is no connection to Substrate. `src/events/emitter.ts:70-96` never retries a failed delivery, and `events.md` itself says "the event is lost, never queued", yet line 47 says "Delivery is at-least-once".
- Why it matters: a Substrate-side tail would see lifecycle transitions and nothing about the wedge/reap receipt, checkpoints, clean-room results or reset, and loses events silently on a full or locked spool. Delivery is at most once. Rotation (about 4 MB per file, `spool.ts:135`) drops unread events with no consumer ack.
- Proposed Linear title: `Realm 20 fix-forward: emit checkpoint/lease-fence/wedge-reap/clean-room/reset events and correct the delivery guarantee (or add retry)`

#### FF-R-9 - Receipt workspace string is not canonicalised, so a symlink or trailing-slash spelling yields a receipt the boundary refuses
- Severity: Low. It fails closed with a confusing POLICY_DENIED, and creates multiple distinct valid receipts per session.
- Evidence: `src/cli/preflight.ts:98-102,226-232` accept any string that starts with `/`, has no `..` segment and is longer than 1, and put it in the receipt unchanged (`issueBindingReceipt({workspace: args.workspace})`, `:281-285`). `isWorkspaceRoot` (`src/core/binding-receipt.ts:161-167`) allows `//`, `.`, trailing `/` and control characters. Liveness uses the realpath via `selectionOf` (`src/daemon/client.ts:241-249`). `readReceiptDigest` compares `parsed.workspace !== selection.workspaceRoot` (realpath) (`src/cli/checkpoint-lineage.ts:166-168`). The reset path passes the canonical path, so only the CLI path is affected.
- Why it matters: a receipt for `/ws/` or a symlinked path is valid at `--verify` with the same spelling but refused by `checkpoint boundary`. The same session yields several byte-different, simultaneously valid receipts. Fix: `realpathSync` in `parsePreflightArgs`, or reject non-canonical paths.
- Proposed Linear title: `Realm 20 fix-forward: canonicalise (realpath) the workspace in binding receipts`

#### FF-R-10 - Lifecycle contract's programme-plane mapping is documentation only; `bound` and `checkpointed` are not derivable
- Severity: Low. The contract is published but cannot be evaluated for E3/E1 consumers.
- Evidence: `src/core/lifecycle-contract.ts:66-108`. `bound` maps to the daemon's `unbound`, which `INITIAL_STATE` also is, so "bound" and "never bound" are the same state. `checkpointed` is "an orthogonal marker set when a checkpoint record exists", but `grep` finds no code that sets or reads it. `sealed` is `daemonState: stopping` with `isDaemonState:false`, while the reap receipt says `stateAfter: unbound` (`src/core/lease-contract.ts:243`). The only consumer is `src/cli/reset.ts:62`, which reads `programmeStates.bound.daemonState` as the "stopped" state, a different meaning from "binding held".
- Why it matters: a consumer cannot ask Realm which programme state a session is in, and the one in-repo use conflates "stopped" with "bound".
- Proposed Linear title: `Realm 20 fix-forward: make lifecycle programme-state mapping derivable (programmeStateOf(snapshot, checkpoints)) or drop unimplemented states`

#### FF-R-11 - Wall-clock-only expiry with no skew leeway
- Severity: Low. Verify and issue use the same host clock, so this is rare, but it matters for the cross-host `muse-ssh` consumers E6 targets.
- Evidence: issuance stamps `deps.now()` (`src/cli/preflight.ts:287`). Verify compares `now.getTime()` to `Date.parse(issuedAt/expiresAt)` (`src/core/binding-receipt.ts:396-402`) with no tolerance and no monotonic component. A forward step makes a fresh receipt `expired`, a backward step makes it `not-yet-valid`, and a backward step also extends an already issued receipt's life by the size of the step.
- Why it matters: a verifier on another host, or after an NTP step, refuses fresh receipts or honours stale ones. Fix: leeway parameter in `ReceiptPresentation`, and a seam-side issuance register with monotonic TTL.
- Proposed Linear title: `Realm 20 fix-forward: bound clock-skew handling for binding-receipt windows`

Not found: Canonical JSON is key-sorted with no whitespace and uses `JSON.stringify`, which matches ES semantics. Binding-receipt fields are pattern-bounded and workspace is the only free string, so I found no cross-implementation ambiguity there beyond Unicode/escape behaviour of non-JS verifiers (unverified; no other implementation in repo). The spool torn-tail handling is correct (`src/observe/log-file.ts:83-90,117-138`).`


### 2.3.C Confinement / egress / brokers (FF-C)

#### FF-C-1 - Per-phase egress contract is never applied to the running sandbox
- Severity: High — E10 'out-of-contract egress is refused' holds only for the credential broker. The sandbox's real network policy is whatever was rendered at create.
- Evidence: `src/runtime/egress-contract.ts:16-19` admits the limit: no OpenShell verb changes a running sandbox's policy, so a switch governs 'the daemon's own egress decisions' and the next create. The only consumers of `current()` and `decide()` are `src/daemon/seams.ts:405` (`egressAllowSource`, read at create in `src/runtime/session-execution.ts:269`) and `src/realm/compose.ts:243` (`admitEgress`, which feeds `broker-core.ts:266`). A grep of `src/` for `.decide(` and `egress?.` finds no other caller. `src/host/capabilities.ts:119` (`net.egress`) reads the merged `policy.egressAllow`, which is the initial phase's rules. `test/runtime/egress-contract.test.ts` and `test/daemon/egress-phase.test.ts` only exercise the pure object and the handler with fakes; nothing asserts a sandbox policy change.
- Why it matters: after build->test the sandbox can still reach every build-phase host (e.g. registry.npmjs.org:443) for its whole life, so the old phase's hosts stay reachable, contrary to `docs/policy-reference.md:689` ('the previous phase's hosts are denied from then on'). In the other direction, a later phase that names hosts the initial phase lacks can never reach them: the broker issues a credential, but the sandbox network policy still blocks the host. Neither failure is visible to the loop, because the switch reply reports success with no `appliedToSandbox` field. Egress is enforced at sandbox create time only.
- Proposed Linear title: `Realm 20 fix-forward: apply per-phase egress to the running sandbox (live policy set or recreate-at-seam) and report applied/unapplied in the switch reply`

#### FF-C-2 - Confinement phase is in-memory only, so a daemon restart silently reverts to the initial phase
- Severity: High — a restart or crash mid-loop re-opens the earlier phase's contract for the broker, and nothing records the regression.
- Evidence: `src/runtime/egress-contract.ts:62-63,94-95` keep `#phase` and `#rules` in private fields initialised to `resolved.initial`. `src/daemon/daemon.ts:232` builds a fresh `PhaseEgressContracts` per handle via `phaseEgressFor`. A grep for any phase persistence in `src/session/` or the store finds none (the only `egress.phase` strings are the audit tool names). Switches write audit lines but nothing replays them.
- Why it matters: a daemon crash, adoption after restart, or a `realm down`/`up` that rebuilds the handle puts the session back in `initial`, which is normally the widest phase (build). The adopted sandbox keeps the policy rendered at its create, so daemon and sandbox disagree, and the broker grants credentials the later phase should deny. The same applies to leases: the fencing token is persisted (E5), the phase is not.
- Proposed Linear title: `Realm 20 fix-forward: persist egress phase per session (atomic, hash-chained with the switch audit) and restore it on adoption; status/drift to show phase`

#### FF-C-3 - `egress-phase` is an unauthenticated, unfenced mutating control method with no actor in its audit
- Severity: Medium — any same-uid process on the control socket can advance the phase. It can also widen egress, because successor phases need not be subsets of the current one.
- Evidence: `src/daemon/daemon.ts:1012-1016` goes straight to `runEgressPhase` with no capability gate (compare the tool path, which runs `capabilityGate.check` at `:868-877`, and the lease fence `leases.guard` at `:896`). `src/daemon/channel.ts:482-491` validates only the frame shape. `src/runtime/egress-contract.ts:122-128`: `egress.phase.begin` is written before the target is validated, so any request, including a request for an unknown phase, appends two audit lines. The lines carry no caller. `egress-phase` is also not in `CONCURRENT_METHODS` (`daemon.ts:1076`) and takes no session lock.
- Why it matters: a stale, fenced driver (E5) that lost its lease can still switch phases. A same-uid process can step the session forward, and spam two audit lines per call. The switch is not tied to a binding receipt (E1/E6) or a phase boundary snapshot (E2), so the phase seam is not a credentialed seam.
- Proposed Linear title: `Realm 20 fix-forward: gate egress-phase behind the lease fence + capability/binding receipt, record actor in audit, validate target before writing audit begin`

#### FF-C-4 - Overlay capability ceiling is silently ignored when `capabilityTokens.mode` is `off`
- Severity: Medium — E4's 'tools' dimension is unenforced while the doctor and derive report it as tightened.
- Evidence: `src/core/confinement-derive.ts:344-345` sets `capabilityTokens.ceiling` and narrows only `shellEnabled` at policy level. `profileFor` (`src/capability/admit.ts:117-125`) is the only consumer of the ceiling. `src/capability/gate.ts:117-122` returns no gate unless mode is `enforce`. `src/doctor/confinement-check.ts:120-125` still reports 'pass ... N tightened'. No check in `applyConfinementOverlay` or the doctor ties the overlay to enforce mode. `test/core/policy-confinement.test.ts:91` only checks `profileFor`.
- Why it matters: with the documented opt-out `mode: off` (AGENTS.md says `off` is the opt-out), fs.write, fs.destructive, exec.argv and realm.heal remain callable although the overlay removed them. The 'tightened' counts in doctor and `realm confinement derive` are false assurance.
- Proposed Linear title: `Realm 20 fix-forward: refuse (or doctor-fail) a confinement overlay with capabilityTokens.mode=off; apply capability ceiling at the dispatcher independent of token mode`

#### FF-C-5 - The 'equivalence-or-tightening' proof is self-referential and has no retirement gate (E4 hard limit)
- Severity: Medium — the hard limit asks for a diff against the manual policy AND the env-parity inventory; only the first, derived from the same policy, exists.
- Evidence: `src/core/confinement-derive.ts:14-15` and `:62-63` fix `baseline: "external baseline not yet consumed"`. `derive()` builds the overlay from `inventoryOf(base)` (`:226,285`) and then calls `compare(overlay, inventory)` (`:297`) against that same inventory. A `WIDENED` result is reachable only for a hand-edited overlay. The loader never checks `graphDigest` or `inventoryDigest`; only a doctor warn does (`src/doctor/confinement-check.ts:112-118`). Credentials pass through unchanged (`derive.ts:169-171`). `brokers`/`gitCredentials` are not graph dimensions. Per-phase `paths` and `tools` are unioned session-wide (`derive.ts:242-247,276-280`), so only egress is per-phase. Nothing implements 'manual policy retires only on that proof'.
- Why it matters: a test phase that needs only fs.read keeps the build phase's fs.write/exec for the whole session. The 'proof' cannot catch a grant the manual policy and the overlay both over-grant.
- Proposed Linear title: `Realm 20 fix-forward: consume the env-parity inventory in compare(), verify graph/inventory digests at load, scope tools/paths/brokers per phase, add retirement-proof receipt`

#### FF-C-6 - 'Can only narrow' for workspace roots is lexical, but roots are realpath'd at bind
- Severity: Low — needs a symlink under a base root, plus an operator-chosen workspace under it.
- Evidence: `src/core/confinement-graph.ts:445-451` (`isPathInside` via `path.relative`, no realpath), used by `src/core/confinement-derive.ts:197,306` and `src/core/policy.ts:343` (`overlay.workspaceRoots.filter(path => policy.workspaceRoots.some(root => isPathInside(root, path)))`). `src/fs/root.ts:49-51` (`bindWorkspaceUnderPolicy`) pins each policy root with `bindRoot`, i.e. `realPath`.
- Why it matters: overlay root `/ws/proj` is accepted as 'inside `/ws`'. If `/ws/proj` is a symlink to `<owner home directory>` (the agent can create one in its writable root), the bound policy root becomes `<owner home directory>`, a widening the compare cannot see. `isPathInside` is also applied to the base root without canonicalisation.
- Proposed Linear title: `Realm 20 fix-forward: canonicalise (realpath) overlay roots and base roots before the narrowing test; refuse symlinked overlay roots`

#### FF-C-7 - Brokered secrets are scoped by label only, and the TTL is advisory (E9 'no raw credential in a sandbox')
- Severity: Medium — the credential's real scope is the host token's scope; the sandbox process keeps it.
- Evidence: `src/daemon/broker-core.ts:263-268` checks host and path allowlists against sandbox-supplied strings and then calls `resolve`. All three sources return the same credential regardless of path: `git-credential-source.ts:82-92` (`gh auth token` / `credential fill`) and `file-token-source.ts:97`. `expiresAtMs` is wall-clock and advisory: `sandbox/git-credential-realm.cjs:129-131` only prints `password_expiry_utc`, and the `token` verb prints the raw token on stdout (`:151`). The relay socket is the sandbox user's own (`:167,202-204`). The helper's header comment (`:141-142`) suggests `npm config set //registry.npmjs.org/:_authToken "$(...)"`, which persists the token to `~/.npmrc` in the scratch home. `docs/policy-reference.md` (brokers 'What it does not do') admits the TTL does not bound a token's validity, but `repos`/`paths` are presented as restrictions.
- Why it matters: any sandbox process obtains and retains a host-wide token (e.g. a `gh` token for all repos) after asking for one allowed repo. Linear, Notion and cloud-CLI 'brokers' are just a bearer file-token handed to the sandbox, not a proxy, so the E9 goal is not met by design.
- Proposed Linear title: `Realm 20 fix-forward: broker must not hand reusable bearer tokens to the sandbox (host-side signing/proxy or per-request scoped token); drop npm config set suggestion; state path allowlist is advisory`

#### FF-C-8 - Host credential child is not killed on timeout, so a sandbox process can leak host processes
- Severity: Medium — a hanging helper accumulates host processes at up to the broker rate.
- Evidence: `src/daemon/git-credential-source.ts:82-91` wraps `run(...)` in `withTimeout(..., 15_000)`. `src/core/timeout.ts:9-18` only races the promise. `runHostCommand` (`src/daemon/git-broker-host.ts:29-54`) kills the child only on the stdout cap and has no abort/kill path on timeout. Per-capability rate is 20/min and guard 120/min (`broker-core.ts:45-46`), each timed-out request frees its in-flight slot (`git-broker-relay.ts:111-128`).
- Why it matters: if the operator's credential helper blocks (keyring, GUI, network `gh`), every sandbox request leaves a live `git credential fill` / `gh` process on the host. A looping sandbox process can accumulate them without bound until fd or pid exhaustion.
- Proposed Linear title: `Realm 20 fix-forward: kill the host credential child (process group) on resolver timeout and cap concurrent resolvers`

#### FF-C-9 - `tokenFile` is not required to lie outside the workspace roots
- Severity: Medium — [INFERENCE on the container uid mapping] a token file inside a bind-mounted root is readable without the broker, bypassing audit, rate limits and the path allowlist. Overlay and policy files get this check.
- Evidence: `src/core/broker-registry.ts:155-176` checks only absolute path, length, NUL and `..`. `src/core/policy.ts:77-79` merely compiles the registry. `assertPolicyOutsideRoots` (`policy.ts:94,157-167`) is applied only to the policy and overlay. `src/daemon/file-token-source.ts:45-49,53-85` checks only owner uid and mode 0600/0400 on the final component. The doctor check `isTokenFileUnusable` does not check location.
- Why it matters: a token file placed in a workspace root is visible to the agent through the workspace mount, so the 'live sandbox scans clean of raw credentials' goal fails silently. `fs/credentials.ts` denies only fixed name shapes.
- Proposed Linear title: `Realm 20 fix-forward: refuse tokenFile under any workspace root/sandbox mount at policy load; doctor-fail`

#### FF-C-10 - Broker rate windows use the wall clock and count refused requests
- Severity: Low — a clock step back locks out the broker; a step forward resets the budget.
- Evidence: `src/realm/compose.ts:242` passes `nowMs: () => options.clock().getTime()` (default `new Date()`). `withinWindow` (`src/daemon/broker-core.ts:160-169`) prunes only while `at - recent[0] >= windowMs`, so future-dated entries never expire after a backward step. Every request, including malformed ones and ones refused at the host/path check, pushes an instant before it is decided (`:224,241`). `test/daemon/broker-core.test.ts:191,204` only advance a fake clock forward.
- Why it matters: an NTP or VM resume step back of N minutes makes a full window block git credentials for N minutes. A sandbox process can burn the 20/min git budget with bad-host requests and starve its own legitimate pushes.
- Proposed Linear title: `Realm 20 fix-forward: use monotonic time for broker rate windows; do not count shape-invalid requests against capability window`


### 2.3.S Snapshots / lineage / reset (FF-S)

#### FF-S-1 - Reset rollback wedges in `rollback-failed` (sandbox left stopped) when the workspace drifted before the snapshot was journalled
- Severity: High. The very case the code anticipates (a writer changes the tree between confirm and snapshot) ends in an unrecoverable journal and a stopped sandbox.
- Evidence: `src/session/reset.ts:502-512` journals `snapshot` only after the digest check at `:504`; a mismatch throws `RESET_REFUSED` before `persist`. `rollBack` -> `undoEffects` (`:616-639`) runs `workspaceDigestOf(...) !== expected` (`:625`) and then `recorded(journal.snapshot)` (`:626`), which throws `SCHEMA_INVALID` when no snapshot was journalled. `rollBack` (`:644-653`) turns that into `rollback-failed`. `runReset` refuses a `rollback-failed` journal (`:401-403`). `rollbackReset` retries the same undo (`:668-672`), which fails the same way. The sandbox restart is after the digest block (`:636-638`), so it never happens. Same path when the `stop` step fails with the sandbox still running and a live agent keeps writing: `journal.steps.stop !== 'done'`, so there is no stop, the digest differs, and there is no snapshot. Tests: `test/session/reset.test.ts:310-358` inject failures with an unchanged workspace only. No test has a workspace change between confirm and snapshot.
- Why it matters: a reset gated on `RESET_REFUSED` instead becomes `RESET_ROLLBACK_FAILED`. The session is down, `reset run` is refused, and the only way out is hand-deleting the journal. That defeats E18's "with rollback".
- Proposed Linear title: `Realm 20 fix-forward: reset rollback must not require a snapshot it never took (wedges in rollback-failed, sandbox left stopped)`

#### FF-S-2 - E2 boundary snapshot cannot be taken while the sandbox is live, so a loop with a live binding cannot snapshot at a seam; no rewind-by-phase exists
- Severity: High. It contradicts the E1+E2 composition (a live binding is required to start a phase, yet the snapshot requires the sandbox be unbound).
- Evidence: `src/daemon/boundary.ts:47` `sandboxRunning: () => entry !== null && entry.handle.controller.snapshot().state !== "unbound"`. `docs/checkpoint.md:130` (running sandbox is `LOCK_CONFLICT`; "the boundary does not stop or start a sandbox"). Dispatcher tools use the same rule (`src/tools/dispatch.ts:597-598`), so `checkpoint_create`/`checkpoint_restore` refuse in any admitted session. The only caller of the boundary is the CLI (`src/cli/checkpoint.ts:286,537`) and the reset (`src/session/reset.ts:143`); nothing in the daemon or lifecycle takes it "automatically" on a transition. Rewind = `realm checkpoint restore --id <opaque bnd-hash>` (`src/session/checkpoint-lineage.ts:165-168`); there is no restore by phase/label/node, and restore also needs the sandbox stopped.
- Why it matters: each phase transition forces `realm down`, which destroys the sandbox's in-container state, then `up`; the loop cannot satisfy both "live binding at the seam" and "snapshot at the seam" without that. A rewind target has to be looked up by hand.
- Proposed Linear title: `Realm 20 fix-forward: boundary snapshot/rewind needs a stop-free path (or a defined down/up seam) and restore-by-phase/node`

#### FF-S-3 - Quota eviction silently destroys phase-entry and pre-reset snapshots; lineage and verify still say ok
- Severity: High. With the default cap of 10, any loop with more than 10 phases loses its early rewind targets without notice.
- Evidence: `src/quotas/quotas.ts:28` `DEFAULT_MAX_CHECKPOINTS_PER_SESSION = 10`. `selectEvictionCandidates` (`:171-205`) holds only the newest, the only one, partials and active sessions; nothing in it protects lineage-referenced or boundary checkpoints. `src/session/checkpoint.ts:246-254` evicts before the copy (`:257`) and before the after-scan that can still fail `LOCK_CONFLICT` (`:261-263`), so a failed snapshot can still have deleted history. `src/session/lineage.ts:767-768` and `docs/checkpoint.md:178` report an evicted checkpoint as `unavailable` and do not change verify's exit code. `src/session/checkpoint-lineage.ts:215-217` then makes a repeat boundary for that key fail `SCHEMA_INVALID`. Nothing is tombstoned in the lineage or audit, so eviction cannot be told from a same-uid `rm -r`. Any process that can call `snapshot-boundary` (`src/daemon/daemon.ts:948`) can flood new labels and evict real history. No test covers eviction against boundary/lineage (`test/session/lineage.test.ts:170` only covers the verify report).
- Why it matters: E2 "any phase can rewind" and E8 "retention rule recorded" both fail. The only retention is oldest-first by mtime, unrecorded in the lineage.
- Proposed Linear title: `Realm 20 fix-forward: lineage-aware checkpoint retention (hold boundary/reset snapshots, tombstone evictions, evict only after a successful copy)`

#### FF-S-4 - A planted escaping symlink, FIFO or socket in the workspace makes every snapshot, boundary and reset fail
- Severity: High. An untrusted in-sandbox agent can block the recovery tooling; the reset exists to recover from contaminated state.
- Evidence: `src/session/checkpoint.ts:746-754`: a symlink resolving outside the root throws `PATH_ESCAPE`, and a non-regular file throws `POLICY_DENIED`, for the whole scan. The tests pin the refusal (`test/session/checkpoint.test.ts:293`, `:339`). `src/session/reset-inventory.ts:77-80` and `src/session/reset.ts:524,542` use the same scan with containment, so the inventory is dirty (`workspace-unreadable`) and `reset plan`/`run` refuse.
- Why it matters: `ln -s /etc/passwd ws/x` or `mkfifo ws/f` from inside the sandbox disables E2 boundary snapshots, E18 reset and the hash-verified restore path until a human cleans the tree. A hostile phase can sabotage rewind.
- Proposed Linear title: `Realm 20 fix-forward: record (not refuse) escaping symlinks and special files in snapshots, or quarantine and report them, so contamination cannot block snapshot/reset`

#### FF-S-5 - Lineage chain is not anchored outside its own directory; deleting the file verifies as ok
- Severity: Medium. The doc admits the chain is self-consistency only, but nothing in the repo pins the head, so tamper-evidence depends on the loop remembering it.
- Evidence: `src/session/lineage.ts:9-11` (same-writer can rewrite the whole chain; a truncated tail still chains). The file sits beside the checkpoints (`:6-7`). `:567-568` and `docs/checkpoint.md:178`: an absent lineage verifies as empty. `grep lineage src/audit src/daemon/anchor*` returns nothing. The `checkpoint.boundary` audit line carries `sha256: node.contentDigest` (`src/session/checkpoint-lineage.ts:200-206`), not the node hash, so the audit chain does not bind the head. The reset inventory pins `lineage.head` only inside the reset journal (`src/core/reset-contract.ts:135-141`); `verifyStep` re-checks the audit head (`src/session/reset.ts:560`) but not the lineage head (`:546`). `realm checkpoint verify` (`src/cli/checkpoint-lineage.ts:186-195`) passes without `--head`.
- Why it matters: a same-uid process can delete or rewrite the lineage and the manifest together and every check passes. The reset inventory treats an empty lineage as clean.
- Proposed Linear title: `Realm 20 fix-forward: anchor the lineage head (audit line with node hash / Substrate ledger) and treat a vanished lineage as a finding once one existed`

#### FF-S-6 - Checkpoint durability: tree and manifest are never fsynced, but the fsynced lineage node references them
- Severity: Medium. It only bites on power loss or kernel crash, but it breaks the "manifest is written last, so a manifest means complete" invariant.
- Evidence: `src/session/checkpoint.ts:257` (copy via `createWriteStream`, `:817`, with no sync), `:265-268` (`writeFile(..., 'wx')` of the manifest, no sync, not atomic). Compare `src/session/lineage.ts:174,803`, which fsync. `removePartialCheckpoint` (`:612-629`) treats any readable manifest, even a torn or empty one, as complete. `checkpointContentDigest` (`src/session/lineage.ts:503-516`) digests whatever bytes exist. A boundary retry then adopts it as the phase's entry node (`src/session/checkpoint-lineage.ts:230-259`). The restore `committed` marker is also unsynced (`checkpoint.ts:342`) while `backed-up` is synced (`:548`).
- Why it matters: after a crash the lineage can hold a durable node over a torn manifest or missing file data. Restore fails `SCHEMA_INVALID` exactly when the rewind is needed, and the id is permanently taken (`reserveCheckpointDir` -> `EEXIST`).
- Proposed Linear title: `Realm 20 fix-forward: fsync checkpoint tree, write manifest atomically (tmp+fsync+rename+dir sync) before the lineage node`

#### FF-S-7 - Failed lineage append deletes the checkpoint without the lock or a reference check
- Severity: Low. The window is narrow but it silently dangles a node that the caller was told succeeded.
- Evidence: `src/session/checkpoint-lineage.ts:260-262` and `:116-125` call `undoCheckpoint` (`:88-96`: `rm -rf` with no lock). `acquireSessionLock` never waits (`src/session/checkpoint-lock.ts:61-71`, immediate `LOCK_CONFLICT`). A concurrent boundary call for the same key that arrives after A's snapshot commit but before A's `add` sees the checkpoint exists and adds its own node (`checkpoint-lineage.ts:230`). If A's `add` hit `LOCK_CONFLICT` against B, A removes the directory B's node points at. Only the snapshot-failure path considers a racing winner (`:241-247`). The lineage parent is the head at `add` time, not at snapshot time, so history can misorder against restores.
- Why it matters: B reports `reused:false`; later verify shows the checkpoint as `unavailable` (looks like eviction), and rewind fails.
- Proposed Linear title: `Realm 20 fix-forward: boundary/create undo must hold the session lock, skip removal when a node references the checkpoint, and bind the parent to the snapshot's head`

#### FF-S-8 - Reset has no mutual exclusion on effects, only on journal writes
- Severity: Medium. It needs two concurrent `reset` invocations or `rollback` during `run`; both are owner operations.
- Evidence: `src/session/reset.ts:31-32` and `docs/reset.md:74` ("two runs cannot both advance: the second write is refused"). Effects run before the guarded write: `stopStep`/`restoreStep` call down/restore/up and only then `persist` (`:495-533`). `rollbackReset` on a `running` journal (`:661-673`) stops the sandbox and restores the tree while another process drives the same steps. `src/cli/reset.ts:172-234` shows the state machine runs in the CLI process, not the daemon. No lock is taken (only the checkpoint library's session lock per call).
- Why it matters: a second `run` (same confirm) or a `rollback` can stop or restart the sandbox, or overwrite the workspace, under the first run; the CAS failure arrives after the damage.
- Proposed Linear title: `Realm 20 fix-forward: take an exclusive reset lock (daemon-side or lock file with owner proof) before any step or rollback effect`

#### FF-S-9 - Reset's "pinned image" check is a tautology; the inventory omits all in-sandbox state; scratch is always empty in production
- Severity: Medium. E18's "preservation inventory" and "rollback" claims are weaker than the docs state.
- Evidence: `src/cli/reset.ts:195-204` `startSandbox` returns `{ imageDigest: config.image }`, and `src/session/reset.ts:489` compares it to `inventory.image`, which came from the same `config.image` (`:205-209`). `docs/reset.md:13` says "a sandbox created from any other image refuses the reset"; `docs/reset.md:119` concedes the image is not inspected. `src/cli/reset.ts:210-211` `readScratch` returns `[]`, so the verify scratch comparison (`reset.ts:553-558`) is vacuous. The inventory (`src/core/reset-contract.ts:121-149`) covers workspace, lineage, audit, policy, image and scratch only. Sandbox home, installed toolchains and processes are neither preserved nor reported. Rollback (`reset.ts:616-639`) restarts a fresh sandbox; it cannot return the destroyed one.
- Why it matters: a reset that recreates from a different image than configured passes. Anything an agent installed or configured inside the sandbox is destroyed, and a "rolled-back" journal (`docs/reset.md:71` "restored the session") does not restore it.
- Proposed Linear title: `Realm 20 fix-forward: reset must read the recreated container's actual image digest and report non-preserved in-sandbox state as an explicit inventory section`

#### FF-S-10 - Lease fencing does not cover checkpoint restore, boundary or reset
- Severity: Medium. E5's "stale driver's write is rejected" is only enforced on tool calls and `rollback-execute`.
- Evidence: `src/daemon/daemon.ts:400` wires `fenceGuard` only into the rollback context. `snapshot-boundary` (`:948-955`) and the CLI-process `restore`/`reset run` (`src/cli/checkpoint.ts:525-533`, `src/cli/reset.ts:227-233`) take no token. `grep -i 'lease\|fence'` over `src/cli/checkpoint.ts`, `src/cli/reset.ts`, `src/daemon/boundary.ts`, `src/session/reset.ts` and `src/session/checkpoint-lineage.ts` returns nothing.
- Why it matters: a fenced or wedged driver that is not the lease holder can still overwrite the workspace through `realm checkpoint restore` or `realm reset run`.
- Proposed Linear title: `Realm 20 fix-forward: apply the session lease fence to checkpoint restore, boundary and reset`

#### FF-S-11 - Audit-replay rollback overwrites and deletes blindly
- Severity: Medium. No compare-and-swap against the content the audited write produced.
- Evidence: `src/rollback/replay.ts:373-399` `restoreBytes` of the pre-image or `deleteCreated` unconditionally; planning (`:154-215`) checks only the audit record and the pre-image. `docs/rollback.md` promises to restore "the state as of chain seq N". A host or in-sandbox change outside an audited write, or a file recreated after a recorded create, is clobbered or deleted. This is called from `src/daemon/rollback-methods.ts:77-92`.
- Why it matters: a rollback after concurrent human edits silently destroys them.
- Proposed Linear title: `Realm 20 fix-forward: rollback replay must verify the file still matches the audited post-write sha256 before restore/delete`

#### FF-S-12 - Boundary is idempotent per (phase,label): a re-entered phase gets its stale first snapshot
- Severity: Low. It is documented (`docs/checkpoint.md:128`: use another label), but a loop re-entering a phase under the same label gets `reused:true` and an old state. The repeat check compares only the manifest digest, not the tree (`src/session/checkpoint-lineage.ts:209-219`).
- Why it matters: rewinding to "phase entry" on the second iteration silently loses the first iteration's work.
- Proposed Linear title: `Realm 20 fix-forward: boundary needs an explicit iteration/attempt key and must report staleness`

#### FF-S-13 - Clean-room staging lives inside the workspace and is not excluded from snapshots or the reset digest
- Severity: Low.
- Evidence: `src/session/clean-room-stage.ts:18` `.realm-clean-rooms` under the workspace root; `scanDirectory` (`src/session/checkpoint.ts:733-757`) has no exclusion, so the reset inventory (`reset-inventory.ts:77`) and every snapshot include a staged copy left by a crash or running concurrently.
- Why it matters: nested copies inflate checkpoints, and a verify-clean between `plan` and `run` changes the inventory digest.
- Proposed Linear title: `Realm 20 fix-forward: exclude .realm-clean-rooms from checkpoint scans and the reset workspace digest`

#### FF-S-14 - Lineage hard stop with no compaction
- Severity: Low. `src/session/lineage.ts:55,723-726`: the whole file is rewritten on every append and hits `POLICY_DENIED` at 16 MiB (about 27k nodes). Evicted checkpoints' nodes stay forever and there is no rotation or compaction command. A create then undoes its checkpoint.
- Proposed Linear title: `Realm 20 fix-forward: lineage rotation/compaction with an anchored continuation record`


### 2.3.K Warm pools / clean rooms / images (FF-K)

#### FF-K-1 - A confinement overlay silently defeats the clean room's egress denial, and the receipt still says `egress: denied`
- Severity: High. The room's whole premise (no network) is false whenever E4/E10 overlays are in use, and the signed-looking receipt asserts the opposite.
- Evidence: `src/daemon/clean-room-host.ts:28-39` builds the room policy as `{...policy, egressAllow: [], ...}` and never clears `confinement`. `src/daemon/daemon.ts:232` (`phaseEgressFor(policy, ...)`) builds a `PhaseEgressContracts` whenever `policy.confinement?.resolved` exists (`src/runtime/egress-contract.ts:152-164`; `resolved` is filled by the overlay merge, `src/contract/validate.ts:133-137`). `src/daemon/seams.ts:403-405` passes `egressAllowSource: () => egress.current().rules`, and `src/runtime/session-execution.ts:266-270` renders the sandbox `--policy` from `this.egressAllowSource?.() ?? this.egressAllow`, so the initial-phase contract wins over the room's empty `egressAllow`. The receipt isolation is a fixed literal (`src/core/clean-room-receipt.ts:28-32`); `open` only logs `isolation` (`clean-room-host.ts:187-192`) and never derives the policy from it. `docs/clean-room.md:25-26` repeats the claim. `test/daemon/clean-room-host.test.ts:144-162` asserts only `egressAllow: []` on the handle policy, never the rendered sandbox policy and never a policy carrying `confinement`.
- Why it matters: with an overlay active, code from the ref/checkpoint runs with the phase's allowlisted hosts (e.g. registry/github). The gate is no longer hermetic. A contaminated or hostile tree can fetch or exfiltrate, and the receipt vouches for isolation that did not hold.
- Proposed Linear title: `Realm 20 fix-forward: clean-room policy must strip confinement overlay so room egress is really deny-all (and test the rendered sandbox policy)`

#### FF-K-2 - `brokers` (E9) is not stripped from the room policy, so `hostSecrets: none` / `gitCredentials: off` are unproven
- Severity: Medium. A declared broker (file-token, registry, etc.) stays live inside a room that claims no host secrets.
- Evidence: `clean-room-host.ts:34-36` clears only the legacy `gitCredentials`. `policy.brokers` survives the spread. `src/realm/compose.ts:216-259` calls `compileBrokerRegistry(policy)` per handle and starts the relay on `active`, so the room's sandbox can request brokered credentials. `src/core/broker-registry.ts:215-232` compiles `brokers` independently of `gitCredentials`. No test covers `brokers` (`grep brokers test/daemon/clean-room-host.test.ts` is empty).
- Why it matters: the code under test, taken from a ref the builder may have influenced, can read a raw token inside the room. Egress is nominally denied (but see FF-K-1). The receipt's `hostSecrets: none` is a constant, not an observation.
- Proposed Linear title: `Realm 20 fix-forward: clean-room policy must clear brokers/confinement and derive receipt isolation from the policy actually applied`

#### FF-K-3 - `verify-clean` runs arbitrary argv with no capability-token check, a bypass of narrowed host tokens
- Severity: Medium. Default `capabilityTokens.mode` is `enforce`, yet this control method is an exec primitive outside the gate.
- Evidence: `src/daemon/daemon.ts:944-947` handles `verify-clean` with `resolveTarget(...)` only. The `tool` path checks `capabilityGate?.check({tool, token, ...})` at `daemon.ts:877`. The room exec goes straight through `registry.get(id).handle.dispatcher.call({exec})` (`clean-room-host.ts:88-89`). Checkpoint sources contain the whole tree, with no exclusions (`src/session/checkpoint-export.ts:20`; `grep exclude/.env/node_modules src/session/checkpoint.ts` is empty).
- Why it matters: any same-uid process, including one whose token denies `exec` or path-scoped reads, can run `grep -q SECRET /sandbox/.env; echo $?`-style probes against a checkpoint and read the exit code in the receipt (a 1-bit oracle per call). The same caller can loop `verify-clean` to occupy up to 10 cap slots for ~455 s each, evicting warm slots and refusing every `up`.
- Proposed Linear title: `Realm 20 fix-forward: gate verify-clean behind a capability (exec-equivalent) and a per-caller concurrency limit`

#### FF-K-4 - The clean room does not compare against builder output. `--checkpoint` is not pristine, and the `--ref` receipt does not pin a commit
- Severity: Medium. E14's done-when is 'catches contaminated builder output'. The code only runs a command in a copy.
- Evidence: `src/session/clean-room.ts:131-191` runs one argv and issues a receipt with exit code and output digest. Nothing is compared with a builder result. `grep -ri contaminat src test docs scripts` returns nothing. `--checkpoint` copies the full snapshot (`checkpoint-export.ts:17-25`), so untracked, gitignored, `.env`, `node_modules` and `dist` content, including builder state, is carried in. `--ref` is `git archive` of a mutable ref name run in the builder-writable repo (`clean-room-stage.ts:123-125`); the receipt records `{ref, sha256(tar)}` (`clean-room.ts:83-85`), not the resolved commit sha. `docs/clean-room.md:65` admits `export-ignore`; `export-subst` rewriting and `.git/info/attributes` are not mentioned. No test builds a contaminated tree and shows the gate failing (`test/session/clean-room*.test.ts`, `test/daemon/clean-room-host.test.ts`).
- Why it matters: a builder that leaves a needed file untracked passes a checkpoint room. The receipt cannot be tied to a specific commit (the ref can move between request and consumption).
- Proposed Linear title: `Realm 20 fix-forward: clean-room receipt records resolved commit sha, ref-only gate mode, and a builder-vs-clean comparison test with contaminated fixture`

#### FF-K-5 - E7 'warm slot' is a readiness record. It gives no start-latency benefit beyond skipping one probe, has no fair queue, and no cold-vs-warm timing exists
- Severity: Medium. This is feature intent versus delivery; the docs are honest, but the done-when is unmet.
- Evidence: `src/session/warm-pool.ts:4-13` (no container is pre-created; slot = `{slotId, createdAtMs, readyAtMs, image}`, written at `:397`). The only effect of a claim is `daemon.ts:617` (`claimed === undefined ? await probe() : {ok:true}`), which skips one podman probe on evidence up to `maxAgeMs` (default 300 s) old. `docs/policy-reference.md:789-791` says it does not make `up` faster. At the cap there is no queue: `src/daemon/admission.ts:59-65` evicts a slot or throws `POLICY_DENIED` immediately. `grep -i 'fair|queue' warm-pool.ts admission.ts warm-pool-host.ts docs/warm-pool.md` finds nothing. No timing test or metric compares warm with cold; metrics are counters only (`warmPool-host.ts:62-91`). Each slot holds one of 10 cap slots (`size` max 10) while providing nothing a bound request can use.
- Why it matters: operators pay cap capacity for no measurable gain. A stale-ready claim skips the fast typed `PODMAN_*` refusal and fails later in create.
- Proposed Linear title: `Realm 20 fix-forward: E7 either pre-provision real spares (driver rebind verb) with cold-vs-warm timing and a fair wait queue at the cap, or rescope/retire the pool`

#### FF-K-6 - Clean-room residue: late stage success leaks a staged tree. Crash residue has no sweep. One audit file per room is never reaped
- Severity: Low (disk growth, same-uid-triggerable).
- Evidence: `clean-room.ts:141` bounds `stage` with `withTimeout(..., 120 s)`, which does not cancel it. On timeout `staged` is undefined, so `opened=false` and the code takes `ports.release` and skips `dispose` (`:150-166`). If `fill` then finishes, `.realm-clean-rooms/<id>` (up to 512 MiB, `tar-extract.ts:14`) stays forever (`docs/clean-room.md:43-44` admits it). `grep CLEAN_ROOM_STAGE_DIR src/daemon/startup.ts` and `src/session/reap.ts` are empty, so nothing sweeps `.realm-clean-rooms/*` at start. A crashed room is adopted as an ordinary session with its copy still on disk (`docs/clean-room.md:41-43`). Each room has its own session id, so `appendAudit` creates `<stateDir>/audit/<id>.jsonl` (`src/audit/log.ts:334`) with no retention (`grep rm src/audit` shows only temp files).
- Why it matters: repeated slow or timed-out `verify-clean` calls fill the workspace-root disk. Audit-file count grows without bound, which also lengthens the startup reconcile. [INFERENCE for the audit-count effect on startup time.]
- Proposed Linear title: `Realm 20 fix-forward: dispose late-settling clean-room stages, sweep .realm-clean-rooms at startup, retain/compact per-room audit files`

#### FF-K-7 - The staging dir sits under the shared workspace root. The overlap guard covers only the requesting workspace
- Severity: Low. [INFERENCE: depends on sandbox uid mapping.]
- Evidence: `clean-room-stage.ts:96` refuses only when the requester's own `deps.workspace` contains the stage dir. `docs/clean-room.md:25-31` tells operators to point `workspaceRoot` at a parent of projects, and a session whose workspace is the root itself is legal.
- Why it matters: a different bound session whose workspace is the root mounts `<root>/.realm-clean-rooms`, so its builder can read a staged copy of another project or modify the copy between `stage` and sandbox start. The unguessable room id (`c`+48 bits) prevents only pre-creation of that room's directory.
- Proposed Linear title: `Realm 20 fix-forward: refuse or relocate clean-room staging when any live session's workspace contains the staging root`

#### FF-K-8 - Warm-slot files are unauthenticated and age is wall-clock. Future-dated slots never expire; excess slots are trimmed only at restart
- Severity: Low (same-uid forging is already powerful; the clock case is plausible without an attacker).
- Evidence: `warm-pool.ts:142-168` accepts any JSON with matching fields. `#usable` is `nowMs - readyAtMs <= maxAgeMs` (`:409-411`), so a `readyAtMs` in the future, or after a backwards clock step, is valid forever and sorts as freshest (`:242`). The daemon uses `clock().getTime()` (`daemon.ts:390`). `adopt` is the only place that trims valid slots beyond `size` (`:283-289`); runtime reaping handles only malformed/expired (`:419-437`), and every slot file counts against the cap (`daemon.ts:299`). A forged excess pool makes `ledger.reserve` evict one per refused call.
- Why it matters: probe-skip evidence can be made permanent. A burst of forged slot files denies admissions until each is evicted or the daemon restarts.
- Proposed Linear title: `Realm 20 fix-forward: warm slots: monotonic/validated age, clamp future readyAtMs, enforce size at runtime`

#### FF-K-9 - A failing warm-dir read breaks every admission, even with the pool off
- Severity: Low.
- Evidence: `daemon.ts:299` wires `recordedIds: () => [...store.list(), ...warm.slotIds()]`. `listSlotIds` throws `SCHEMA_INVALID` on any non-ENOENT readdir error (`warm-pool.ts:188-197`). `AdmissionLedger.reserve`, `committedCount` and `isCommitted` call `recordedIds` (`admission.ts:54,86,95`).
- Why it matters: `<stateDir>/warm` unreadable (EACCES, or a file in its place) turns `up`, status counts and verify-clean into `SCHEMA_INVALID` with `warmPool.size: 0`. It also costs one sync readdir per call.
- Proposed Linear title: `Realm 20 fix-forward: warm-pool slot listing must not fail admission when the pool is disabled`

#### FF-K-10 - E17 reproducibility is audited and normalised, not measured. The snapshot check is weak and there is no re-pull verification
- Severity: Low (documented ceiling) / Medium for the done-when.
- Evidence: `docs/integration/toolchains.md:71,105` ('Not proven: that two real builds yield equal layer digests'). `sandbox/expected-digests.json` `determinism.acceptedUnpinned` keeps `corepack-package:pnpm`. `scripts/image/dockerfile-inputs.mjs:162` sets `snapshotConfigured ||= rest.includes('snapshot.debian.org')` and `determinism-manifest.mjs:126` only tests that one flag, so a new stage with a live-archive `apt-get update` passes. All four `apt-get update` RUNs today use the snapshot (`Dockerfile:170,303,471,533`). Equal manifests prove equal inputs (`verify-determinism.mjs:15-16`). `build-plan.mjs:65-71` records that Podman 5.4 lacks `--source-date-epoch`/`--rewrite-timestamp` (I confirmed locally: `podman build --help` shows only `--timestamp`). Nothing in `src/` verifies the pulled image against `expected-digests.json` at bind (only the configured `@sha256` pin plus the drift sentinel's image dimension; `npm run check:image-digests --image` is manual).
- Why it matters: the E17 'named digest re-pulls to same environment' claim rests on registry content addressing alone. The apt check can regress silently.
- Proposed Linear title: `Realm 20 fix-forward: per-RUN apt snapshot check, run the two-build comparison and record the result, pin pnpm by hash`

Checked and found sound (no finding): `tar-extract.ts` (refuses absolute/`..`/hard links/devices, duplicates, anything below an extracted link; O_EXCL|O_NOFOLLOW; 512 MiB / 200k-entry caps; git archive capped at 128 MiB, `git-broker-host.ts:219`). Its bomb limits are untested (`test/session/tar-extract.test.ts`). Warm claim is exactly-once by atomic rename with begin/end audit pairing (`warm-pool.ts:443-465`). A claim crash after rename loses the slot, never duplicates it. Slot ids `w<12hex>` cannot collide with session ids `p<12hex>` (`paths.ts:88-104`), so the ledger's id-union cannot be used to bypass the cap. Claim, reserve, evict and refill are synchronous with no await between check and reserve (`daemon.ts:608-609`, `warm-pool.ts:364-369`), so I found no in-process TOCTOU. A slot carries no workspace, pin or token, so it cannot carry another project's state. The image is fixed per daemon life, so `image-changed` slots are reaped only at adopt. The policy does not enter a slot. The drift sentinel has no warm-pool dimension (`grep -i warm src/health docs/env-drift.md` is empty), so 'pool templates included' (E11) has nothing to detect here.`


### 2.3.H Budgets / drift / health (FF-H)

#### FF-H-1 - diskMb budget measures only the checkpoint dir, not sandbox/workspace
- Severity: High: E15's "disk budgets are daemon-enforced" is not what is built; the only disk the budget sees is the checkpoint store.
- Evidence: src/realm/compose.ts:169-183 wires measureDiskBytes: duBytes(checkpointSessionDirOf(stateDir, sessionId)); src/daemon/seams.ts:227-232 (sessionQuotaUsage) walks the same dir; docs/policy-reference.md budgets.diskMb says it does not bound the workspace or sandbox tmpfs. No container storage quota is set (src/runtime/budget-resources.ts:14-27 covers cpu/memory/pids only). Write-rate is counted only in writeWorkspaceFile (src/tools/workspace.ts:138); bytes written by processes via exec (dd, redirects, build output) are never counted.
- Why it matters (scenario): an agent loop fills the workspace bind-mount/writable layer through exec and is never refused or reported; writeBytesPerMin is trivially bypassed via exec. Only cpu/memory/pids are real container limits.
- Primary location: `src/realm/compose.ts:169-183`
- Proposed Linear title: `Realm 20 fix-forward: diskMb must bound the sandbox/workspace footprint (or a container storage quota), not just checkpoints`

#### FF-H-2 - Disk gate only guards checkpoint_create and checks existing, not projected, size
- Severity: High: the one hard disk refusal is bypassed by every automatic snapshot path and can be overshot arbitrarily. beforeCheckpoint() is called in exactly one place, src/tools/dispatch.ts:614 (checkpoint_create). snapshotRecorded/takeBoundarySnapshot are also called from src/daemon/boundary.ts:44 (E2 phase-boundary snapshot, automatic per phase), src/session/reset.ts:143 and src/cli/checkpoint.ts:537,546; grep of those files for budget/disk finds nothing. src/budgets/gate.ts:117-126 refuses only when the EXISTING footprint is already >= diskMb; it never estimates the new checkpoint size.
- Why it matters (scenario): diskMb=100, footprint 0, 5 GB workspace: checkpoint succeeds, 5 GB lands, no soft event fired 'before exhaustion'; every phase-boundary snapshot repeats it with no gate at all. Also levelOf (src/core/budgets.ts:122) treats exactly-at-limit as soft while beforeCheckpoint refuses at >=, so the seams disagree at the boundary.
- Primary location: `src/budgets/gate.ts:114-129`
- Proposed Linear title: `Realm 20 fix-forward: apply disk budget to boundary/reset/CLI snapshots and check projected size before copy`

#### FF-H-3 - Disk soft/hard events fire only on a status/up/down poll; wiring untested
- Severity: Medium. observeDisk has one production caller: src/daemon/daemon.ts:456-460 (withUsage, i.e. a status/up/down reply). No timer, monitor tick, write or exec hook calls it, so with nobody polling status the soft event never fires; 'before exhaustion' depends on a client polling. The walk is best-effort and stale: src/daemon/seams.ts:161-167,221-254 single-flights with a 60 s cooldown, waits 250 ms, then falls back to the last completed walk indefinitely (and silently omits usage when none), so observeDisk can be fed an arbitrarily old value. beforeCheckpoint does a full uncached duBytes (16-wide readdir/stat walk, src/quotas/inventory.ts:69-120) bounded at 10 s (gate.ts:23), so a big checkpoint tree turns every checkpoint into TOOL_TIMEOUT (fail-closed but opaque). The withUsage->observeDisk wiring has no test (grep -rn observeDisk test hits only test/budgets/gate.test.ts).
- Primary location: `src/daemon/daemon.ts:455-462`
- Proposed Linear title: `Realm 20 fix-forward: drive disk-budget observation from a daemon timer and test the status->observeDisk wiring`

#### FF-H-4 - No burn forecast; session-level budgets have no production caller
- Severity: Medium (E15 says 'per loop with burn forecasts'). grep -rni forecast src finds only unrelated quota/desktop code; nothing projects when a budget will be exhausted, so events fire only after a level is crossed. Separately createRealmHandle's sessionBudgets option (src/realm/compose.ts:115,137) is read nowhere else in src (only test/tools/budgets-dispatch.test.ts passes it), so the 'a session can only tighten' path documented at docs/policy-reference.md:577-581 is unreachable in production: budgets are daemon-wide policy, not per loop/session.
- Primary location: `src/realm/compose.ts:113-137`
- Proposed Linear title: `Realm 20 fix-forward: per-loop session budgets from the control surface and a burn-rate forecast event`

#### FF-H-5 - Monitor-triggered heal can never restart anything; no escalation exists
- Severity: High: E12 done-when is 'receipted restarts with repeat-failure escalation'; code gives receipted no-ops. The monitor calls the session dispatcher heal (src/daemon/health-wiring.ts:117-127), whose seam is runHeal({stateDir, policyPath, env, runtimeConfig, workspace, dryRun}) at src/realm/compose.ts:194-203 with NO ensureDaemon/restartDaemon/restartSession/attachWorkspace/reapStaleClaims. Those are wired only by the CLI (src/cli/main.ts:733-745); without them ensure-daemon is recorded 'unsupported' (src/doctor/heal.ts:246-250). A burn from a crashed runner, failing probes or recoveries therefore leaves heal nothing to do (at most 0700 dirs/roots/workspace o+x), yet the attempt is committed (monitor.ts:157), audited ok, and spends the cap. docs/health-slos.md:59 ('a session in error ... is healed') overstates. No escalation anywhere: grep -rni escalat src/health src/daemon/health-wiring.ts docs/health-slos.md is empty; after window-cap the monitor only logs health.heal_skipped (monitor.ts:203-206), and it emits no events-fabric envelope for verdict/heal. Also monitor.ts:216-234 awaits Promise.all of evaluateSession, which awaits attemptHeal (up to 120 s), under the 'evaluating' guard: one session's slow heal suppresses every session's evaluation and sustained counters meanwhile.
- Primary location: `src/realm/compose.ts:194-203`
- Proposed Linear title: `Realm 20 fix-forward: wire restart-session/ensure seams into the monitor heal path, emit receipts+events, escalate on repeat failure`

#### FF-H-6 - SLI windows, heal cooldown and write window use wall clock; a jump erases or hides history
- Severity: Medium: affects every verdict and heal bound (NTP steps, VM resume). src/daemon/health-wiring.ts:84 passes nowMs = inputs.clock().getTime() (Date) to the monitor; samples are stamped with it via scopeMetrics (src/health/sli-recorder.ts:95-125). evaluateHealth ignores samples with atMs > nowMs (src/health/slo.ts:89-91), so a backward step hides every recent failure (healthy verdict) until the clock catches up; samplesOf permanently deletes events older than now-window (sli-recorder.ts:76-81), so a forward step erases history for good. HealGovernor.decide (src/health/heal-governor.ts:58-64) uses the same clock: a forward step empties attempts and resets the cooldown (burst of heals beyond maxAttemptsPerWindow), a backward step makes nowMs-last negative and blocks heals. BudgetGate's write window also defaults to Date.now (src/budgets/gate.ts:28,52-53,82) while exec timing correctly uses performance.now; a forward step clears the minute's write counter. No test covers a non-monotonic clock (grep 'backward|jump|monoton' test/health test/budgets finds only stub clocks).
- Primary location: `src/health/sli-recorder.ts:69-82`
- Proposed Linear title: `Realm 20 fix-forward: use a monotonic clock for SLI windows, heal governor and write-rate window`

#### FF-H-7 - SLI and heal-budget state evictable by volume and reset on session recreate
- Severity: Medium. (a) The recorder bounds memory by count, not window: each list keeps the newest MAX_EVENTS=4096 (src/health/sli-recorder.ts:13,34-39; pinned by test/health/sli-recorder.test.ts:34). More than 4096 successful exec/run_code calls (or status polls, which any same-uid client can issue freely) inside the 1 h window silently evict earlier failures, shrinking the effective window and masking a burn. (b) src/health/monitor.ts:121-138 sweep forgets recorder AND governor for any session the registry no longer holds; a destroy/reap followed by a fresh up starts with empty SLI history and an empty attempts list, so maxAttemptsPerWindow/cooldown (heal-governor.ts:58-64) are reset by exactly the wedge/reap churn they should bound, and 'repeat failure' can never be detected across a recreate.
- Primary location: `src/health/monitor.ts:121-138`
- Proposed Linear title: `Realm 20 fix-forward: window-bounded SLI store and heal budget that survives session recreate`

#### FF-H-8 - realm drift exits 0 for a stale clean report, even after the session is gone
- Severity: Medium: the command's stated invariant 'an environment never shown to match is not reported as matching' is broken for stale data. src/cli/drift.ts:93-99 computes stale but returns exitCode report.drifted ? 1 : 0; staleness only adds stderr text, and test/cli/drift.test.ts:99-105 pins 'stale: exit 0'. The sentinel observes only active sessions (src/health/monitor.ts:298) and nothing deletes <state>/drift/<id>.json on teardown (forget, monitor.ts:121-128, is memory-only), so after realm down or a dead daemon the last clean report returns exit 0 indefinitely. The first observation also happens one interval (5 min) after daemon start (monitor.ts:314-317, no immediate run), and the doctor item passes when no report exists (src/doctor/drift-check.ts:55-57). A gate scripting realm drift passes on an environment last verified arbitrarily long ago.
- Primary location: `src/cli/drift.ts:93-99`
- Proposed Linear title: `Realm 20 fix-forward: realm drift must exit 1 on stale reports; delete reports on session teardown; observe at session up`

#### FF-H-9 - Drift report integrity is an unkeyed hash; same-uid process can forge a clean report
- Severity: Low/Medium: same-uid is a trust boundary elsewhere but the CLI/AGENTS wording ('no report that verifies') invites trust. isDriftReport (src/health/drift.ts:241-242) accepts any file whose digest equals domainDigest('realm.drift.v1', body), a public unkeyed sha256; the code itself says 'a self-consistency check, not proof of origin' (drift.ts, DriftReport.digest comment). readDriftReport (src/health/drift-store.ts:49-65) additionally checks only sessionId equality. Any same-uid process can write <state>/drift/<id>.json with drifted:false, a fresh 'at' and a recomputed digest; realm drift and the doctor then report clean (exit 0). The report is not chained to the audit log either (only a per-transition sha256 field, monitor.ts:275).
- Primary location: `src/health/drift-store.ts:49-65`
- Proposed Linear title: `Realm 20 fix-forward: authenticate drift reports (daemon-keyed MAC or audit-chain anchor) before realm drift/doctor trust them`

#### FF-H-10 - Drift baseline is in-repo/config only; no reprovision proposal; pool templates uncovered
- Severity: Medium/High vs E11 done-when. (1) Baseline (src/daemon/health-wiring.ts:94-95): daemon-configured image digest, sandbox/expected-digests.json of the installed package (drift-observer.ts:40-80), and the digest of the policy the daemon loaded; docs/env-drift.md:8-9 admits the external inventory is unavailable. The toolchains dimension compares the io.realm.toolchains LABEL (drift-observer.ts:160) to that file; no toolchain is probed, so a mislabelled image passes and a custom image built from another release is permanently 'drifted'. (2) 'Auto-reprovision proposed': grep -rniE 'propos|reprovision' src/health src/doctor/drift-check.ts src/cli/drift.ts docs/env-drift.md is empty; the only remedy is the doc line 'realm down, then realm up'; no proposal artifact, event or audit line. (3) Pool templates: grep -rniE 'warm|pool|template' over src/health, drift-check, cli/drift is empty and the sentinel iterates the session registry (health-wiring.ts:88-93, monitor.ts:298), so warm-pool slots are never observed. (4) A transient libpod error yields UNOBSERVED (monitor.ts:102,246-250) = all four dimensions 'drifted/unavailable', emitting drift.detected.* audit lines and a detection count for a blip.
- Primary location: `src/daemon/health-wiring.ts:79-114`
- Proposed Linear title: `Realm 20 fix-forward: drift sentinel must cover warm-pool slots and emit a reprovision proposal`

#### FF-H-11 - SLO set omits wedge/broker/start-latency; user command timeouts count as service faults
- Severity: Medium vs E12 'start latency, wedge signals and broker errors'. The four indicators are status-latency, exec-success, probe-success, recoveries (src/health/slo.ts:18); grep -rniE 'wedge|broker|startLatency' src/health is empty, so E5 lease-wedge reaps and E9 broker refusals never feed a verdict and start latency is unmeasured. Status latency is recorded only when a client calls status (src/daemon/daemon.ts:837); with no polling it has <5 samples and never burns. TOOL_TIMEOUT is in SERVICE_FAULT_CODES (src/health/sli-recorder.ts:17-24) and execs time out at ~28-30 s (src/runtime/session-execution.ts:927-930), so a user's legitimately long build/test is booked as a service failure; five such calls in a quiet window give a high exec burn and, with heal enabled, a heal attempt.
- Primary location: `src/health/slo.ts:18-18`
- Proposed Linear title: `Realm 20 fix-forward: add wedge/broker/start-latency SLIs and stop counting user command timeouts as service faults`


### 2.4 Documentation / AGENTS.md drift (verified contradictions)

**Leases / control channel (FF-L)**

- `AGENTS.md:41` and `docs/leases.md:34-38`: 'rollback-execute on a leased session run[s] only under the holder's current token' — the frame has no fence member (`src/daemon/channel.ts:450-458`, `src/daemon/daemon.ts:399-402` hardcodes `fence: undefined`); with a live lease it is always `LEASE_HELD`, with none it is unfenced.
- `docs/leases.md:133-135`: says the token can be obtained by acquiring 'after expiry'; code also hands the live token to a same-label acquire (`src/session/lease.ts:185-189`).
- `docs/leases.md:81-97` / `src/core/lease-contract.ts:60-63` ('the record stays until the reap ends the session') vs `docs/leases.md:22` and `src/session/lease.ts:185-198` (a fenced lease is re-acquirable by anyone).
- `src/doctor/lease-check.ts:~66-72` fix text says '...mode 600 records' but only the directory mode is checked in `src/session/lease.ts`.
- `docs/leases.md:3-5` 'A driver that stops heartbeating while its runner stops answering is fenced' is accurate, but the intro reads as general wedge protection; a wedged driver with a healthy runner is never fenced (`lease-service.ts:334-336`).

**Receipts / lifecycle / events (FF-R)**

- AGENTS.md, `realm preflight` bullet: lists "a rotated session" as a verify refusal reason, and `src/cli/preflight.ts:1-25` says the receipt is the "credential a loop presents". Session id is a pure function of the workspace path (`src/session/paths.ts:99-105`), so a rotated session cannot happen for the same workspace. The "rotated" case is a mismatch against an injected reading only (`test/core/binding-receipt.test.ts:137`).
- AGENTS.md describes receipts as "self-verifying by its canonical content digest" and the credential "a loop presents at every phase seam". The code and its own comments (`src/core/binding-receipt.ts:12-14`) say the digest proves self-consistency only. The AGENTS wording reads as authenticity.
- `docs/integration/events.md:47` "Delivery is at-least-once" contradicts `events.md` "the event is lost, never queued" and `src/events/emitter.ts:70-96` (no retry).
- `src/events/envelope.ts` comment on `correlationId` "Joins the event to the audit line or log line of the same flight": bus lifecycle events get a fresh random id (`emitter.ts:117`, `draftFromBusEvent(event, newCorrelationId())`), so lifecycle events do not join any audit line (only reconcile and budget events carry the flight's id).
- `docs/integration/events.md:38`: `realm.reap.completed` is the startup reap only, not the E5 wedge reap. AGENTS wording "lifecycle events (up, bind, checkpoint, wedge, reap)" for E19 overstates; no checkpoint or wedge event exists.
- AGENTS.md `realm lease verify`: "verify checks a receipt offline: exit 0 only when accepted". A forged receipt is accepted unless `--audit-digest` is passed (`src/cli/lease.ts:108`).

**Confinement / egress / brokers (FF-C)**

- `AGENTS.md:42`: 'Realm 20, E10: the phase's egress contract becomes the effective egress rules' and `AGENTS.md:94` ('`decide` (`EGRESS_DENIED` outside the contract)') omit that the running sandbox's network policy is not changed (see FF-C-1). `src/runtime/egress-contract.ts:5-8` ('Nothing outside the contract is admitted') overstates for the same reason.
- `docs/policy-reference.md:689` says 'the previous phase's hosts are denied from then on'; the paragraph at `:694-698` says a running sandbox's policy is not rewritten. The two contradict each other for the sandbox network.
- `docs/policy-reference.md:590-612` (`confinement`) says the ceiling applies to `capabilityTokens` and `profileFor`, but never says it is inert when `capabilityTokens.mode` is `off`.
- `AGENTS.md:207` ('never written to disk') conflicts with the helper's own suggestion in `sandbox/git-credential-realm.cjs:141-142` to `npm config set ...:_authToken`, which writes `~/.npmrc` in the sandbox.

**Snapshots / lineage / reset (FF-S)**

- `docs/reset.md:13` "A sandbox created from any other image refuses the reset" is overstated: the check compares config to config (`src/cli/reset.ts:197-204`, `src/session/reset.ts:489`); `docs/reset.md:119` partly concedes it.
- `docs/reset.md:71` / `:3` ("rollback restored the session", "rollback to the state before the reset") and `AGENTS.md` E18 bullet ("rolled back to the pre-reset boundary snapshot"): the workspace is restored, but the sandbox is only a newly created one (`src/session/reset.ts:636-638`). In-sandbox state is not covered.
- `docs/reset.md:74` ("two runs cannot both advance") holds for journal writes only (FF-S-8).
- `docs/reset.md` verify list: "the lineage must verify" does not include the pinned lineage head, unlike the audit head (`src/session/reset.ts:546` vs `:560`).
- `docs/checkpoint.md:178` + `AGENTS.md` `realm checkpoint verify` bullet: `unavailable` (evicted) is reported as non-failure; there is no statement that this also hides deletion (FF-S-3, FF-S-5).
- `AGENTS.md` / `src/session/checkpoint-lineage.ts:6-8`: "a failed create leaves neither a node nor an orphan checkpoint" is lock-free best effort (FF-S-7).
- `docs/checkpoint.md` and the lineage docs describe the DAG as supporting branches and merges: `src/session/lineage.ts:56` allows 16 parents, but no code path produces a multi-parent node (`grep parents:` in src: only `[]` and `[target.id]`, `checkpoint-lineage.ts:143,152`).

**Warm pools / clean rooms / images (FF-K)**

- `docs/clean-room.md:25-26` ('no `egressAllow` rule, so the sandbox's network policy allows nothing') is false with a confinement overlay (FF-K-1). AGENTS.md:38 ('a policy narrowed to no egress, no gitCredentials and no host secrets') overstates the same way, and also for declared `brokers` (FF-K-2).
- AGENTS.md:38 ('tears the sandbox and the copy down on success, failure and timeout') is contradicted by `docs/clean-room.md:41-44` (daemon crash, stage-timeout leak) and `clean-room.ts:150-166`.
- `src/core/clean-room-receipt.ts:2-7,19-32` and `docs/clean-room.md:49-50` present `egress: denied` / `hostSecrets: none` as isolation facts of the run. They are constants not tied to the applied policy.
- AGENTS.md calls the warm pool 'the E7 warm sandbox pool'; `src/session/warm-pool.ts:4-13` and `docs/policy-reference.md:789-791` correctly state it pre-creates no container. A reader taking 'warm sandbox' at face value will expect faster `up`.

**Budgets / drift / health (FF-H)**

- AGENTS.md:39 says `realm drift` exit is 'Exit 0 clean, 1 drifted or no report that verifies (an environment never shown to match is not reported as matching)'; src/cli/drift.ts:93-99 returns exit 0 for a clean but STALE report (test/cli/drift.test.ts:99-105 pins it). docs/env-drift.md:39 'flagged stale' is accurate only as a stderr note.
- AGENTS.md:39 'sentinel writes it every five minutes for each active session': no run happens at session up or daemon start; first write is one interval later (src/health/monitor.ts:314-317), and reports are never deleted on teardown (monitor.ts:121-128 forget is memory-only).
- docs/policy-reference.md:577-581 ('A session can only tighten ... refused with BUDGET_EXCEEDED when the session's handle is built') describes a path with no production caller: sessionBudgets (src/realm/compose.ts:115,137) is passed only by tests (test/tools/budgets-dispatch.test.ts).
- docs/health-slos.md:59 ('a session in error with its binding kept is healed, which is the state the loop exists for') and AGENTS.md health/ bullet ('bounded self-healing') overstate: the dispatcher heal seam (src/realm/compose.ts:194-203) wires none of ensureDaemon/restartSession/attachWorkspace/reapStaleClaims (only src/cli/main.ts:733-745 does), so doctor/heal.ts:246-250 reports them unsupported on the monitor path.
- AGENTS.md E15 wording 'per-sandbox resource budgets at runtime ... disk' (budgets/ bullet): docs/policy-reference.md already states diskMb is checkpoint bytes only; AGENTS does not, and 'disk' reads as a sandbox quota.
- AGENTS.md health bullet 'never against an unbound session' is true (monitor.ts:195-201) but monitor 'audited attempts only' hides that the attempt spends cap even when heal does nothing (monitor.ts:157).


## 3. Accounting input for SPE-52109 (E1 to E20)

Verdict vocabulary: landed / partial / not-landed / in flight. Verdicts judge the code and tests on `main` against each Linear done-when; a live proof or a cross-repo consumer (Core, Substrate) that the repo cannot evidence is named as such and is never counted as met. Linear status is as read from the issues on 2026-12-19.

| E | Enhancement | Linear status | Verdict | What the code delivers vs the done-when (evidence) |
|---|---|---|---|---|
| E1 | Binding receipts as loop credentials | Done | **partial** | Issue-on-PASS, TTL, host/workspace/session/liveness refusals, `realm preflight` issue + `--verify` seam landed (PR #414): `src/core/binding-receipt.ts:371-407`, `src/cli/preflight.ts:317-386`, `test/core/binding-receipt.test.ts`, `test/cli/preflight.test.ts`. Delta: the credential is an unkeyed sha256 (`binding-receipt.ts:120-125`), not bound to a binding epoch or lease fence (FF-R-1/2), and no Realm component refuses a phase start without one (`verifyBindingReceipt` callers: `preflight.ts:350`, `reset.ts:569` only; FF-R-3). Live proof of expiry refusal is recorded in `.planning/phases/111-binding-receipts-preflight/111-SUMMARY.md` and cannot be re-evidenced from the repo. |
| E2 | Phase-boundary snapshots | Backlog | **partial** | `takeBoundarySnapshot` idempotent per (phase, label), receipt digest as provenance, daemon method + CLI (PR #417): `src/session/checkpoint-lineage.ts:187-266`, `src/daemon/boundary.ts`, `src/cli/checkpoint-lineage.ts`, `test/session/checkpoint-lineage.test.ts`. Delta: not taken automatically at transitions (CLI-invoked only), refused while the sandbox runs (`boundary.ts:47`), no restore-by-phase, entry snapshots can be quota-evicted silently (FF-S-2/3). The mid-loop rewind live proof is outside the repo. |
| E3 | FSM-declared sandbox lifecycle | Done | **landed** | Published contract, versioned snapshots, rejection event (PR #412): `src/core/lifecycle-contract.ts`, `src/core/state-machine.ts`, `test/core/lifecycle-contract.test.ts`. Gap only: programme states `bound`/`checkpointed` are declarative, not derivable (FF-R-10). |
| E4 | Graph-derived confinement | Backlog | **partial** | Graph/overlay parsers, `derive`, `compare`, intersect-only merge at load, `realm confinement derive`, doctor item (PR #425): `src/core/confinement-graph.ts`, `src/core/confinement-derive.ts`, `src/core/policy.ts:49-57`, `src/cli/confinement.ts`, `src/doctor/confinement-check.ts`. Delta against the hard limit: the diff is against the same policy, the env-parity inventory is 'not yet consumed' (`confinement-derive.ts:62-63`), no manual-policy retirement proof, only egress is per-phase (FF-C-5). |
| E5 | Fencing + single-driver leases | In Progress | **partial** | Persisted strictly increasing token, fence on tool frames, wedge detector, bounded reap through destroy, reap receipt in audit and status, CLI, doctor (PR #425): `src/session/lease.ts`, `src/daemon/lease-service.ts`, `src/core/lease-contract.ts`, `test/daemon/lease-daemon.test.ts:202-241`, `test/daemon/lease-service.test.ts:207-225` (stale write rejected hermetically). Delta: acquire over a fenced lease un-fences (FF-L-1), rollback fence unpresentable (FF-L-3), control methods unfenced (FF-L-4), no host acquires a lease (FF-L-5). Live wedge/reap proofs are not in the repo. |
| E6 | Pre-flight as a fabric service | Done | **partial** | Callable CLI service with machine-readable receipts and an issuance event (PR #414): `src/cli/preflight.ts`; reset consumes it (`src/session/reset.ts:567-578`). Delta: receipts forgeable, seam verdicts neither audited nor emitted (FF-R-1/4). 'Core and Substrate both consume receipts' is cross-repo; the Phase 111 summary itself disposes it as follow-on. |
| E7 | Warm sandbox pools | Backlog | **partial** | Cap-counted readiness-record pool inside the 10-cap, exactly-once claim, audited eviction, adopt on restart (PR #425): `src/session/warm-pool.ts`, `src/daemon/warm-pool-host.ts`, `src/daemon/admission.ts`. Delta: no container is pre-created (`warm-pool.ts:4-13`), a claim only skips one probe (`daemon.ts:617`), no fair queue (`admission.ts:59-65`), no cold-vs-warm timing (FF-K-5). |
| E8 | Checkpoint lineage graph | Backlog | **partial** | Hash-chained append-only DAG with ancestors, descendants, path and verify, `realm checkpoint lineage|verify` (PR #417): `src/session/lineage.ts`, `src/cli/checkpoint-lineage.ts`. Delta: no branch/merge-winner operation, no diff, no producer of multi-parent nodes (`checkpoint-lineage.ts:143,152`), no recorded retention rule beyond oldest-first quota eviction (FF-S-3, FF-S-14). The done-when is not met by code. |
| E9 | Brokered everything | Backlog | **partial** | One registry compile, broker core with guard and per-capability windows, admission/result audit pair, file-token source, git sources, relay, `realm broker list` (PR #418): `src/core/broker-registry.ts`, `src/daemon/broker-core.ts`, `src/daemon/file-token-source.ts`, `src/cli/broker.ts`. Delta: the credential is delivered to the sandbox process (`broker-core.ts:263-268`, `sandbox/git-credential-realm.cjs:129-151`), Linear/Notion/cloud CLIs are only generic bearer file-tokens, no raw-credential scan tooling (FF-C-7, FF-C-9). |
| E10 | Per-phase egress contracts | Backlog | **partial** | `PhaseEgressContracts`, ordered successor switching, audited begin/end pair, `EGRESS_DENIED` for broker requests, `egress-phase` method (PR #425): `src/runtime/egress-contract.ts`, `src/daemon/egress-phase.ts`. Delta: a switch is not applied to the running sandbox (`egress-contract.ts:16-19`), phase is memory-only and resets on daemon restart (FF-C-1/2). |
| E11 | Env-parity drift sentinel | Backlog (duplicate issue SPE-52110) | **partial** | Read-only four-dimension observer, persisted report, status/metrics/doctor/CLI, audit on transitions (PR #425): `src/health/drift.ts`, `src/health/drift-observer.ts`, `src/health/drift-store.ts`, `src/cli/drift.ts`, `src/doctor/drift-check.ts`. Delta: in-repo baseline (`docs/env-drift.md:8-9`), no reprovision proposal anywhere, pool slots not observed, stale clean report exits 0 (FF-H-8/10). |
| E12 | Sandbox health SLOs with self-healing | Backlog (duplicate issue SPE-52107) | **partial (heal half not-landed)** | Pure SLO evaluator, recorder, governor, monitor, burn verdict in status/metrics (PR #425): `src/health/slo.ts`, `src/health/sli-recorder.ts`, `src/health/heal-governor.ts`, `src/health/monitor.ts`. Delta: the monitor's heal seam wires no restart (`src/realm/compose.ts:194-203` vs `src/cli/main.ts:733-745`), no wedge/broker/start-latency SLIs, no repeat-failure escalation, heal 'receipt' is an audit pair (FF-H-5/11). |
| E13 | Multi-sandbox loop crews | Backlog (duplicate issue SPE-52108) | **in flight** | Not merged. A grep of `src/` and `docs/` for crew/handoff-between-sandbox code on `origin/main` finds none. |
| E14 | Clean-room verification sandboxes | Backlog | **partial** | Ephemeral room, bounded stage and extractor, cap-counted reserve, teardown-proof-or-no-receipt, audit pair, digest receipt, `realm verify-clean` (PR #425): `src/session/clean-room.ts`, `src/session/clean-room-stage.ts`, `src/session/tar-extract.ts`, `src/daemon/clean-room-host.ts`. Delta: no builder-vs-clean comparison or contaminated-fixture test (a grep for 'contaminat' finds nothing), room policy keeps `confinement` and `brokers` (`clean-room-host.ts:28-39`; FF-K-1/2/4). |
| E15 | Per-sandbox resource budgets | Backlog | **partial** | `budgets` policy key, cpu/memory/pids as container limits, exec wall clock, write-rate, audit + `realm.budget.breach` event, `BUDGET_EXCEEDED` (PR #419): `src/core/budgets.ts`, `src/budgets/gate.ts`, `src/runtime/budget-resources.ts`. Delta: `diskMb` is the checkpoint directory only (`src/realm/compose.ts:169-183`), checked only in `checkpoint_create` (`dispatch.ts:614`), observed only on status polls, no forecast (FF-H-1/2/3/4). |
| E16 | Confinement proof on demand | Backlog | **in flight** | Not merged; no code on `origin/main`. |
| E17 | Deterministic sandbox images | Backlog | **partial** | Pinned inputs, hermetic input audit, canonical manifest, normalisation flags, two-build comparator (PR #416): `scripts/image/determinism-manifest.mjs`, `scripts/image/verify-determinism.mjs`, `sandbox/expected-digests.json`, `docs/integration/toolchains.md:53-106`. Delta: reproducibility is audited, not measured ('Not proven' at `toolchains.md:71,105`), `corepack-package:pnpm` accepted unpinned, no re-pull verification beyond the registry pin (FF-K-10). |
| E18 | Great-Reset automation | Backlog | **partial** | Journaled single-session reset, digest-bound `--confirm`, preservation inventory, rollback, reset receipt, lineage node (PR #425): `src/session/reset.ts`, `src/session/reset-journal.ts`, `src/session/reset-inventory.ts`, `src/core/reset-contract.ts`, `src/cli/reset.ts`; hermetic fake driver only (`docs/reset.md:114-118`). Delta: rollback can wedge in `rollback-failed` (FF-S-1), pinned-image check compares config to config (`src/cli/reset.ts:195-204`), no in-sandbox state in the inventory, no effect mutex (FF-S-8/9). The live non-critical-sandbox run is not evidenced. |
| E19 | Realm events into the fabric | Backlog | **partial** | Versioned redacted envelope, spool with per-session seq, `realm events tail`, six event names (PR #419): `src/events/envelope.ts`, `src/events/spool.ts`, `src/events/emitter.ts`, `docs/integration/events.md`. Delta: no checkpoint, wedge, lease, reset, clean-room or drift events; local spool only (`events.md` states no Substrate connection); delivery is at-most-once while the doc says at-least-once; seq state fails new sessions at 4096 (FF-R-6/7/8). |
| E20 | Time-boxed break-glass | Backlog | **in flight** | Not merged; no code on `origin/main`. |

Totals: 1 landed (E3), 16 partial (E1, E2, E4, E5, E6, E7, E8, E9, E10, E11, E12, E14, E15, E17, E18, E19), 3 in flight (E13, E16, E20), 0 not-landed. E12's heal half is effectively not-landed (a heal on the monitor path cannot restart anything).

Accounting hygiene for the Linear side (read from the issues, not the repo):
- Linear still shows E2, E4, E7, E8, E9, E10, E11, E12, E14, E15, E17, E18 and E19 as Backlog although code for each is on `main` (PRs #416 to #419 and #425). E5 is In Progress. Status should move to reflect 'code landed, done-when not met', not Done.
- E1, E3 and E6 are Done: E3 matches the code; E1 and E6 are Done on the Realm-side deliverable, with the Core/Substrate consumption of E6 explicitly deferred in `.planning/phases/111-binding-receipts-preflight/111-SUMMARY.md` ('Owed / boundaries').
- Duplicate issues exist for three enhancements: E11 (SPE-51406 and SPE-52110), E12 (SPE-51408 and SPE-52107) and E13 (SPE-51410 and SPE-52108); the E-numbered issues above were read by title and description only.
- The commit message of #425 and the `.planning` records stop at Phase 111: `.planning/ROADMAP.md` and `.planning/STATE.md` carry no Phase 112 to 115 write-back, so the accounting evidence for E4, E5, E7, E10, E11, E12, E14 and E18 is code and `docs/`, not planning records.

## 4. Verification statement and what could not be verified

Verified by the lead by reading the cited lines (not delegated): the Section 1 citations (every `path:line` listed under a feature, checked against the tree) and these headline fix-forward findings: FF-R-1 and FF-R-2 (`src/core/binding-receipt.ts:118-127`, `verifyBindingReceipt` callers by grep, `src/session/paths.ts:99-105`), FF-L-1 (`src/session/lease.ts:180-198`, `src/core/lease-contract.ts:105-107`), FF-L-3 (`src/daemon/daemon.ts:399-402`), FF-L-4 (the `leases.guard` call sites in `daemon.ts`), FF-C-1 (`src/runtime/egress-contract.ts:12-22`), FF-K-1 (`clean-room-host.ts:24-42`, `session-execution.ts:262-272`, `seams.ts:400-407`, `daemon.ts:228-234`), FF-S-1 (`src/session/reset.ts:500-512,616-640`), FF-S-3 (`src/session/checkpoint.ts:245-258`, `src/quotas/quotas.ts:28`), FF-S-2 (`src/daemon/boundary.ts:44-50`), FF-H-1 and FF-H-5 (`src/realm/compose.ts:166-205`, `src/cli/main.ts:733`, `src/doctor/heal.ts:118-124`), FF-R-6 (`src/events/spool.ts:29-31,212-217`). The remaining findings are reviewer-verified from code and tests with `path:line` evidence and were not each independently re-read.

Not verified or not verifiable from the repo:
- Every live proof named in the done-whens (expired-receipt refusal, wedge/reap, warm-start timing, clean-room contamination catch, reset on a live sandbox, Substrate ledger visibility, Core/Substrate receipt consumption): the repo holds hermetic tests only.
- Whether Node can expose `SO_PEERCRED` for F17 (no use was found; Node has no documented API for it - not confirmed).
- The container uid-mapping consequences in FF-K-7 and FF-C-9 are marked `[INFERENCE]` by the reviewers.
- No test, build, gate or live run was executed by anyone for this document (read-only brief).
- Grok Bot's own code is not in the repo, so Bot-class reasoning for it is by the Muse seams and the generic host-writer model.
- Two scouting subagents reported their Realm `read`/`exec` tools were refused with `REALM_SANDBOX_OFF` during harvesting and worked through `grep` line extraction; their line numbers were spot-verified by the lead (Section 1 citations) but the harvest lists themselves are not claimed exhaustive.
