# Phase 113: Confinement, Credentials and Break-glass — Summary

## Status

Code merged to main in three PRs: #418 (E9, squash `edbe567f`), #425 (E4 + E10, squash `86d17b6b`) and #427 (E16 + E20, squash `971af31b`). All CI checks on each PR were reported green by the merging session (unverified from this repository: no check-run link is cited; see each PR on GitHub) (Verify Node 22.x and 24.x, build-smoke where triggered, Build docs site, Dependency audit, Breaking change marker). No Muse Code Review 5/5 was reached and none is claimed. The merging session reported an owner waiver of the review for the Realm 20 programme; no record of that waiver is in this repository, so the merge basis is unverified here and this summary does not rely on it. Not deployed and not live-proven. The Phase 116 review judged E4, E9 and E10 **partial**; E16 and E20 were in flight when it was written and merged in #427 afterwards, so they are unreviewed.

## Tracking

- Realm 20 Enhancements: E4 "Graph-derived confinement" SPE-51391; E9 "Brokered everything" SPE-52106; E10 "Per-phase egress contracts" SPE-51394; E16 "Confinement proof on demand" SPE-51395; E20 "Time-boxed break-glass" SPE-51397.
- Programme: P-SPE-26. Phase 5 review parent: SPE-51386.

## Why

Confinement was a hand-written policy, credentials reached the sandbox through one special-purpose git broker, and nothing could show what a sandbox could touch or allow a bounded, audited exception. This phase derives a narrower policy from a phase graph, generalises host-side credentials into one brokered registry, scopes egress per phase, proves confinement on demand and adds a time-boxed break-glass.

## What landed

- **E4** (#425): `src/core/confinement-graph.ts` (strict closed parsers for the graph and overlay documents) and `src/core/confinement-derive.ts` (`inventoryOf`, `derive`, `compare`, `applyConfinementOverlay`: the overlay can only narrow, and a `WIDENED` grant fails closed). `src/core/policy.ts` merges the overlay at load, intersect-only; policy key `confinement.overlayPath`; `realm confinement derive --graph <file>` (`src/cli/confinement.ts`); doctor item `confinement` (`src/doctor/confinement-check.ts`).
- **E10** (#425): `src/runtime/egress-contract.ts` (`PhaseEgressContracts`: the effective egress rules per phase, `decide` refusing `EGRESS_DENIED` outside the contract, `switchTo` to a successor phase only with an audit pair before the atomic swap); `src/daemon/egress-phase.ts` (the `egress-phase` control method); `realm confinement phase [--to <phase>]`. Without an overlay no instance exists and egress is unchanged.
- **E9** (#418): `src/core/broker-registry.ts` (one compile of `gitCredentials` and the new `brokers` key into a capability registry), `src/daemon/broker-core.ts` (decides each request against the registry from the session guard window and the capability's own rate window, an admission and a result audit line per request), `src/daemon/file-token-source.ts` (a 0600/0400 host token file read through a pinned no-follow open, size-capped, never cached), the git source and relay split, and `realm broker list --workspace` (`src/cli/broker.ts`: declared capabilities with granted/refused counts; no credential or token path is printed).
- **E16** (#427): `src/core/confinement-proof.ts` (the self-verifying proof contract: five checks — comparison, egress, sandbox, image, break-glass — a `PASS`/`FAIL`/`UNPROVEN` verdict where an unverifiable item is `unproven`, never a silent pass, and a canonical content digest), `src/daemon/confinement-proof.ts` (the `confinement-proof` control method over the live hardening verdict), `realm confinement prove [--verify <file>]`.
- **E20** (#427): `src/core/break-glass.ts` (pure rules: grant parsing, ceiling, lifetime cap, `statusAt`, `widenPolicy`), `src/session/break-glass-store.ts` (grants under `<state dir>/break-glass/`, 0700/0600), `src/daemon/break-glass.ts` and `break-glass-control.ts` (the service, expiry timers, audit pairs, and the `break-glass` and `break-glass-approve` control methods; approve has no capability mapping and refuses a frame carrying a `token`), `realm break-glass request|approve|list|status|revoke` (`src/cli/break-glass.ts`; approve needs an interactive terminal). Policy key `breakGlass`, off by default; the policy file is never edited. `docs/policy-reference.md` records the residual limit that a same-user process that can open the control socket can still approve.

## Verification (receipts)

- CI green on #418, #425 and #427 (as reported by the merging session, unverified here; see Status). Local gates were scoped to the touched files; the host is seccomp-confined, so the daemon-entry end-to-end suites ran only in CI.
- Phase 116 review (Deliverable B section 3, tree `86d17b6b`): E4, E9, E10 **partial**. E16 and E20 had no code on that tree and were not reviewed.

## Owed / boundaries

- Deploy of the resident daemon is an owner operation; no enhancement here is live-proven.
- The external env-parity baseline is **not consumed** by E4 or E16: the inventory is derived in-repo (`confinement-derive.ts` says "external baseline not yet consumed"), so a `reproduced` comparison is against the repository's own policy.
- OpenShell 0.1.5 has no live policy verb: a derived grant, a phase egress contract or a break-glass grant reaches the running sandbox only at its next create. The review recorded that a phase switch is memory-only and not applied to the running sandbox (SPE-52462, SPE-52481).
- Fix-forward debt, High (reported filed under SPE-51386; tracker state not verifiable from this repository): SPE-52462, SPE-52481 (egress contract not applied to the running sandbox; phase lost on restart); Medium findings include broker bearer tokens handed to the sandbox, tokenFile under a workspace root, and the overlay capability ceiling inert with `capabilityTokens.mode` off.
- E16 and E20 have no review findings and no live proof.
