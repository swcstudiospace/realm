# Phase 71 Summary — Display transport (hermetic slice, 2026-12-01, autonomous; U5 live deferred)

Refs: ROADMAP Phase 71 (Depends: phase 70 COMPLETE). Goal: RDP channel leaves the sandbox with policy/tokens/timeouts; one live attach → versioned receipt. Closes X15-O2 (X15-O1→75, X15-O3→74 stay open).

Executed (hermetic only; single live attach quarantined behind merge+deploy — live stack predates the U2 route):
- U1 (WS3 contract + X15-O2 row): transport amendment (control-socket-only, token-binding, versioned-receipt contents, budget symbols), yaml bindings (version stays 1.0.0), X15-O2 row CLOSED with A10 co-sign GRANTED 2026-12-01 (gate verdict CO-SIGN, all six claims).
- U2 (WS2 allow path): new src/runtime/desktop-transport.ts (gate-check first, 3×30s probe via DESKTOP_ATTACH_TIMEOUT_MS, tokenHashOf sha256, isLoopbackSocketTarget, receipt policyDecision+hash+timeout+correlationId); daemon route registration + gate call site (SOCKET_TIMEOUT_MS client bound); scripts/check/desktop-attach-receipt.mjs (versioned receipt + dated sidecar, outside-repo enforced, exit 0/1/2).
- U3 (WS4 refusal pins): AC-117/119/120 + receipt-join + probe-budget pins (all behavioral, no source-text tests).
- U4 (WS1 admission gate): matrix audited — no src deviations (admit only on /desktop/attach with token; tamper fails closed naming entry; create/verifyInspect/doctor agree; doctor never active for refused; input/viewer 409). Dockerfile NON-ADMISSION comment amended (scope only).
- Pins: parseControlSelection shapes, decideDesktopAttach cases, receipt exit codes, timeout-map pin, create/allow/doctor agreement cases.
- Fix-ups at verify time (all author-attributed, orchestrator-verified): dropped brace in channel.ts (would not parse), RT-06 method pin + doctor CheckId pins extended for the new route/CheckId, test-only import + exactOptionalPropertyTypes narrowing fixes.

Deferred: U5 single live attach with versioned receipt + denied-attach probe (needs merged code on the live line + shared live lock + quiet host).
