# Phase 93 Context — TEE-style monitoring hardening + 10 WEB3 features

**Goal:** Externally, a sandbox shows only running/not-running; everything richer is either same-uid local, or publicly verifiable via devnet anchors without disclosing content/paths/ids.

## Evidence (2026-12-10 monitoring inventory)

- Already minimal: display labels collapse 5 states → `realm active|disconnected` (`src/core/status.ts:8-11`); metrics snapshot is closed-vocabulary counters only, same-uid socket-only (`src/observe/metrics.ts:1-3`); audit lines carry hashes/counts, never content; control socket 0600/0700.
- Leaks to close: (a) host `/proc` cmdlines expose `realm-<sessionId>` names + live exec argv to any local uid (kernel-visible; minimization = scrub session ids from container/process names where Realm controls them, document residual); (b) memos publish sessionId+graphId+lineCount (fixed by Phase 92 v3 pseudonyms); (c) `boundRoot` absolute path in every status reply (`src/daemon/client.ts:49`) — same-uid surface, but `realm status --minimal` gives the 2-state public view.
- Anda lesson encoded: internal connection shows detail; unconnected observer sees running/not-running only.

## The 10 WEB3 security/monitoring features (from inventory seams)

1. Periodic heartbeat anchors (pseudonym memo cadence = liveness+progress).
2. Head-pin publication (`<seq>:<sha256>` on-chain; tail truncation publicly detectable).
3. Merkle inclusion proofs per tool call (prove call N happened, disclose nothing else).
4. Signed metrics-digest anchoring (tamper-evident counters).
5. Doctor attestation anchoring (sha256 of doctor JSON at time T).
6. Principal-attested batches (`did:key` per line already; anchor keyed by principal).
7. Host-boot chain anchoring (boot/refusal history order proof).
8. Binary-digest attestation (openshell/podman/gateway full sha256 anchored).
9. Rollback receipt anchoring (plan+execute digest memo).
10. Equivocation evidence (fork detection publishes competing prev hashes as proof).

## HITL (2026-12-10)

- Pseudonym memos (v3 in Phase 92) + minimal status; /proc argv documented residual (same-uid kernel visibility cannot be fully hidden by userspace naming alone).
- All 10 features anchored through the Phase 92 queue/key (no new keys, no per-call txs).
