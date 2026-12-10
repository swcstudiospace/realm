# Phase 87 Context — P2 carried live proof

**Goal:** Phase 78 live-debt register entries close by dated receipt or signed waiver (Linear SPE-47103, SPE-47112…47115).

## Register state (evidence 2026-12-10)

- Generated register `docs/verification-evidence/live-debt.md` (2026-12-04): Open 3 (phases 71/72/73 live halves), Closed 0 in generated scope; later appended sections close production live suite (39 pass/0 fail/1 skip), Omp root-stack proof, session-refresh U6/U7/U8 outside generated scope. Entries flip to `closed-by-receipt`, never deleted (register rule).
- REQUIREMENTS genuinely open: STOP-01…06 (live-window), HTIER-01 (live, GAP-40-01 accepted-residual), FS-02 + UI-01 (HITL owner calls). HEALTH-01/02 tick lag corrected in v13 bootstrap.
- v11/v12 audit live halves: Ph70 G5, 71 U5, 72 input, 73 Autonogrammer, 77 anchor, 78 SLO numbers, 79/81 live sessions, 82 escape verdicts, 83 image costs — rootless/shared-live-lock gated. Ph84 adoption = each sibling repo's own program (HITL/external).
- Code-now items: SPE-47115 multi-stack isolation guard in doctor (root/realmdev/realmlive + scratch gateway detection; retirement is owner's call — guard first); R4 dispatcher live-context wiring seam (v12 audit) needs supplier-integration design before code.

## Constraints

- RT-01 rootless proof cannot be claimed from a rootful run (`REALM_ALLOW_ROOTFUL_PODMAN=1` opt-in exists; it does not close RT-01).
- Live windows queue serialized on the shared live lock; CI skips by design.
