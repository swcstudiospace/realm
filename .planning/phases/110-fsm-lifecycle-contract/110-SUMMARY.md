# Phase 110 — FSM lifecycle contract (Realm 20, E3) (summary)

**Status:** Complete. Merged to main as PR #412 (squash ae2a0f4d, 2026-12-18) at Muse Code Review 5/5 on the final head d683fb7d with all CI green and no exception; the review loop addressed its own findings in-line (bot fix commits) and the run completed the change where the gate showed it incomplete (tree-wide snapshot stamps, the OMPR-05 closure re-pin, the gate allowlists, the scripted-reply stamps). Deploy note: the resident daemon serves this change only after the next attributable daemon restart on a checkout that contains it; that deploy is not part of this unit.
**Tracking:** Realm 20 Enhancements (P-SPE-26 milestone "Realm 20 Enhancements"); E3 = Linear SPE-51388, under Wave 2 phase SPE-51383. Unit C Unit 1 of the Realm 20 plan.

## Why

The Realm 20 plan names five programme-plane lifecycle states (provisioning, bound, active, checkpointed, sealed), but the daemon plane runs the frozen five-state table in `src/core/states.ts` (D-11, D-25) with no published, citable contract form: a consumer could not name the contract a verdict came from, a rejected transition left no trace in the event stream (only the thrown error), and state snapshots carried no contract version. Unit 1 publishes the contract and makes refusals auditable against it.

## What landed

- `src/core/lifecycle-contract.ts` (new): the published contract document. It imports `STATES` and `ALLOWED_TRANSITIONS` from `states.ts` and never copies their literals, so the frozen table stays the single source of truth. It adds the programme-plane mapping with the honest daemon-plane readings (checkpointed is an orthogonal marker on active, not a state; sealed is the passage stopping -> unbound with records retained), and `transitionVerdict`, built on `isTransitionAllowed` so it cannot disagree with the state machine.
- `src/core/state-machine.ts`: a disallowed transition now publishes exactly one `state.transition.rejected` event citing the lifecycle contract version, then throws as before; state, reason, and last-transition time are unchanged by a rejection. `StateSnapshot` gains `contractVersion`.
- `src/core/events.ts`: the `RealmEvent` union gains `StateTransitionRejectedEvent`.
- Consumers narrowed on the union: the startup reconciler (`src/daemon/reconcile.ts`), `SessionHealth` (`src/daemon/sessions.ts`, which also stamps the contract version on the unbound snapshot), the git-broker relay hook (`src/realm/compose.ts`), and `waitLeavingConnecting` (`src/tools/state-wait.ts`) now act only on `state.transition` events.
- Tests: new `test/core/lifecycle-contract.test.ts`; `events`, `state-machine`, and lifecycle `controller` tests updated for the rejection event and the snapshot field; the fake host daemon stamps the contract version.

## Verification (receipts)

- Protection/restore integrity: the work was protected uncommitted (stash-create `2bd76ef3`, backup diff + files) when the seam went down, and restored byte-identical on resume — `git diff` sha256 `2cecf400ff5e9b1346527e4b53039847494fe1127df8fa52b3fd6eb28ed35213` equals the backup diff; both new files sha256-match their backups. The branch was fast-forwarded to current main (`483ae671`, v0.18.26) before restore verification; the only intervening main change was the release commit, which touches no Unit 1 file.
- Gate Zero for this resume: binding pre-flight PASS 7/7 for the bound agent-realm workspace (receipt in the programme evidence dir: agent-realm-binding-receipt-2026-12-18-realm20-unit1-resume.json; labelled probe done/active, tool calls 862 -> 866, muse-ssh attached).
- Typecheck: the Unit 1 slice (the twelve changed src/test files and their import closure) typechecks clean, exit 0. Full-project `tsc` is OOM-killed inside the sandbox memory limit (exit 137), as at protection time; the full typecheck is read from CI on the PR.
- Tests (slice build, node --test): core files 22/22 pass (lifecycle-contract, events, state-machine — matching the protection-time record), lifecycle controller 41/41 pass; 63/63 total, exit 0.

## Owed

1. Gate outcome + merge receipts for this phase (post-merge write-back PR: this summary finalised, STATE.md / ROADMAP.md updated).
2. Deploy: the merged change reaches the serving daemon only on the next attributable daemon restart (estate pattern; this phase codes against main).
3. Realm 20 Wave 2 continues with Unit 2 (E5, SPE-51389) and Unit 3 (E1 + E6, SPE-51387 / SPE-51390) per the plan.
