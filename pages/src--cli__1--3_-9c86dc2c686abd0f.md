<!-- openwiki:v1 {"module":"src/cli (1/3)","sourcesHash":"ef9c0a7c2259424df6f3131932da1210e6623ed787fa3166569f6d263a056ab3","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/cli/anchor.ts","src/cli/argv.ts","src/cli/audit.ts","src/cli/break-glass.ts","src/cli/broker.ts","src/cli/checkpoint-lineage.ts","src/cli/checkpoint-rewind.ts","src/cli/checkpoint.ts","src/cli/confinement-verify.ts","src/cli/confinement.ts","src/cli/crew.ts","src/cli/drift.ts","src/cli/events.ts","src/cli/flags.ts","src/cli/grant-dir.ts"]} -->
# src/cli (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the `realm` command-line subcommands that parse arguments, read local state or call the daemon, and return formatted output with exit codes.

## Interface

`src/cli/argv.ts` exports `CLI_COMMANDS`, `CliCommand`, `USAGE`, `helpResult`, `isAbsoluteWorkspace`, `ParsedArgv`, and `parseArgv`; several commands pass their remaining `words` through unparsed for their own handlers. `src/cli/anchor.ts` exports `AnchorArgs`, `AnchorRunDeps`, `AnchorRunResult`, `parseAnchorArgs`, `runAnchor`, `parseAnchorKeyArgs`, and `runAnchorKey`. `src/cli/audit.ts` exports `AuditCommandResult` and `runAuditCommand`; `src/cli/checkpoint.ts` exports `CHECKPOINT_USAGE`, `PODMAN_PROOF_TIMEOUT_MS`, `CheckpointDeps`, `pinStoppedProject`, and `runCheckpointCommand`; `src/cli/checkpoint-lineage.ts` exports `BoundaryArgs`, `LineageArgs`, `ReceiptCheckDeps`, `parseBoundaryArgs`, `parseLineageArgs`, `readReceiptDigest`, `boundaryOutput`, and `runLineageCommand`; `src/cli/checkpoint-rewind.ts` exports `RewindArgs`, `parseRewindArgs`, and `rewindCheckpointId`. `src/cli/break-glass.ts`, `src/cli/broker.ts`, `src/cli/confinement.ts`, `src/cli/crew.ts`, `src/cli/drift.ts`, `src/cli/events.ts`, and `src/cli/grant-dir.ts` export their dependency types and respectively `runBreakGlassCommand`, `BROKER_USAGE`/`runBrokerCommand`, `runConfinementCommand`, `runCrewCommand`, `runDriftCommand`, `runEventsCommand`, and `runGrantDirCommand`. `src/cli/confinement-verify.ts` exports `PhaseVerifyDeps`, `parsePhaseVerifyArgs`, and `runPhaseVerify`, called by `src/cli/confinement.ts`. `src/cli/flags.ts` exports the shared `flagsOf`, also reimplemented locally in `src/cli/checkpoint-lineage.ts` and `src/cli/grant-dir.ts`. Within the shown sources, `src/cli/checkpoint.ts` calls the lineage, rewind, and receipt helpers; most other handlers are referenced only through `CliResult`/`SendControlRequest` types imported from `src/cli/main.ts`.

## Contracts

Parsers generally return `undefined` for unknown, repeated, missing-valued, or malformed flags, and handlers map that to exit `2` with usage on `stderr`; daemon or catalogue refusals generally map to exit `1`. `src/cli/anchor.ts` requires `--session` with a valid session id, defaults to dry-run JSON output, and only calls `publishAnchor` with `DEVNET_GENESIS_HASH` when `--publish` is set; `AnchorError` produces exit `1` with the code on `stdout`. `src/cli/audit.ts` refuses missing, symlinked, non-regular, or unreadable audit files as exit `1`, requires `--head`/`--anchor` pins to name one file, and self-verifies Merkle proofs before printing them. `src/cli/break-glass.ts` and `src/cli/grant-dir.ts` refuse `approve`/`add`/`revoke` respectively when stdin is not a TTY, returning `POLICY_DENIED` before sending. `src/cli/checkpoint.ts` runs its stopped-sandbox proof before calling the checkpoint library and maps an unfinished proof to `REALM_NOT_ACTIVE`. `src/cli/confinement.ts` returns exit `1` for a derivation with refused or widened grants and for a proof whose verdict is not `PASS`. `src/cli/drift.ts` returns exit `1` when a report is drifted, stale, has an unavailable dimension, or cannot be read as present. Output conventions differ by file: for example `src/cli/grant-dir.ts` puts no code on `stdout` for non-`RealmError` refusals, while `src/cli/broker.ts` and `src/cli/crew.ts` delegate to `refusalResult` in `src/cli/outcome.ts`.

## Connections

Handlers depend on `src/audit/anchor.ts`, `src/audit/anchor-key.ts`, `src/audit/chain.ts`, `src/audit/checkpoint-chain.ts`, and `src/audit/equivocation.ts` for audit and anchoring; on `src/core/errors.ts` and domain modules under `src/core/` for catalogue errors and validation; on `src/daemon/channel.ts` and `src/daemon/client.ts` for control requests, timeouts, and `selectionOf`; and on `src/session/`, `src/runtime/`, `src/health/`, `src/events/`, `src/quotas/`, and `src/budgets/` modules for state, checkpoints, drift, events, and limits. Several handlers import only types from `src/cli/main.ts`.

## Review notes

Check that any new flag updates both the parser and the synopsis in `src/cli/argv.ts` where applicable, preserves at-most-once and unknown-flag rejection, and keeps exit `2` for usage versus exit `1` for refusals. Check workspace and path validation, which is string-based in several files, and TTY gating before any daemon send in `src/cli/break-glass.ts` and `src/cli/grant-dir.ts`. Check that secrets and host paths are not added to output: `src/cli/anchor.ts` prints only the daemon public key, and `src/cli/audit.ts` builds messages from session ids and line numbers. Check duplicated `flagsOf` implementations for divergence, and verify changes to the sandbox proof in `src/cli/checkpoint.ts` against both daemon-present and daemon-absent paths.

<!-- openwiki:generated -->

## Files

- `src/cli/anchor.ts`
- `src/cli/argv.ts`
- `src/cli/audit.ts`
- `src/cli/break-glass.ts`
- `src/cli/broker.ts`
- `src/cli/checkpoint-lineage.ts`
- `src/cli/checkpoint-rewind.ts`
- `src/cli/checkpoint.ts`
- `src/cli/confinement-verify.ts`
- `src/cli/confinement.ts`
- `src/cli/crew.ts`
- `src/cli/drift.ts`
- `src/cli/events.ts`
- `src/cli/flags.ts`
- `src/cli/grant-dir.ts`
