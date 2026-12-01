# Phase 71 Plan — Display transport (2026-12-01, autonomous)

Refs: ROADMAP Phase 71 (Depends: phase 70 COMPLETE). Goal: RDP channel leaves the sandbox with policy/tokens/timeouts; one live attach → versioned receipt. Closes X15-O2 (X15-O1→75, X15-O3→74 stay open).

Precondition (gating): A10 co-sign of the X15-O2 closure before implementation units open.

Units (exclusive paths): U1 WS3 contract + X15-O2 row (docs only; A10 co-sign flagged PENDING); U2 WS2 transport allow path (new desktop-transport.*, daemon attach route, attach-receipt script); U3 WS4 refusal/audit pins (tests only); U4 WS1 admission gate (create/verifyInspect/doctor + Dockerfile admission comment); U5 WS5 hermetic + single live attach verify (receipt outside repo).

Constraints: NON-ADMISSION lifts ONLY for the single versioned receipt; no input (72), no viewer (74); budgets by symbol; D4 fail-closed; token never widens policy; raw tokens never persisted/logged/audited. Live needs: shared flock, quiet host, realmlive login shells, live tree for runners, provisioned stack, proof image by digest, dated outside-repo receipt dir.

Out of scope: 72 input, 73 consumer code, 74 viewer, 75 hardening, 76 docs.
