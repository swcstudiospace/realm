<!-- openwiki:v1 {"module":"src/audit (1/2)","sourcesHash":"92f59cec04b0a135ed674b30cc318d24b324111d160493688821ee25b249bc8e","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/audit/anchor-digests.ts","src/audit/anchor-key.ts","src/audit/anchor.ts","src/audit/chain.ts","src/audit/checkpoint-chain.ts","src/audit/equivocation.ts"]} -->
# src/audit (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the audit hash chain, Merkle anchoring of audit prefixes as Solana memo records, daemon anchor keys and pseudonyms, distilled tool-call checkpoints with an async anchor queue, and canonical digests and equivocation evidence derived from audit data.

## Interface

`src/audit/anchor.ts` exports `AnchorError`, `ANCHOR_RECORD_VERSION`, `MEMO_PROGRAM_ID`, `DEVNET_GENESIS_HASH`, `MEMO_MAX_BYTES`, types `AnchorRecord`, `Ed25519Signer`, `AnchorRpc`, `AnchorMismatch`, `AnchorVerdict`, `MerkleProofStep`, `MerkleInclusionProof`, and functions `newLeafHash`, `nodeHash`, `splitAuditLines`, `merkleRootOfLeaves`, `merkleRoot`, `buildAnchorRecord`, `verifyAnchorRecord`, `parseAnchorRecord`, `encodeMemo`, `buildMerkleInclusionProof`, `verifyMerkleInclusionProof`, `base58Encode`, `base58Decode`, `encodeCompactU16`, `loadAnchorKey`, `buildMemoTransaction`, `createJsonRpc`, `publishAnchor`.

`src/audit/chain.ts` exports `AUDIT_LINE_MAX_BYTES`, `AUDIT_GENESIS_PREV`, `MalformedAuditTailError`, types `ChainHead`, `AuditHead`, `ChainBreakReason`, `ChainBreak`, `VerifyAuditResult`, `AuditCheckReason`, `AnchorCheck`, `AuditCheck`, `AuditCheckOptions`, `AuditCheckpoint`, `TailHead`, `AuditHeadOutcome`, and functions `sha256Hex`, `readChainHead`, `readAuditHead`, `readAuditTailLines`, `verifyAuditFile`, `formatAuditCheckpoint`, `parseAuditCheckpoint`, `checkAuditFile`.

`src/audit/anchor-digests.ts` exports `ANCHOR_JOB_KINDS`, type `AnchorJobKind`, interfaces `DoctorDigestEntry`, `BinaryDigestPair`, `RollbackReceiptDigestInput`, `PrincipalBatchEntry`, `EquivocationSide`, `EquivocationEvidence`, and functions `isAnchorJobKind`, `heartbeatDigest`, `headPinDigest`, `metricsDigest`, `doctorDigest`, `hostBootHeadDigest`, `binaryDigestsDigest`, `rollbackReceiptDigest`, `principalBatchDigest`, `buildEquivocationEvidence`, `equivocationDigest`, `verifyAnchorDigest`.

`src/audit/anchor-key.ts` exports `AnchorKeyOptions`, `AnchorKeyMaterial`, `anchorKeypairPathOf`, `anchorPseudonymsPathOf`, `anchorKeypairExists`, `loadOrGenerateAnchorKey`, `loadDaemonAnchorKey`, `readAnchorPublicKey`, `pseudonymForSession`. `src/audit/checkpoint-chain.ts` exports types `AuditPairLine`, `CheckpointDraft`, `CheckpointRecord`, `AnchorPublisher`, `AnchorJobState`, `AnchorJob`, `CheckpointChainVerification`, `CheckpointLedgerOptions`, functions `writeCallDigestOf`, `distillCheckpointDraft`, `receiptIdForAnchor`, `receiptIdForCadenceAnchor`, `anchorRetryDelayMs`, `readCheckpointRecords`, `verifyCheckpointChain`, `anchorJobsOf`, `anchorJobsOfKind`, and class `CheckpointLedger` with `observe`, `start`, `stop`, `flush`, `records`, `jobs`, `pendingJobs`, `enqueueAnchorDigest`, `syncNow`, `processAnchorsNow`, `lastError`. `src/audit/equivocation.ts` exports `EquivocationDetection`, `detectEquivocationAt`, `detectEquivocationInAuditTail`.

