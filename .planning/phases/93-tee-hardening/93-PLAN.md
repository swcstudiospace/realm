# Phase 93 Plan — TEE hardening + 10 WEB3 features

**Requirements:** V14-TEE
**Depends on:** Phase 92 (anchor queue, v3 records, keypair).

## Tasks (one lane per feature cluster, disjoint files)

1. Minimal surfaces: `realm status --minimal` (label only: running/not-running + mode word, no path/session/counts); container/process naming scrub where Realm controls names (session-id-free labels); doctor detail audit pass (counts-only verified by tests).
2. Anchored features through Phase 92 queue (each: digest computation over existing seam + memo publish + offline verify path + hermetic tests):
   - heartbeat cadence memo (seq, head-pseudonym),
   - head-pin memo,
   - metrics digest (hash MetricsSnapshot canonical JSON),
   - doctor attestation (hash doctor JSON),
   - host-boot chain head,
   - binary digests (full sha256 of openshell/podman/gateway binaries doctor already hashes),
   - rollback receipt digest (plan+execute result hash),
   - principal batches (group segment anchors by did principal already stamped per line),
   - equivocation evidence (chain verify detects fork → publish both prev hashes; `audit verify` surfaces it),
   - inclusion proofs land in 92; here: `realm audit proof` verify-cost bound + privacy test (proof reveals no path/content beyond hashes).
3. Privacy tests: memo bytes contain no sessionId/graphId/path/content substrings (grep-style assertions over encoded records); minimal status JSON has exactly the allowed keys.
4. Docs: `docs/integration/monitoring-tee.md` — external view contract (2-state), residuals (/proc same-uid, in-root writes, host egress), operator runbook for anchor verification.

## Acceptance

- 10 features each: digest seam + publish path + verify path + hermetic test; none require per-call txs.
- `realm status --minimal` output keys exactly `{state}`-equivalent 2-state; default status unchanged.
- Memo privacy tests green; no live claim beyond Phase 92's proven publish path (cadence features reuse it).
