<!-- openwiki:v1 {"module":"src/audit (1/2)","sourcesHash":"7bbe1f020e93e9adcf6260b5156764a3d7ab346d771ee1382ffc787a88e3f993","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/audit/anchor-digests.ts","src/audit/anchor-key.ts","src/audit/anchor.ts","src/audit/chain.ts","src/audit/checkpoint-chain.ts","src/audit/equivocation.ts","src/audit/fence.ts"]} -->
# src/audit (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements hash-chained audit logs, Merkle-root anchoring records, local anchor keys and pseudonyms, distilled tool-call checkpoints, and detectors for damaged or forked audit history.

## Interface

- `src/audit/anchor.ts` exports `AnchorError`, `ANCHOR_RECORD_VERSION`, `MEMO_PROGRAM_ID`, `DEVNET_GENESIS_HASH`, `MEMO_MAX_BYTES`, types `AnchorRecord`, `Ed25519Signer`, `AnchorRpc`, `AnchorVerdict`, `MerkleInclusionProof`, and functions `newLeafHash`, `nodeHash`, `splitAuditLines`, `merkleRootOfLeaves`, `merkleRoot`, `buildAnchorRecord`, `verifyAnchorRecord`, `parseAnchorRecord`, `encodeMemo`, `buildMerkleInclusionProof`, `verifyMerkleInclusionProof`, `base58Encode`, `base58Decode`, `encodeCompactU16`, `loadAnchorKey`, `buildMemoTransaction`, `createJsonRpc`, and `publishAnchor`.
- `src/audit/anchor-digests.ts` exports `ANCHOR_JOB_KINDS`, `AnchorJobKind`, `isAnchorJobKind`, digest builders `heartbeatDigest`, `headPinDigest`, `metricsDigest`, `doctorDigest`, `hostBootHeadDigest`, `binaryDigestsDigest`, `rollbackReceiptDigest`, `principalBatchDigest`, `equivocationDigest`, plus `buildEquivocationEvidence` and `verifyAnchorDigest`.
- `src/audit/anchor-key.ts` exports `anchorKeypairPathOf`, `anchorPseudonymsPathOf`, `anchorKeypairExists`, `loadOrGenerateAnchorKey`, `loadDaemonAnchorKey`, `readAnchorPublicKey`, and `pseudonymForSession`.
- `src/audit/chain.ts` exports `AUDIT_LINE_MAX_BYTES`, `AUDIT_GENESIS_PREV`, `MalformedAuditTailError`, `readChainHead`, `readAuditHead`, `readAuditTailLines`, `verifyAuditFile`, `formatAuditCheckpoint`, `parseAuditCheckpoint`, `checkAuditFile`, and `sha256Hex`.
- `src/audit/checkpoint-chain.ts` exports `writeCallDigestOf`, `distillCheckpointDraft`, `receiptIdForAnchor`, `receiptIdForCadenceAnchor`, `anchorRetryDelayMs`, `readCheckpointRecords`, `verifyCheckpointChain`, `anchorJobsOf`, `anchorJobsOfKind`, and `CheckpointLedger` with `observe`, `start`, `stop`, `flush`, `records`, `jobs`, `pendingJobs`, `enqueueAnchorDigest`, `syncNow`, and `processAnchorsNow`.
- `src/audit/equivocation.ts` exports `detectEquivocationAt` and `detectEquivocationInAuditTail`; `src/audit/fence.ts` exports `auditFileOf`, `readAuditFence`, `fencedSessions`, `writeAuditFence`, `auditSegment`, and `installAuditSegment`.
- Within the shown sources, `src/audit/checkpoint-chain.ts` calls `buildAnchorRecord`, `parseAnchorRecord`, `splitAuditLines`, `readChainHead`, and `isAnchorJobKind`; `src/audit/equivocation.ts` calls `buildEquivocationEvidence`, `equivocationDigest`, `readAuditTailLines`, and `sha256Hex`.

## Contracts

