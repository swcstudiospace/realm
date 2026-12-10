# Phase 92 Plan — WEB3 checkpointing

**Requirements:** V14-WEB3
**Depends on:** Phase 91 (rollback tool + correlationId addressing). Parallel-safe prep: keypair module + v3 record can land first.

## Tasks

1. Keypair module: `src/audit/anchor-key.ts` — load-or-generate (0600, dir 0700), pubkey export; never logs secret. Tests: generation idempotent, mode bits, corrupt file fail-closed.
2. Anchor v3: extend `src/audit/anchor.ts` (V3 record, pseudonym mint+store mapping under stateDir/anchor/pseudonyms.json 0600, encodeMemo/parse/verify); keep v1/v2 byte-identical. Tests per version + pseudonym rotation not linkable across segments by memo content alone.
3. Queue wiring: daemon publishes segment anchors when key present (checkpoint create + `realm anchor --publish` manual), bounded retry/backoff, pending counts in doctor `anchor` item (new). Balance==0 ⇒ jobs stay pending with doctor warn naming pubkey + airdrop URL (devnet faucet), never silent.
4. Anchor-verified rollback: `executeRollback` path verifies audit chain + (when anchor record exists for target seq prefix) anchor root before mutating; mismatch ⇒ existing catalogue refusal, zero files touched. Hermetic tests with tampered fixtures.
5. Inclusion proofs: `realm audit proof --session <id> --seq <n>` emits Merkle proof JSON vs anchored root; standalone verify in `audit verify` path.
6. Live proof (orchestrator): airdrop devnet SOL (`requestAirdrop` RPC, retry bounded), `realm anchor --publish` for this repo's session, fetch tx on-chain (`getTransaction`), record signature in SUMMARY; rollback-to-tool-call against anchored prefix in a scratch workspace, byte-compare restored files.

## Acceptance

- Live devnet tx signature recorded + verifiable (`getTransaction` shows memo with v3 root); offline `audit verify --anchor` passes on same record.
- Tampered audit line ⇒ rollback refused, files untouched (hermetic proof).
- No key material in logs/fixtures/PRs (grep gate in tests: secret never appears in serialized outputs).