Within these files, `src/audit/checkpoint-chain.ts` calls `src/audit/anchor.ts`, `src/audit/chain.ts` and `src/audit/anchor-digests.ts`; `src/audit/equivocation.ts` calls `src/audit/anchor-digests.ts` and `src/audit/chain.ts`; `src/audit/anchor-key.ts` and `src/audit/anchor-digests.ts` use `AnchorError` from `src/audit/anchor.ts`.

## Contracts

Builders validate shapes and throw `AnchorError` with `SCHEMA_INVALID` for malformed hashes, sequences, names, statuses or empty collections where required. Digests use canonical JSON with keys sorted at every depth, hashed as SHA-256 over `{kind, ...payload}`. `verifyAnchorDigest` and `verifyMerkleInclusionProof` return `false` for malformed input instead of throwing; `verifyAnchorDigest` also returns `false` for kind `audit`.

Merkle leaves are SHA-256 of `0x00 || line`, parents are SHA-256 of `0x01 || left || right`, unpaired nodes are promoted unchanged, and empty input throws. `verifyAnchorRecord` hashes only the first `lineCount` lines, returning `shorter-log` or `prefix-changed` on mismatch.

In `src/audit/chain.ts`, each chained line carries `seq` and `prev` as the SHA-256 hex of the previous raw line, genesis prev is 64 zeroes, and breaks are reported at the successor line. `readChainHead` salvages a malformed last physical line by committing the next line to its bytes; deeper malformed lines throw `MalformedAuditTailError`. `checkAuditFile` returns exit `0` when verified, `1` for a broken log or anchor mismatch, and `2` for unreadable input or a malformed checkpoint.

`src/audit/anchor-key.ts` requires the anchor directory to be a real `0700` directory and files to be regular `0600` files owned by the current user, rejecting symlinks and oversized files; corrupt or permission-wrong files throw rather than being regenerated. Pseudonyms are 16 lowercase hex characters, validated against a safe session-id pattern, persisted in the mapping file, and returned unchanged for an existing session.

`CheckpointLedger` contains failures in `lastError` and its public read and scheduling methods do not throw; anchor jobs persist as append-only queue lines folded into `pending`, `anchored` or `superseded` states, with retry delay doubling from 5 seconds to a 300-second cap. A superseded cadence receipt can be revived by a repeated `created` line; pending or anchored receipts are idempotent.

Equivocation requires two distinct line hashes at one `seq`, groups by `seq` alone, and orders sides by `lineSha256`. `detectEquivocationInAuditTail` scans only the bounded tail window returned by `readAuditTailLines` and never throws.

## Connections

The files depend on Node builtins `node:crypto`, `node:fs`, `node:path` and `node:buffer`. `src/audit/anchor-digests.ts` imports the `MetricsSnapshot` type from `src/observe/metrics.ts`. `src/audit/anchor.ts` and `src/audit/checkpoint-chain.ts` use `ErrorCode` from `src/core/errors.ts`; `src/audit/anchor-key.ts` uses `syncDirectory` and `tempFileName` from `src/fs/atomic-write.ts`; `src/audit/checkpoint-chain.ts` uses the `ExecSummary` type from `src/audit/log.ts`.

## Review notes

Check that canonical-JSON copies in `src/audit/anchor-digests.ts` and `src/audit/checkpoint-chain.ts` stay byte-identical, that version 1, 2 and 3 memo encodings keep their exact key shapes and the `MEMO_MAX_BYTES` limit, and that version 3 records carry pseudonym instead of session or graph identifiers. Check file-mode, ownership, symlink and race handling in `src/audit/anchor-key.ts` and ledger appends, the successor-line break rule and streaming Merkle equivalence in `src/audit/chain.ts`, audit-sequence deduplication and supersede/revive folding in `src/audit/checkpoint-chain.ts`, and gap-marker pairing resets and per-sequence side collection in `src/audit/equivocation.ts`.

<!-- openwiki:generated -->

## Files

- `src/audit/anchor-digests.ts`
- `src/audit/anchor-key.ts`
- `src/audit/anchor.ts`
- `src/audit/chain.ts`
- `src/audit/checkpoint-chain.ts`
- `src/audit/equivocation.ts`
