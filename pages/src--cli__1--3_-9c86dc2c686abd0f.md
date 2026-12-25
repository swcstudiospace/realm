<!-- openwiki:v1 {"module":"src/cli (1/3)","sourcesHash":"69e562079b4aa41d6647f88a938308324322d6d7f705dbf3061bf35d97f7548a","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/cli/anchor.ts","src/cli/audit.ts","src/cli/break-glass.ts","src/cli/broker.ts","src/cli/checkpoint-lineage.ts","src/cli/checkpoint-rewind.ts","src/cli/checkpoint.ts","src/cli/confinement-verify.ts","src/cli/confinement.ts","src/cli/crew.ts","src/cli/drift.ts","src/cli/events.ts","src/cli/host.ts"]} -->
# src/cli (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part implements `realm` subcommands that parse words, invoke audit, daemon, filesystem, or host-adapter operations, and return structured exit code, stdout, and stderr results.

## Interface

- `src/cli/anchor.ts` exports `AnchorArgs`, `AnchorRunDeps`, `AnchorRunResult`, `parseAnchorArgs`, `runAnchor`, `parseAnchorKeyArgs`, and `runAnchorKey`.
- `src/cli/audit.ts` exports `AuditCommandResult` and `runAuditCommand`, which dispatches internally to verify or proof handling.
- `src/cli/break-glass.ts` exports `BreakGlassCliDeps` and `runBreakGlassCommand`; `src/cli/broker.ts` exports `BrokerCliDeps`, `BROKER_USAGE`, and `runBrokerCommand`; `src/cli/crew.ts` exports `CrewDeps` and `runCrewCommand`.
- `src/cli/checkpoint-lineage.ts` exports `BoundaryArgs`, `LineageArgs`, `ReceiptCheckDeps`, `parseBoundaryArgs`, `parseLineageArgs`, `readReceiptDigest`, `boundaryOutput`, and `runLineageCommand`.
- `src/cli/checkpoint-rewind.ts` exports `RewindArgs`, `parseRewindArgs`, and `rewindCheckpointId`; `src/cli/checkpoint.ts` exports `CHECKPOINT_USAGE`, `PODMAN_PROOF_TIMEOUT_MS`, `CheckpointDeps`, `pinStoppedProject`, and `runCheckpointCommand`, and calls the lineage and rewind modules.
- `src/cli/confinement-verify.ts` exports `PhaseVerifyDeps`, `parsePhaseVerifyArgs`, and `runPhaseVerify`; `src/cli/confinement.ts` exports `runConfinementCommand` and calls the verify module.
- `src/cli/drift.ts` exports `runDriftCommand`; `src/cli/events.ts` exports `runEventsCommand`; `src/cli/host.ts` exports `HostCliDeps` and `runHostCommand`.
- External callers are not shown except through injected dependencies and `CliResult` or `SendControlRequest` types from `src/cli/main.ts`.

## Contracts

- Parsers generally return `undefined` for unknown, repeated, missing-value, or malformed flags; command functions then return exit `2` with usage on stderr.
- `src/cli/anchor.ts` returns exit `0` with one JSON line for dry-run, published, or key output. `AnchorError` becomes exit `1`; other errors are rethrown. Dry-run returns before creating an RPC client or signer.
- `src/cli/audit.ts` uses exit `0` only when every verified file is ok, exit `1` for file, chain, head, or anchor failures, and exit `2` for usage or unresolvable state configuration. Missing, symlink, non-regular, and unreadable audit files are failures.
- `src/cli/checkpoint.ts` returns usage as exit `2`, catalogue refusals as exit `1` with the code on stdout and reason on stderr, and successful operations as exit `0`. Receipt handling occurs before boundary snapshot work, and lease-fence handling occurs before in-process restore or boundary work.
- Daemon-backed commands in `src/cli/break-glass.ts`, `src/cli/broker.ts`, `src/cli/crew.ts`, and `src/cli/confinement.ts` map `RealmError` and socket errors to exit `1`; malformed words map to exit `2`.
- `src/cli/confinement-verify.ts` returns exit `0` only when the computed reason is `accepted`; unreadable receipt files return exit `2`.
- `src/cli/drift.ts` returns exit `1` for absent or unverifiable reports, drifted or unavailable dimensions, and stale reports; `src/cli/events.ts` returns exit `1` only when the spool read throws.
- `src/cli/host.ts` returns exit `2` for usage, exit `1` with a catalogue or host refusal code, and JSON results on exit `0`.

## Connections

- Audit commands depend on `src/audit/anchor.ts`, `src/audit/anchor-key.ts`, `src/audit/chain.ts`, `src/audit/checkpoint-chain.ts`, `src/audit/equivocation.ts`, and `src/session/paths.ts`.
- Daemon commands depend on `src/daemon/channel.ts`, `src/daemon/client.ts`, core error types, and operation-specific core contracts.
- Checkpoint commands depend on session lineage, checkpoint, workspace registry, lease, quota, policy, runtime config, daemon, and Podman-related modules.
- `src/cli/host.ts` depends on host adapters, manifests, presence, capability keyring, policy loading, runtime config, and logging modules.

## Review notes

- Check every parser change against duplicate flags, flag order, missing values, absolute-path checks, identifier checks, and exit `2` handling.
- Check stdout and stderr separately; several commands place machine-readable codes or JSON on stdout while placing reasons on stderr.
- Check state-directory resolution order, especially paths that avoid it, paths that require it, and selector-specific restrictions.
- Check file classification order in audit commands: existence, symlink status, regular-file status, readability, then content verification.
- Check anchor signer and pseudonym branching, genesis-hash passing, memo construction, and JSON fields; some expressions are redacted in the supplied source, so their exact values cannot be reviewed from this source alone.
- Check checkpoint Podman proof, daemon-absence handling, quota refusal advice, lease fencing, receipt verdict recording, and cleanup-warning handling after successful commits.

<!-- openwiki:generated -->

## Files

- `src/cli/anchor.ts`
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
- `src/cli/host.ts`
