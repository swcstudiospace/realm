# Phase 107 — Daemon-side git tool (summary)

**Status:** Code complete and merged; deploy (daemon restart) is the open HITL step.
**Tracking:** Linear SPE-51174 under SPE-48101 (P-SPE-26); PR #398; merge eb15e499 (2026-12-16T22:35Z, by the Muse Code Review gate at incumbent 5/5, all CI green).

## Why

Production Realm runs rootful podman without the designed keep-id userns, so the sandbox uid writes nothing in root-owned checkouts, and Realm had no git-operations surface: broker-written code could not be branched, committed or pushed from inside the bound surface. Ove ruled B (2026-12-17, Substrate chat): build the capability daemon-side, over a rootless migration (A) and a host-side waiver (C).

## What landed

- One tool, `git`, in the frozen contract (nineteen tools), dispatched by the D-89 stage machine and served over MCP and ACP: status, diff, log, branch_list (read class); branch_create, checkout, add, commit (write class); fetch, pull --ff-only, push (network class).
- cwd is the session's pinned bound root; argv is constructed daemon-side from structured params; no shell and no flag passthrough, so force-push and friends are unrepresentable. Ref names pass a strict check-ref-format subset; paths are workspace-relative and schema-validated.
- Capability mapping (rcap2): reads fs.read, branch_list fs.list, writes fs.write, network fs.destructive; unknown ops classify as network (fail-closed). Audit: the standard admission+result pair; the path field carries a credential-free summary (op, branch, host/repo for network ops).
- Network ops require the Phase 106 `gitCredentials` policy enabled with the checkout's origin host+repo allowlisted; git runs host-side under the broker's stripped child environment, so credentials resolve through the host's own helper chain/SSH keys and never enter the sandbox, argv, audit or logs.
- Review-driven hardening (PR #398 rounds): a pre-op scan of the local + worktree git config refuses workspace-planted host-exec/redirection keys (credential helpers, filter/diff drivers, gpg programs, askpass, url rewrites, submodule family, includes, protocol policy, value-aware core.bare/core.worktree); the host runner adds -c overrides for the single-valued keys, pins GIT_WORK_TREE and GIT_CEILING_DIRECTORIES to the bound root, disables submodule recursion and the ext transport, and bounds every run at 120 s.

## Non-goals (v1)

merge, rebase, reset, stash, tag, branch delete, remote management, arbitrary plumbing, per-call author identity, force-push in any form.

## Verification (receipts)

- Host gates on the branch: build, tsc, lint, check:gates, check:docs, check:mcp all exit 0; script tests exit 0; src/tools coverage above floors (lines 96.78/96, branches 94.49/93).
- Full host suite: 7,083 passing; failures only the environment set that fails identically on pristine origin/main here (escape/d-spike, escape/matrix, quotas live) plus load-timeout flakes that pass standalone.
- CI on the merged head: Verify (Node 22.x) and Verify (Node 24.x) SUCCESS; review check SUCCESS at incumbent 5/5. Shadow ai-security findings F-1..F-5 (1 major, 4 minor) are advisory; F-1/F-3/F-4 were fixed at root in the PR, F-2 (config-scan TOCTOU window) is mitigated by the -c overrides and env pins and remains the recorded residual.
- Merged main (eb15e499) builds clean in a scratch worktree: npm ci exit 0, npm run build exit 0, dist/src/tools/git.js present.

## Owed

1. Deploy: ff the live checkout (currently on the merged ci/muse-review-gate-sandbox-smoke branch) to main, npm ci + build, restart the resident daemon. The restart is HITL by the commission's terms.
2. Proof after deploy: git status + a scratch-branch commit through the new daemon surface inside a bound sandbox, audit lines cited, recorded here and on SPE-51174.

## Addendum — gate defect, fix, deploy and proof state (2026-12-17, PR #400 run)

The deploy of this phase (live checkout ff to eb15e499, daemon restarted 2026-12-16T23:19Z) found every git call refused POLICY_DENIED with tool: null. Root cause: PR #398 added git to the frozen schema and the dispatcher but two hand-mirrored catalogue lists were missed — src/capability/gate.ts TOOL_NAMES (18 names) and, found by the parity audit in the fix run, src/host/boot-driver.ts STDIO_TOOLS (18 names; the fail-closed boot guard would have refused git on the stdio MCP/ACP path even with the gate fixed). PR #400 (merged 2026-12-17T01:31:58Z, Muse Code Review 5/5 round 1, 0 findings, all CI green; merge 57e10667) adds "git" to both lists and adds test/capability/catalogue-parity.test.ts pinning both lists to the frozen schema tool set (negative control verified). Implementer's recorded call: add the names + parity test rather than deriving the lists from the contract — the repo pattern is hand-mirrored lists pinned by tests; the missing pin was the failure. Deployed the same day: checkout ff-only to 57e10667, npm run build exit 0, live dist verified carrying "git" in both files.

Proof state: the in-sandbox proof owed by this phase (git status + scratch-branch commit through the daemon surface, audit lines cited) is still outstanding — not for any git-surface reason: the whole sandbox estate is in OPENSHELL_START_FAILED error state (container create/start succeed via libpod; the in-container OpenShell agent does not reach readiness and the container is torn down ~12s after start). The failure pre-dates the PR #400 deploy restart and survived a clean attributable daemon restart plus a compute-driver service restart on 2026-12-17 (see the run report ~/workspace/programmes/realm-git-gate-fix.md, held Muse-side). The proof completes when a bound sandbox next reaches active.
