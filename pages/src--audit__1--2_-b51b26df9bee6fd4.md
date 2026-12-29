<!-- openwiki:v1 {"module":"src/audit (1/2)","sourcesHash":"416cac45c8af82b9e9ebc5ea563c006563bce433791a36426735a9f4548af573","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/audit/anchor-digests.ts","src/audit/anchor-key.ts","src/audit/anchor-publish.ts","src/audit/anchor.ts","src/audit/chain.ts","src/audit/checkpoint-chain.ts","src/audit/equivocation.ts","src/audit/fence.ts"]} -->
# src/audit (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides hash-chained audit logs, Merkle-root anchoring of log prefixes to Solana memos, and the local key, queue, and repair machinery around publication.

## Interface

`src/audit/anchor.ts` exports `AnchorError`, `ANCHOR_RECORD_VERSION`, `MEMO_PROGRAM_ID`, `DEVNET_GENESIS_HASH`, `MEMO_MAX_BYTES`, and functions `newLeafHash`, `nodeHash`, `splitAuditLines`, `merkleRootOfLeaves`, `merkleRoot`, `buildAnchorRecord`, `verifyAnchorRecord`, `parseAnchorRecord`, `encodeMemo`, `buildMerkleInclusionProof`, `verifyMerkleInclusionProof`, `base58Encode`, `base58Decode`, `encodeCompactU16`, `loadAnchorKey`, `buildMemoTransaction`, `createJsonRpc`, and `publishAnchor`, plus types `AnchorRecord`, `Ed25519Signer`, `AnchorRpc`, `AnchorVerdict`, and `MerkleInclusionProof`. `src/audit/anchor-digests.ts` exports `ANCHOR_JOB_KINDS`, `isAnchorJobKind`, the digest builders `heartbeatDigest`, `headPinDigest`, `metricsDigest`, `doctorDigest`, `hostBootHeadDigest`, `binaryDigestsDigest`, `rollbackReceiptDigest`, `principalBatchDigest`, `buildEquivocationEvidence`, `equivocationDigest`, and `verifyAnchorDigest`. `src/audit/anchor-key.ts` exports `anchorKeypairPathOf`, `anchorPseudonymsPathOf`, `anchorKeypairExists`, `loadOrGenerateAnchorKey`, `loadDaemonAnchorKey`, `readAnchorPublicKey`, and `pseudonymForSession`. `src/audit/anchor-publish.ts` exports `anchorRetryDelayMs` and `publishDueAnchors`. `src/audit/chain.ts` exports `AUDIT_LINE_MAX_BYTES`, `AUDIT_GENESIS_PREV`, `MalformedAuditTailError`, `sha256Hex`, `readChainHead`, `readAuditHead`, `readAuditTailLines`, `verifyAuditFile`, `formatAuditCheckpoint`, `parseAuditCheckpoint`, and `checkAuditFile`. `src/audit/checkpoint-chain.ts` exports `CheckpointLedger`, `distillCheckpointDraft`, `writeCallDigestOf`, `receiptIdForAnchor`, `receiptIdForCadenceAnchor`, `readCheckpointRecords`, `verifyCheckpointChain`, `anchorJobsOf`, and `anchorJobsOfKind`. `src/audit/equivocation.ts` exports `detectEquivocationAt` and `detectEquivocationInAuditTail`. `src/audit/fence.ts` exports `auditFileOf`, `readAuditFence`, `fencedSessions`, `writeAuditFence`, `auditSegment`, and `installAuditSegment`. Inside the given source, `src/audit/checkpoint-chain.ts` calls the anchor, chain, publish, and digest modules; `src/audit/equivocation.ts` calls `src/audit/anchor-digests.ts` and `src/audit/chain.ts`; `src/audit/fence.ts` calls `src/audit/anchor.ts` and `src/audit/chain.ts`.

## Contracts

