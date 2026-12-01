# Phase 64 Summary — Correlation id end to end (hermetic slice, 2026-12-01, autonomous)

Refs: ROADMAP Phase 64 (Depends: phase 60). Success criterion: one live run shows a caller id flowing host → daemon → audit with denial records joined on it.

Executed (hermetic only; U7 live receipt quarantined, never run):
- U1 (join matrix): `test/correlation/` — 17 crossings enumerated with file:line cites; gap cells (host→daemon drop, gate-denial id, pre-admission exec audit) marked FAIL pre-fix, green post-fix.
- U2 (channel contract): `parseControlSelection('tool')` accepts optional correlationId (valid copied through, absent/malformed accepted-as-absent, never refused, never minted); host/principal/unknown keys still refused.
- U3 (host forward): `DaemonClient.call` / `BootDriver.call` / `observedCall` take optional correlationId; valid id sent as channel field, absent sends nothing; unlabelled-as-no-host preserved.
- U4 (daemon join): caller id verbatim when valid else one mint; passed to dispatcher.call with upId (absent stays absent); gate POLICY_DENIED emits `tool.result` with full join fields on ALL terminal paths.
- U5 (dispatcher + audit rule): pre-admission refusals with no audit line emit structured `tool.refused` warn with the id (opt-in logger dep, zero behavior change where absent); admission+result paired; unreadable-tool/schema stays silent without phantom ids; durableCorrelationId hashing + frozen-ToolCall isolation preserved.
- U6 (hermetic proof): valid-id run (id across MCP path + tool.result + both audit lines), denial run joined on same id, id-less run (single minted id, no invented labels) — 3/3 green.

Malformed-id rule frozen: minted-over, never refused, at every layer. upId/host/kid appear only when supplied-and-valid.

Deferred: U7 live receipt (one caller id host → daemon → audit with denial joined, on Podman 5.x) — QUARANTINED, not run.
