# Phase 92 Context — WEB3 checkpointing (Solana devnet)

**Goal:** Every tool call is committed under a devnet Merkle anchor; rollback to a specific tool call verifies chain+anchor, then restores sandbox files to that point.

## Evidence (2026-12-10 discovery)

- Anchor v1/v2 exist (`src/audit/anchor.ts`): Merkle root over raw audit lines (leaf 0x00/parent 0x01 domain separation), memo record ≤566 bytes, `publishAnchor` sends legacy Memo-program tx with genesis-hash guard (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWou...` DEVNET_GENESIS_HASH `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`), preflight confirmed. `realm anchor --publish` CLI exists; async queue `src/audit/checkpoint-chain.ts` is opt-in (no key env ⇒ jobs pending forever). Live publish never proven (77 carry: "needs owner's live key").
- Audit hash chain (`src/audit/chain.ts`): seq+prev per line; head pin `<seq>:<sha256>`; `audit verify --anchor <record.json>` checks offline.
- Checkpoints: whole-workspace snapshots w/ manifest hashes; pair records (81) lookup-only, restore never consults pairs. Rollback replay (`src/rollback/replay.ts`) restores pre-images by seq; exec side effects unrestorable (walk stops).
- Devnet RPC reachable from this host (`getHealth` ok 2026-12-10). No web3 deps in package.json; existing signer path in anchor.ts uses Ed25519 (Node crypto) — reuse, no new dependency.

## HITL (2026-12-10)

- Key custody: daemon-generated Ed25519 keypair, file 0600 under stateDir (keyring precedent); pubkey surfaced via doctor/`realm anchor key`; key material never logged/printed. Operator airdrops devnet SOL.
- Granularity: batched Merkle per segment/checkpoint + inclusion proofs (not per-call txs).
- Rollback: anchor-verified (refuse on chain/anchor mismatch), addressed by seq AND correlationId (Phase 91 tool).
- Memos pseudonymized: anchor record **v3** drops sessionId/graphId → rotating pseudonym (locally mapped), keeps lineCount+root.

## Shape-first contract

- `AnchorRecordV3 {version:3, pseudonym, lineCount, rootSha256, createdAt}` — parse v1|v2|v3; encodeMemo v3 ≤566B; v1/v2 verify unchanged.
- Keypair file: stateDir/anchor/keypair.json `{publicKey, privateKeyPem}` mode 0600, generated once (crypto.generateKeyPairSync ed25519), rotation = delete+regenerate (old anchors verify by record content, not key).
- Queue: checkpoint-chain jobs publish on segment seal (checkpoint create + every N lines policy-free: on demand `realm anchor --publish` + automatic on checkpoint create when key present); failures retry bounded, never block tool calls; doctor shows pending/failed counts.