Builders in `src/audit/anchor-digests.ts` validate shapes and throw `AnchorError` with code `SCHEMA_INVALID` on malformed input: 64-char lowercase hex hashes, positive safe-integer sequences, 16-hex pseudonyms, non-empty duplicate-free collections, and closed doctor statuses. `buildEquivocationEvidence` in the same file throws when both sides share a line hash and orders sides by `lineSha256`; `verifyAnchorDigest` returns `false` rather than throwing for a malformed digest, record, `audit` kind, or unknown kind. `src/audit/anchor.ts` throws `SCHEMA_INVALID` for an empty Merkle input in `merkleRootOfLeaves`, an invalid date, graph id, or pseudonym in `buildAnchorRecord`, and an over-limit memo in `encodeMemo` and `buildMemoTransaction`; `verifyMerkleInclusionProof` returns `false` for any malformed proof field; `parseAnchorRecord` returns `undefined` unless every field matches versions 1–3. `loadAnchorKey` in `src/audit/anchor.ts` throws `SCHEMA_INVALID`, `PATH_ESCAPE`, or `POLICY_DENIED` for relative, missing, non-regular, group/other-readable, in-state-directory, or seed-mismatched key files. `src/audit/anchor-key.ts` throws `POLICY_DENIED` for a symlink, wrong mode, wrong owner, or oversized directory/file and `SCHEMA_INVALID` for malformed stored JSON or a private key that is not Ed25519 or mismatches its public key; `loadOrGenerateAnchorKey` returns an existing valid file unchanged and creates exclusively via link, re-reading the winner on `EEXIST`. `src/audit/chain.ts` caps lines at `AUDIT_LINE_MAX_BYTES`; `readChainHead` throws `MalformedAuditTailError` only for damage before the last physical line, while `verifyAuditFile` and `checkAuditFile` report breaks as `ChainBreak`/`AuditCheck` values with exit codes 0, 1, or 2. `publishAnchor` in `src/audit/anchor.ts` sends nothing and throws `POLICY_DENIED` when the genesis hash differs. `CheckpointLedger` in `src/audit/checkpoint-chain.ts` contains its public-method failures in `lastError` except its constructor, which throws `SCHEMA_INVALID` for an unsafe session id.

## Connections

All files use Node builtins (`node:crypto`, `node:fs`, `node:path`, `node:buffer`). `src/audit/anchor-digests.ts` depends on `AnchorError` from `src/audit/anchor.ts` and the `MetricsSnapshot` type from `src/observe/metrics.ts`; `src/audit/anchor-key.ts` depends on `src/fs/atomic-write.ts` and `src/audit/anchor.ts`; `src/audit/anchor-publish.ts` depends on `src/core/errors.ts`, `src/core/timeout.ts`, `src/audit/anchor.ts`, and the `AnchorJob`/`AnchorPublisher` types from `src/audit/checkpoint-chain.ts`; `src/audit/chain.ts` depends on `src/audit/anchor.ts` and `src/core/errors.ts`; `src/audit/checkpoint-chain.ts` depends on `src/core/errors.ts` and `ExecSummary` from `src/audit/log.ts`.

## Review notes

Check canonical-JSON key sorting and domain strings in `src/audit/anchor-digests.ts` and `src/audit/checkpoint-chain.ts` stay consistent, since digests change silently otherwise. Check any new `ANCHOR_JOB_KINDS` entry reaches `foldQueue`, `enqueueAnchorDigest`, and `verifyAnchorDigest`. Check file opens keep `O_NOFOLLOW` and the mode/owner/size guards in `src/audit/anchor-key.ts` and ledger writes in `src/audit/checkpoint-chain.ts`. Check successor-line break reporting, oversized-line streaming, and gap-marker handling in `src/audit/chain.ts` and `src/audit/equivocation.ts`. Check that `CheckpointLedger` dedupe by `auditSeq`, supersession of pending jobs, and the per-key serialization in `src/audit/anchor-publish.ts` still prevent duplicate records and duplicate publishes.

<!-- openwiki:generated -->

## Files

- `src/audit/anchor-digests.ts`
- `src/audit/anchor-key.ts`
- `src/audit/anchor-publish.ts`
- `src/audit/anchor.ts`
- `src/audit/chain.ts`
- `src/audit/checkpoint-chain.ts`
- `src/audit/equivocation.ts`
- `src/audit/fence.ts`
