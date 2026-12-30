<!-- openwiki:v1 {"module":"src/session (3/5)","sourcesHash":"2a405a46a564b79738b82d1119e1e81aebd20511e0f78f6a83a97fe839997442","sourceSha":"7904749970926744c16880c2f8a333ba86f2bfbd","sources":["src/session/lineage.ts","src/session/pairs.ts","src/session/paths.ts","src/session/proc-identity.ts","src/session/prune-stranded.ts","src/session/reap.ts","src/session/receipt-register.ts","src/session/reset-inventory.ts","src/session/reset-journal.ts","src/session/reset-lock.ts"]} -->
# src/session (3/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides synchronous filesystem-backed session state for checkpoint lineage, cross-system pair records, path derivation, process identity, startup reaping, receipt registration, and Great Reset inventory, journaling, locking, and stranded-file cleanup.

## Interface

- `src/session/lineage.ts` exports `LineageStore`, `LineageGraph`, `checkpointContentDigest`, and `lineageFileOf`, plus `LineageKind`, `LineageNode`, `LineageAddInput`, `LineageAddResult`, `LineageIssueKind`, `LineageIssue`, `LineageVerification`, `LineageIo`, and `LineageStoreOptions`. `LineageStore` provides `graph`, `list`, `head`, `get`, `parents`, `ancestors`, `descendants`, `path`, `nodeOfCheckpoint`, `findBoundary`, `findReset`, `add`, and `verify`; `LineageGraph` provides `nodes`, `head`, `get`, `parents`, `ancestors`, `descendants`, and `path`. `src/session/reset-inventory.ts` constructs `LineageStore` and calls `verify` and `head`.
- `src/session/pairs.ts` exports `recordPair`, `readPairs`, and `lookupPairs`, plus `PairOrder`, `CheckpointPairInput`, `PairRecord`, `PairLookup`, `PairQuery`, and `DamagedPairs`. `lookupPairs` calls `readPairs`.
- `src/session/paths.ts` exports `isSessionId`, `recordFileName`, `sessionIdOfWorkspace`, `sandboxNameOfSession`, `WORKSPACE_SESSION_PREFIX`, `WORKSPACE_ID_HEX_LENGTH`, and directory or file derivation functions for sessions, control socket, warm pool, bindings, resets, reset locks, break-glass, grants, and checkpoints.
- `src/session/proc-identity.ts` exports `parseProcStat`, `readProcStat`, `startTicksOf`, and `currentBootId`.
- `src/session/prune-stranded.ts` exports `pruneStrandedSessionsTraces` and `unlinkIfIdentity`; the former calls the latter.
- `src/session/reap.ts` exports `reapStartupSelective` and `REAP_SWEEP_TIMEOUT_MS`, plus candidate, verdict, dependency, and result types. `reapStartupSelective` drives the internal sweep, judgment, removal, and proof functions.
- `src/session/receipt-register.ts` exports `ReceiptRegister` with `record`, `lookupFor`, and `reading`; `lookupFor` returns a function calling `reading`.
- `src/session/reset-inventory.ts` exports `collectInventory`, `workspaceDigestOf`, `checkpointEntriesDigestOf`, and `auditFileOf`, plus reset fact, finding, outcome, and request types.
- `src/session/reset-journal.ts` exports `ResetJournalStore` with `read` and `write`, `listResetJournals`, `PENDING_STEPS`, and journal-related types.
- `src/session/reset-lock.ts` exports `withResetLock`, which runs supplied asynchronous work while holding a session lock.

## Contracts