- Digest builders in `src/audit/anchor-digests.ts` validate sequence numbers, 64-character lowercase hex, pseudonyms, names, statuses, and duplicate entries, throwing `AnchorError` with code `SCHEMA_INVALID`; `verifyAnchorDigest` returns `false` for `audit`, unknown kinds, or malformed hex instead of throwing.
- `src/audit/anchor.ts` rejects empty Merkle inputs, invalid dates, unsafe graph ids, malformed pseudonyms, oversized memos, mismatched payer/signer, wrong-length blockhashes, and non-64-byte signatures; `verifyAnchorRecord` returns `shorter-log` or `prefix-changed`, and `verifyMerkleInclusionProof` returns `false` for malformed proofs.
- `publishAnchor` compares the RPC genesis hash before building or sending a transaction and throws `POLICY_DENIED` on mismatch.
- `src/audit/chain.ts` requires chained lines to carry increasing `seq` and `prev` equal to the previous raw line hash; breaks are reported as `bad-chain-start`, `unchained-line`, `seq-gap`, `seq-regress`, `prev-mismatch`, `line-too-long`, `prefix-changed`, or `tail-loss`. `checkAuditFile` maps unreadable files and bad checkpoints to exit code 2, verification failures to 1, and success to 0.
- `src/audit/anchor-key.ts` requires the anchor directory to be a non-symlink `0700` directory and key files to be regular non-symlink `0600` files owned by the current uid and at most 64 KiB; corrupt keypairs, mismatched public/private keys, and malformed pseudonym mappings throw and are not overwritten by generation.
- `CheckpointLedger` in `src/audit/checkpoint-chain.ts` validates session ids, contains public-method failures into `lastError`, supersedes pending jobs when a newer head or same-kind digest arrives, and leaves jobs pending when no publisher succeeds.

## Connections

- All shown files depend on Node builtins `node:crypto`, `node:fs`, `node:path`, and `node:buffer`.
- `src/audit/anchor-digests.ts` imports `AnchorError` from `src/audit/anchor.ts` and the `MetricsSnapshot` type from `src/observe/metrics.ts`.
- `src/audit/anchor-key.ts` imports `syncDirectory` and `tempFileName` from `src/fs/atomic-write.ts` and `AnchorError`, `base58Encode`, and `Ed25519Signer` from `src/audit/anchor.ts`.
- `src/audit/chain.ts` imports Merkle helpers and types from `src/audit/anchor.ts` and `ErrorCode` from `src/core/errors.ts`.
- `src/audit/checkpoint-chain.ts` imports error helpers from `src/core/errors.ts`, anchor and chain helpers from sibling audit files, and the `ExecSummary` type from `src/audit/log.ts`.

## Review notes

- Check any change to canonical JSON, leaf/node prefixes, or unpaired-node promotion against both `src/audit/anchor.ts` and the streaming fold in `src/audit/chain.ts`, since roots must agree.
- Check record-version changes across `buildAnchorRecord`, `parseAnchorRecord`, and `encodeMemo` together; version 3 omits `sessionId` and `graphId` in code paths shown.
- Check file-opening changes for `O_NOFOLLOW`, regular-file checks, mode/ownership checks, fsync, and create-exclusive or rename behaviour in `src/audit/anchor-key.ts`, `src/audit/chain.ts`, and `src/audit/checkpoint-chain.ts`.
- Check successor-line reporting when touching chain verification: `prev-mismatch`, `seq-gap`, and `seq-regress` are assigned at the later line in the shown verifier logic.
- Check bounded-read changes in `readChainHead`, `readAuditTailLines`, and the equivocation tail window, including over-bound lines, torn tails, and gap markers resetting sequence/previous-hash pairing.

<!-- openwiki:generated -->

## Files

- `src/audit/anchor-digests.ts`
- `src/audit/anchor-key.ts`
- `src/audit/anchor.ts`
- `src/audit/chain.ts`
- `src/audit/checkpoint-chain.ts`
- `src/audit/equivocation.ts`
- `src/audit/fence.ts`
