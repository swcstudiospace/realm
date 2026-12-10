# Phase 87 Summary — P2 carried live proof

**Status:** Code-now items complete; live halves carried under signed waivers (register unchanged, gate green).

## Delivered

- SPE-47115 (PR #332 merged): doctor `multi-stack` guard — append-only after `gateway-store`; read-only `/proc` scan (cmdline classification, fd-key union grouping, per-pid fallback); 0/1 stacks pass, multi-owner warn, same-account fail, unreadable fail; counts-only detail. Parent-verified: build/lint 0, targeted 130 pass, gates 0.
- HEALTH-01/02 ledger ticks corrected (Phase 55 passed 2026-11-22; ticks were stale).

## Carried (not claimed)

- SPE-47112/47113/47114 live halves (RT-01 rootless proof, SLO drill numbers, devnet anchor, tenancy/checkpoint live sessions, escape verdicts, image costs): remain in Phase 78 register `docs/verification-evidence/live-debt.md`, covered by owner-signed waivers W-2026-12-10-01…03 (live-debt 71/72/73) etc., expiring 2027-03-10. RT-01 is NOT claimed from this rootful host (`REALM_ALLOW_ROOTFUL_PODMAN=1` does not close it).
- R4 dispatcher live-context wiring: design seam only; supplier integration is a later phase (recorded in 87-CONTEXT).
- FS-02 / UI-01 / STOP-01…06 / HTIER-01: unchanged HITL/live items (see OutstandingRegister evidence in 87-CONTEXT).

## Verification

Live-evidence gate exit 0 (10 waived, 0 failing) on final tree; no live receipt fabricated.
