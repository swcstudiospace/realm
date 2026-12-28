# Phase 116: Realm 20 Review and Fix-forward — Summary

## Status

Deliverable B delivered as `116-DELIVERABLE-B.md` in this folder (read-only review; no code, tests, builds, gates or git state were changed by it). It reviewed `origin/main` at `86d17b6b` (which includes PRs #412 to #419 and #425). E13, E16 and E20 were in flight at that tree and are not reviewed: E16 and E20 merged afterwards in #427, E13 merged afterwards in #428 (squash `b12b7bb8`). The review made no change to Realm; the fix-forward work it filed has since landed (see Fix-forward status).

## Tracking

- Realm 20 Enhancements, Deliverable B: SPE-51418. Phase 5 parent: SPE-51386. Accounting consumer: SPE-52109.
- Fix-forward findings: 66, reported filed as Linear issues SPE-52462 to SPE-52527 under SPE-51386 (tracker state not verifiable from this repository). Severity per the Deliverable B index, a split rating counted at its higher band: 15 High, 35 Medium, 16 Low.

## Why

Phases 110 to 115 landed twenty enhancements in a few days, most without a Muse Code Review 5/5 (the merging sessions reported an owner waiver that is not recorded in this repository). A whole-Realm review was needed to judge what each enhancement delivers against its Linear done-when, to find defects in the new mechanisms, and to propose what Bots (Muse, Grok Bot) and Agents (Omp, Hermes Agent) working in one project directory still lack.

## What landed

- **20 additional features** (section 1 of Deliverable B), each argued per class with a cited limitation and a stated reason it is not a duplicate of E1 to E20: F01 cross-actor path claims; F02 actor identity tree; F03 workspace change feed; F04 serialized git lane; F05 `git integrate`; F06 host-executable-surface tripwire; F07 kernel-attributed writers; F08 actor lanes; F09 path-scoped capability tokens; F10 detached job service; F11 machine lending; F12 binary and large-file lane; F13 selective restore; F14 edit rebase and conflict diagnosis; F15 bypass ledger; F16 hot daemon handover; F17 peer-authenticated control channel; F18 sandbox flight recorder; F19 shared dependency cache; F20 project blackboard. Building any of them is out of scope.
- **66 fix-forward findings** (section 2): 15 High, 35 Medium, 16 Low (a split rating counted at its higher band), each with `path:line` evidence and a proposed Linear title; reported filed as SPE-52462 to SPE-52527 (not verifiable from this repository). Cross-cutting themes: enforcement at decision or create time rather than on the running sandbox; "self-verifying" unkeyed sha256 digests are not authentication; wall-clock where a monotonic clock is needed; the fence and capability gate not applied uniformly; crash windows without a lock; mechanisms specified but not wired to a caller; documentation overstating.
- **Accounting input** (section 3) for SPE-52109, verdict per enhancement judged on code and tests on `main` against each Linear done-when. As written: **1 landed (E3), 16 partial (E1, E2, E4, E5, E6, E7, E8, E9, E10, E11, E12, E14, E15, E17, E18, E19), 3 in flight (E13, E16, E20), 0 not-landed**; E12's heal half is effectively not-landed. Since then E16 and E20 merged in #427 (code on main, not reviewed, live proof owed) and E13 merged in #428 (squash `b12b7bb8`; code on main, not reviewed, live proof owed).
- Linear hygiene recorded by the review (its read of the issues on 2026-12-19, not verifiable from this repository): E2, E4, E7, E8, E9, E10, E11, E12, E14, E15, E17, E18, E19 were still Backlog and E5 In Progress although code for each is on `main`; duplicate issues exist for E11 (SPE-51406/SPE-52110), E12 (SPE-51408/SPE-52107) and E13 (SPE-51410/SPE-52108).

## Fix-forward status

All 66 Deliverable B findings are addressed on `main` by fix-forward pull requests. Each was merged on green CI; the Muse Code Review was waived by the owner (the waiver is not recorded in this repository). Deploy of the resident daemon and live proof are still owed (an owner operation).

| PR | Findings |
| --- | --- |
| #430 | FF-L-1, FF-L-3, FF-L-6 |
| #431 | FF-S-1, FF-S-3 |
| #432 | FF-K-1, FF-K-6 |
| #433 | FF-S-2, FF-S-4, FF-S-5, FF-S-6, FF-S-7, FF-S-12, FF-S-13, FF-S-14 |
| #434 | FF-H-5, FF-H-6, FF-H-7, FF-H-11 |
| #435 | FF-R-1, FF-R-2, FF-R-3, FF-R-4, FF-R-9, FF-R-10, FF-R-11 |
| #436 | FF-C-1, FF-C-2, FF-C-4, FF-C-6 |
| #437 | FF-H-1, FF-H-2, FF-H-3, FF-H-4 |
| #438 | FF-K-5, FF-K-8, FF-K-9 |
| #439 | FF-L-2, FF-L-4, FF-L-5, FF-L-7, FF-L-8, FF-L-9, FF-L-10, FF-R-5, FF-C-3 |
| #440 | FF-C-7, FF-C-8, FF-C-9, FF-C-10 |
| #441 | FF-K-2, FF-K-3, FF-K-4, FF-K-7, FF-K-10 |
| #442 | FF-R-6, FF-R-7, FF-R-8 |
| #443 | FF-H-8, FF-H-9, FF-H-10, FF-C-5 |
| #444 | FF-S-8, FF-S-9, FF-S-10, FF-S-11 |
| #445 | completions of FF-C-2, FF-R-5, FF-C-3, FF-H-10 |

Still partial (each remains In Progress in Linear):

- FF-C-1: the pinned OpenShell has no verb to change a running sandbox's policy, so a phase switch reports applied or unapplied rather than enforcing on the running sandbox.
- FF-C-5: per-phase scoping of paths, tools and brokers and the retirement-proof receipt are not done.
- FF-C-7: the broker still hands the sandbox the host token; fixing it needs a host-side proxy or per-request signing.
- FF-K-5: real warm spares need a driver rebind verb that does not exist; the docs were reduced to what is real.
- FF-K-10: the two-build determinism comparison needs Podman builds and was not run.
- FF-L-4: up, down, crew and break-glass are unfenced by design.
- FF-L-5: a lease is bounded by `leases.maxLifeMs`; no host boot driver acquires a lease.
- FF-L-10: there is no MAC against a same-user edit of the lease record.
- FF-R-11: the clock-skew leeway is bounded, but there is no monotonic issuance register.

The v18.0 milestone audit (`.planning/v18.0-MILESTONE-AUDIT-DRAFT.md`) stays a DRAFT awaiting owner approval; the milestone is not completed or archived.

## Verification (receipts)

- Evidence discipline (Deliverable B section 4): six parallel adversarial code reads plus two limitation harvests; the lead re-read every Section 1 citation and the headline findings (FF-R-1/2, FF-L-1/3/4, FF-C-1, FF-K-1, FF-S-1/3, among others). No test, build, gate or live check was run by anyone for the document.
- Not verified, per section 4: every live proof named in a done-when; Core/Substrate receipt consumption; whether Node exposes `SO_PEERCRED` (for F17); the container uid-mapping consequences in FF-K-7 and FF-C-9 (`[INFERENCE]`); Grok Bot's own code is not in this repo.
- This write-back (planning records only) ran no code, tests or builds.

## Owed / boundaries

- The 66 fix-forward issues are addressed on `main` (see Fix-forward status); nine are partial with their reasons stated there. This planning write-back ran no code, tests or builds, so no fix is verified here.
- Accounting in Linear (SPE-52109) is for the owner to apply; the status corrections above have not been made by this phase.
- Deploy of the resident daemon and every live proof remain owner operations.

## W4 write-back (SI Waves, 2026-12-28) — nine findings dispositioned against current code

Owner ruling recorded 2026-12-27 16:31 AEDT and reaffirmed for this programme: Realm is OFF; this work is findings only — NO deploy, NO live proof, and v18.0 completion stays owner-held (the audit remains a DRAFT; the milestone is not completed or archived by this write-back).

Each of the nine partial findings was re-read in 116-DELIVERABLE-B.md and checked against current main code by the SI Waves W4 seat (full audit in the programme record, W4-RECORD.md section 2):

- FF-C-1: reporting implemented — the egress-phase reply carries appliedToSandbox + sandboxPhase (src/daemon/egress-phase.ts). A live policy set is impossible (no OpenShell verb). REMAINDER (named, owner-held): recreate-at-seam is a destructive-seam product decision.
- FF-C-5: implemented — the loader verifies the graph digest at load (src/core/policy.ts); per-phase paths/tools/brokers scoping exists (confinement-graph.ts); compare() consumes an environment-parity inventory when one is provided and says so when it is not (confinement-derive.ts); the confinement-proof control path exists for the retirement receipt.
- FF-C-7: implemented to the extent in-repo mechanisms allow — single-use ticket layer (src/daemon/broker-tickets.ts): a credential is never delivered by the asking request; tickets are seconds-lived, bound to capability/host/exact path, consumed on first presentation; the sandbox helper never persists. REMAINDER (named): it is not a host-side proxy; a full proxy is a product build, documented in docs/policy-reference.md.
- FF-K-5: CLOSED by PR #490 (merged 2026-12-28, merge commit a593606b, at genuine Muse Code Review 5/5 — reviewer 5/5, driver 5/5, 0 findings outstanding; CI and Bazel green on the merged head): a warm claim no longer replaces the platform probe. No wait queue and no cold-vs-warm timing exist, as documented.
- FF-K-10: code side implemented and verified — per-RUN apt snapshot check and corepack +sha512 hash check (scripts/image/determinism-manifest.mjs); the manifest check returns ok. REMAINDER (named): the two-build comparison was NOT run — podman storage sits on the root filesystem and the owner standing rule forbids new root writes; the comparison runs after podman storage lands on /data.
- FF-L-4: implemented by PR #439 for the methods its closure named; PR #489 (merged 2026-12-27, merge commit 8370839e, at genuine 5/5) documents the remaining fence boundary for up, down and crew. An up-fence was implemented, tested and REVERTED on evidence: held/fenced sessions must still start for inspection, recovery and handoff (5 e2e failures when fenced, 0 on main).
- FF-L-5: implemented — hosts acquire via src/host/host-lease.ts wired through attach/boot-driver/stdio-host/Omp (opt-in by policy leases.hostAcquire, documented in docs/leases.md); leases.maxLifeMs bounds renewal lifetime.
- FF-L-10: implemented — lease records are sealed with the daemon key (state-seal.ts); unreadable records fail closed and are recovered by realm lease recover; modes 0700/0600 enforced; doctor and CLI wired. Residual is inherent and documented: the seal is tamper evidence, not a boundary against the daemon own user.
- FF-R-11: implemented — binding receipts are Ed25519-signed and issuance is recorded in a monotonic issuance register (src/session/receipt-register.ts) which verify consults to bound the window (src/cli/preflight.ts).

This write-back ran no code, tests or builds; the dispositions above rest on the W4 seat code audit and the two PR merges cited. Deploy and every live proof remain owner operations, and Realm stays OFF.
