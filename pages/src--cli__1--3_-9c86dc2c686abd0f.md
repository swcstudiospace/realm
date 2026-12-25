<!-- openwiki:v1 {"module":"src/cli (1/3)","sourcesHash":"6ede7c35e44c283176924c8f49fb97f0e1f84b3fce758b888859a9e833a7e150","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/cli/anchor.ts","src/cli/argv.ts","src/cli/audit.ts","src/cli/break-glass.ts","src/cli/broker.ts","src/cli/checkpoint-lineage.ts","src/cli/checkpoint-rewind.ts","src/cli/checkpoint.ts","src/cli/confinement-verify.ts","src/cli/confinement.ts","src/cli/crew.ts","src/cli/drift.ts","src/cli/events.ts","src/cli/flags.ts"]} -->
# src/cli (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the `realm` command-line grammar and the handlers for its anchor, audit, checkpoint, confinement and related subcommands, returning exit codes with stdout/stderr text for a caller to print.

## Interface

- `src/cli/argv.ts` exports `CLI_COMMANDS`, `CliCommand`, `USAGE`, `helpResult`, `ParsedArgv`, `isAbsoluteWorkspace` and `parseArgv`, which classify the top-level command and either pass remaining `words` through or parse `--workspace`, `--host`, `--reattach`, `--minimal` and `--dry-run` itself.
- `src/cli/anchor.ts` exports `AnchorArgs`, `AnchorRunDeps`, `AnchorRunResult`, `parseAnchorArgs`, `runAnchor`, `parseAnchorKeyArgs` and `runAnchorKey`.
- `src/cli/audit.ts` exports `AuditCommandResult` and `runAuditCommand`, covering both `verify` and `proof`. `src/cli/events.ts` exports `runEventsCommand`; `src/cli/drift.ts` exports `runDriftCommand`.
- `src/cli/broker.ts` exports `BrokerCliDeps`, `BROKER_USAGE` and `runBrokerCommand`. `src/cli/break-glass.ts` exports `BreakGlassCliDeps` and `runBreakGlassCommand`. `src/cli/crew.ts` exports `CrewDeps` and `runCrewCommand`. `src/cli/confinement.ts` exports `runConfinementCommand`; `src/cli/confinement-verify.ts` exports `PhaseVerifyDeps`, `parsePhaseVerifyArgs` and `runPhaseVerify`.
- `src/cli/checkpoint.ts` exports `CHECKPOINT_USAGE`, `PODMAN_PROOF_TIMEOUT_MS`, `CheckpointDeps`, `pinStoppedProject` and `runCheckpointCommand`. It calls `src/cli/checkpoint-lineage.ts` (`BoundaryArgs`, `LineageArgs`, `parseBoundaryArgs`, `parseLineageArgs`, `ReceiptCheckDeps`, `readReceiptDigest`, `boundaryOutput`, `runLineageCommand`) and `src/cli/checkpoint-rewind.ts` (`RewindArgs`, `parseRewindArgs`, `rewindCheckpointId`).
- `src/cli/flags.ts` exports `flagsOf`, used by `src/cli/break-glass.ts` and `src/cli/crew.ts`. Dispatch by the importer of `CliResult` in `src/cli/main.ts` is not shown in the given source.

## Contracts

- Parsers return `undefined` on unknown, duplicate, missing-valued or malformed flags; handlers map that to exit 2 with a usage string. Validated shapes include `isSessionId` checks, absolute-path checks, positive-integer TTL/fence/seq checks and per-command flag subsets.
- `runAnchor` in `src/cli/anchor.ts` builds the record before deciding to publish; without `--publish` it returns JSON with `mode:"dry-run"`, `record`, `memo` and `memoBytes` and makes no RPC call in that path. With `--publish` it selects `loadAnchorKey` when `keyFile` is set, else the daemon key when one exists, else throws `AnchorError` with `POLICY_DENIED`, then calls `publishAnchor` with `DEVNET_GENESIS_HASH`. `AnchorError` maps to exit 1 with the code on stdout; other errors are rethrown. Missing, non-regular, unreadable or empty audit logs throw `AnchorError` with fixed messages.
- `runAuditCommand` in `src/cli/audit.ts` returns exit 2 for malformed selectors/pins or an unresolvable state directory for `--session`/all-files forms, exit 1 for missing, symlink, non-regular or unreadable files, chain/head/anchor failures, empty target sets, or a proof with no covering record or absent line, and exit 0 only when every checked file passes. Proof output is checked against the record root and line before printing.
- `runBreakGlassCommand` in `src/cli/break-glass.ts` returns exit 2 on a relative `--workspace`, and returns a `POLICY_DENIED` refusal before sending when `approve` runs without a TTY stdin. `runCheckpointCommand` in `src/cli/checkpoint.ts` parses before resolving config; config failure is exit 2, other `RealmError`s are exit 1 with the catalogue code on stdout, and cleanup warnings go to stderr while exit stays 0.

## Connections

Handlers depend on `../audit/anchor.js`, `../audit/anchor-key.js`, `../audit/chain.js` and related audit modules; on `../core/errors.js` and other `../core/*` validators; on `../daemon/channel.js`, `../daemon/client.js` and `../daemon/boundary.js` for control requests; on `../session/*`, `../runtime/*`, `../fs/*`, `../quotas/*`, `../budgets/*`, `../health/*` and `../events/*`; and on Node `node:fs`, `node:path` and `node:buffer`. Several modules receive `send`, socket paths, clocks and file readers through dependency objects rather than reading them directly.

## Review notes

- Check every parser change against duplicate-flag, missing-value, unknown-flag and order variants, and keep exit 2 reserved for those usage shapes.
- Check that stdout/stderr shapes and exit codes in `src/cli/anchor.ts`, `src/cli/audit.ts` and `src/cli/checkpoint.ts` stay aligned: catalogue or anchor codes on stdout, reasons on stderr, warnings not changing a successful exit.
- In `src/cli/checkpoint.ts`, preserve the ordering of config resolution, receipt checking, entry pinning, lease fencing and the stopped-sandbox proof before any library write; a daemon error is not treated as daemon absence except for `DaemonAbsentError` with an in-memory pinned entry.
- In `src/cli/audit.ts` and `src/cli/anchor.ts`, preserve `lstat`-based symlink/non-regular refusal before reading, and the fixed failure messages that do not include filesystem paths.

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
