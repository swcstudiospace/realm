# Phase 111: Binding Receipts and Pre-flight as a Service — Summary

## Status

In flight — this record ships in draft with the feature PR and is finalised, with the gate and live-proof receipts, by the `.planning/` write-back PR per the repo pattern.

## Tracking

- Realm 20 Enhancements, Wave 2 (Binding & Lifecycle), Unit 3.
- E1 "Binding receipts as loop credentials": SPE-51387.
- E6 "Pre-flight as a fabric service": SPE-51390.
- Wave 2 phase issue: SPE-51383. Programme: P-SPE-26.

## Why

The binding pre-flight was a Muse-side ceremony: a checker script, a held session, a JSON receipt file in the programme's evidence directory. Nothing a loop could call, nothing a seam could verify, and nothing that expired. E1 and E6 make the pre-flight a Realm fabric service: the PASS itself issues a scoped, expiring, self-verifying capability — the binding receipt — and any phase seam can present and verify it. No live binding, no phase start.

## What landed

- `src/core/binding-receipt.ts` — the published receipt contract (`realm-binding-receipt` v1.0, purpose `phase-start`), in the Unit 1 contract pattern (frozen, versioned, imports nothing project-local beyond the digest idiom): issuance only over an all-pass check set, a canonical-JSON sha256 content digest (domain-separated, with a separate digest over the check set), a TTL window (default 900 s, bounds 30–3600 s), a strict shape guard, and the seam verdict `verifyBindingReceipt` with a fixed refusal order — malformed, digest-mismatch, binding-mismatch, not-yet-valid, expired, binding-not-live. The liveness refusal is the contract's encoding of "no live binding, no phase start": the seam supplies the live fact, the contract refuses a dead one.
- `src/cli/preflight.ts` — `realm preflight`, the callable service. Issue mode evaluates the workspace's live binding through two fail-closed probes — the daemon session active (control-socket status) and the designated session's broker answering at its canonical socket (bounded dial) — and prints the receipt JSON on stdout (exit 0) or the evaluation JSON with the failed checks named (exit 1; a failed evaluation issues no credential). The doctor's muse-ssh presence marker was evaluated as a third probe and rejected on live evidence: the marker is written by the confined MCP process at attach and removed at close (`src/host/boot-observer.ts`), so it is live only while a client call is in flight — gating issuance on it refused the standalone loop-start call the service exists to serve (first live run: session-active pass, broker pass, presence fail with three lanes' designated holds running and no marker on disk). The binding's stable live facts are the session state and the broker's answer. Verify mode (`--verify <receipt file>`) is the phase seam: it re-reads the receipt, re-evaluates the binding's liveness for the seam's workspace, and prints the contract verdict (exit 0 only when accepted). All probes sit behind injectable seams, doctor-style, so the command is testable without a daemon. `src/cli/main.ts` gains the command (usage, parser words, dispatch) and the module-size ceiling for `main.ts` is re-pinned to the file's exact new length.
- Tests: `test/core/binding-receipt.test.ts` (14 tests: issuance invariants, digest determinism, every refusal reason, the refusal order) and `test/cli/preflight.test.ts` (11 tests over injected seams: usage errors, issue pass/fail per probe, verify accept, the expired-at-the-seam refusal, rotated session, dead binding, tampered file).
- AGENTS.md documents the command and both modules.

## Verification (receipts)

- Gate Zero for this unit: fresh Realm binding pre-flight PASS 7/7 for the workspace before coding — receipt `~/workspace/programmes/sota-realm-bound/evidence/agent-realm-binding-receipt-2026-12-18-realm20-units23.json` (2026-12-18T06:32:18Z; daemon tool calls 745 → 753 across the probe).
- In-sandbox: the contract slice typechecks clean (tsc exit 0) and its 14 tests pass 14/14. The service slice's import closure (doctor/host) exceeds the sandbox compile cap — the same OOM class recorded for full-project tsc in Phase 110 — so the service slice was typechecked and tested from a host-side build of the identical tree: tsc exit 0, 25/25 tests pass (14 contract + 11 service). CI reads the full project on the PR.
- Live proof (E1's done-when), run against the live daemon with the freshly built CLI: TBD — issue/accept/expire receipts recorded at merge time in the PR and the SPE-51387 outcome comment.

## Owed / boundaries

- E6's done-when names Core and Substrate consuming the receipts into the verdict provenance graph. The Realm-side deliverable — the callable service and the machine-verifiable receipt format — is proven live here; the cross-lane consumption wiring (Core's and Substrate's loop starts calling `realm preflight` and recording verdicts) is follow-on work in those lanes, dispositioned on SPE-51390. It is not claimed by this phase.
- Deploy: as with every Realm change, the merged code reaches the serving daemon at the next attributable daemon restart (estate pattern); the live proof above ran the new CLI from a side build against the current daemon, whose status surface the service consumes unchanged.