- `src/session/lineage.ts` rejects invalid node fields with `SCHEMA_INVALID`, validates canonical-JSON hash chains, sequences, parents, duplicate ids, and cycles, and refuses to query or extend a lineage with analysis issues. `add` validates input, defaults parents to the current head, publishes through a temporary file and rename, rotates at a size bound, and returns post-commit warnings separately. `verify` reports issues rather than throwing for malformed content, distinguishes absent checkpoints as `unavailable`, and reports pinned-head, audit-anchor, archive, digest, and unreadability mismatches.
- `src/session/pairs.ts` throws `SCHEMA_INVALID` for unsafe ids, invalid order, or a selector-free query. `readPairs` skips malformed non-empty lines, counts them, and invokes the damage callback; `lookupPairs` returns an empty array when the checkpoints directory cannot be enumerated.
- `src/session/paths.ts` limits session and checkpoint ids to 1–128 safe characters. Functions that place an id in a path throw `SCHEMA_INVALID` for other values; `sessionIdOfWorkspace` also requires a canonical absolute POSIX path, and `sandboxNameOfSession` enforces a 19-character resulting name.
- `src/session/proc-identity.ts` returns `null` for malformed or unreadable `/proc` data, except `startTicksOf`, which returns `undefined`.
- `src/session/prune-stranded.ts` returns zero removals when the sessions directory is absent, unsuitable, or cannot be pinned. `unlinkIfIdentity` returns `false` on identity or filesystem failure and rechecks device, inode, and supplied timestamps before and after renaming to a random `.prune-*` name.
- `src/session/reap.ts` throws before removals for failed inspection or a throwing verdict. It deletes records only after removals are proven by a survivor listing, throws `REALM_STOPPING` for unproven removals or failed proof, and bounds the whole sweep with `PODMAN_MACHINE_DOWN` after 60,000 ms. Per-record persist, quarantine, or delete failures are accumulated in `failures` when present.
- `src/session/receipt-register.ts` throws from `record` for out-of-shape receipts, unusable monotonic values, or non-private register directories. `reading` returns `{registered: false}` for absent, malformed, unsealed, unreadable, or wrongly-shaped records; records from another boot return `elapsedMs: undefined`.
- `src/session/reset-inventory.ts` runs all readers, accumulates findings, and returns `clean: true` only when workspace, lineage, audit, facts, and scratch checks all succeed.
- `src/session/reset-journal.ts` throws `SCHEMA_INVALID` for malformed, oversized, or session-mismatched journals. `write` passes the last observed content hash to the atomic writer, so changed content is not silently replaced.
- `src/session/reset-lock.ts` throws `WRITE_NOT_ATOMIC` if its lock directory cannot be created, propagates lock acquisition failure, releases the lock after work settles, and rethrows work errors.

## Connections

These files depend on Node.js `node:fs`, `node:path`, and `node:crypto`; `src/session/lineage.ts` also uses `src/core/errors.js`, `src/fs/canonicalize.js`, `src/session/checkpoint-lock.ts`, `src/session/lineage-anchor.ts`, and `src/session/paths.ts`. `src/session/reap.ts` depends on session records, errors, timeout handling, binding-lock paths, and workspace-binding liveness. `src/session/receipt-register.ts` depends on binding-receipt constants, lease-contract boot ids, atomic writes, canonical opens, filesystem roots, monotonic time, and state sealing. `src/session/reset-inventory.ts` depends on audit-chain checks, reset contracts, timeout handling, checkpoint scanning, lineage verification, and workspace-registry validation.

## Review notes

Check changes to canonicalization, node-id derivation, rotation seq/prev handling, or anchor/archive verification against truncated, reordered, and duplicate-parent lineages. Check path changes for symlink, traversal, and id-length effects. Review reaping changes for delete-before-proof, binding-kept records, timeout behavior, and security-disposition persistence. Review receipt and journal changes for strict field sets, private modes, seal or hash inputs, and another-boot behavior. For pruning, verify identity is rechecked after every rename and that failure paths neither delete a replacement nor lose the examined inode.

<!-- openwiki:generated -->

## Files

- `src/session/lineage.ts`
- `src/session/pairs.ts`
- `src/session/paths.ts`
- `src/session/proc-identity.ts`
- `src/session/prune-stranded.ts`
- `src/session/reap.ts`
- `src/session/receipt-register.ts`
- `src/session/reset-inventory.ts`
- `src/session/reset-journal.ts`
- `src/session/reset-lock.ts`
