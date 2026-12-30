# Great Reset

`realm reset` resets ONE session's sandbox to a pristine state behind a clean preservation inventory, with a journal that survives a crash and a rollback to the state before the reset (Realm 20, E18). This change builds the machinery and proves it hermetically. A live reset of any sandbox, and any reset of more than one session, is an owner operation outside this change: nothing here deploys, resets a live sandbox or changes a cap.

## What a reset does

A reset is six steps, in this order:

| Step | Effect |
| --- | --- |
| `stop` | Stops the session's sandbox through the daemon (`down`), and checks that it stopped. |
| `snapshot` | Takes the pre-reset boundary snapshot (phase `reset`, label `<reset id>-pre`) and records it in the checkpoint lineage. The snapshot must hold exactly the content the inventory promised to preserve. |
| `recreate` | Creates a fresh sandbox from the pinned image digest through the daemon (`up`). A sandbox created from any other image refuses the reset: the image is read back from the engine's `ImageDigest` of the recreated container, not from the configuration. |
| `restore` | Only when the fresh sandbox changed the workspace: stops the sandbox, restores the tree from the pre-reset snapshot, starts the sandbox again. A tree that already equals the inventory needs nothing. |
| `verify` | Reads every preserved fact again (below), then issues a new binding receipt through the preflight service and checks it at the seam. |
| `commit` | Appends the `reset` lineage node, issues the reset receipt, publishes the committed journal, and closes the audit pair. |

The stop comes before the snapshot because the checkpoint library refuses to snapshot or restore a running sandbox. The restore comes after the recreate because only the fresh sandbox's start can change the workspace.

## Commands

```text
realm reset plan --session <id> [--json]
realm reset run --session <id> --confirm <inventory digest> [--fence <fencing token>] [--host <id>]
realm reset rollback --session <id> [--fence <fencing token>]
realm reset status [--session <id>]
realm reset verify <receipt file> [--offline]
```

- **`plan`** is read-only. It prints the inventory, its digest, the reset id and the steps, and ends with the exact `run` command. It stops nothing, starts nothing, and writes no file. When the inventory is not clean it prints every finding and exits 1 (`RESET_INVENTORY_DIRTY`).
- **`run`** takes the digest `plan` printed. It recomputes the inventory and refuses (`RESET_REFUSED`) unless the inventory is clean and its digest equals the confirmation, so a plan that went stale cannot run: any preserved fact that changed after the plan, an audit line included, changes the digest, so quiesce the session before planning. A committed reset prints `{"outcome":"committed","resetId":…,"receipt":{…}}` and exits 0. A reset that failed after the stop and was rolled back prints `{"outcome":"rolled-back","code":"RESET_ROLLED_BACK","failure":{"step":…,"code":…}}` and exits 1.
- **Host binding.** The `verify` step issues a binding receipt for the host that drives the session, named by `--host` (default `muse-ssh`, the ids of `realm preflight`). `muse-ssh` is bound by its designated session broker (`realm ssh-session`) answering; every other host by a live `--host` process attached to the session. A fresh `run` probes that before its first effect and is refused `RESET_REFUSED`, with nothing stopped, when it is not live: pass `--host` for a session driven by another host (`--host omp`, `--host claude`, …). `rollback` issues no receipt and takes no `--host`.
- **`rollback`** finishes an unfinished or stuck reset: an unfinished (`running`) reset is rolled back as if its next step had failed, a `rollback-failed` one retries the undo, a `rolled-back` one reports itself. A committed reset is not rolled back, and a session with no journal is refused.
- **Lock and fence.** `run` and `rollback` take the session's exclusive reset lock for the whole run (`<state>/reset-locks/<session id>/.lock`, an owner-proof file lock: a holder that is alive keeps it, only a provably dead one is taken over). A second `run` or a `rollback` that races a running reset is refused `LOCK_CONFLICT` before it stops, starts or restores anything. Under the lock, before the first effect of a run, a resume or a rollback, the session's lease fence is applied: a session with a live lease is reset only under the holder's fencing token (`--fence`), otherwise `LEASE_HELD`, `LEASE_STALE_TOKEN` or `SESSION_FENCED` and nothing changes. The fence is checked once, not between steps: the stop step ends the session's lease with the session.
- **`status`** prints the journals (`{"resets":[…]}`), read-only: one session's with `--session`, otherwise every session's.
- **`verify`** checks a reset receipt file (see "The reset receipt"). It needs no daemon.

`plan`, `run` and `rollback` need the daemon: the reset starts a fresh sandbox, and only the daemon does. The session's workspace comes from the daemon's registry entry, or from the workspace pin a stopped session keeps.

### One session only

Every mutating entry point takes its target through one rule (`parseResetTarget`, `src/core/reset-contract.ts`): exactly one session id, a string in the safe id set. A list, a comma-separated list, a wildcard, an empty string and a set word (`all`, `any`, `every`, `estate`, `fleet`, …) are refused with `RESET_REFUSED`; a repeated `--session` is a usage error; and the target must be the one session whose workspace entry the call carries. A reset of the whole estate therefore has no spelling in this change. It stays an owner operation.

## The preservation inventory

Before anything is destroyed, `plan` and `run` read the inventory (`PreservationInventory`, contract `realm-reset-inventory` version `1.0`):

| Field | What it holds |
| --- | --- |
| `workspace.digest`, `workspace.entries` | The digest of the workspace tree's manifest entries (path, type, mode, size, link target, file sha256), the same content identity a checkpoint records. |
| `workspace.coverage` | `covered` when the newest lineage checkpoint holds exactly this content, `uncovered` when the tree changed since the last snapshot or the lineage is empty. The reset takes its own boundary snapshot first, so uncovered content is captured and never lost. |
| `lineage.records`, `lineage.head`, `lineage.priorReceiptDigest` | The size and head hash of the checkpoint lineage, and the binding receipt digest its newest node carried. |
| `audit.head` | The audit chain head `<seq>:<sha256>`, or `null` when the session has no audit file yet. |
| `policySha256` | The sha256 of the policy file. |
| `image` | The digest-pinned image reference (`name@sha256:digest`) the fresh sandbox must come from. |
| `scratch` | The scratch items the operator marked preserved, each with its sha256, in name order. |
| `digest` | The digest of the inventory itself (canonical JSON, domain-separated sha256): the confirmation value. |

### What a reset does not preserve

The inventory covers the workspace and the records kept outside the sandbox. Everything that lives only inside the sandbox container is destroyed by the recreate and is not restored, by the reset or by a rollback (a rollback starts a fresh sandbox too): the sandbox user's home directory and dotfiles, software installed or changed in the sandbox after the image was built, running processes and services (a desktop session included), and the scratch volume's contents. `plan` prints this as its `not preserved` section (`notPreserved` in `--json`); it is a fixed declaration, not a measurement of the sandbox.

The inventory is **clean** only when every fact could be read and both integrity chains verify. A finding refuses the reset with `RESET_INVENTORY_DIRTY` before anything is stopped, and names a kind and a stable code or reason word, never file content:

- `lineage-unverifiable`: the lineage chain, its graph, a checkpoint manifest against the disk, the audit chain's anchor of the lineage head or the archive of a rotated lineage does not verify (`realm checkpoint verify` names the issue).
- `audit-unverifiable`: the audit chain breaks, its tail is lost, or the file cannot be read.
- `workspace-unreadable`: the workspace cannot be scanned or is no longer the directory it was pinned as. A planted escaping symlink or special file does not make it so: the scan records the link and skips the special file (`docs/checkpoint.md`), and the clean-room staging directory is left out of the workspace digest, so a `verify-clean` between `plan` and `run` does not change it.
- `facts-unreadable` and `image-not-pinned`: the policy file or the configuration cannot be read, or the image is not digest-pinned.
- `scratch-unreadable`: a scratch item cannot be read, has an invalid name or digest, or is listed twice.

After the reset, `verify` reads each of these again. The workspace digest must equal the inventory's; the lineage must verify and still hold the pre-reset snapshot; the policy hash, the image and the preserved scratch must be unchanged; the audit chain must verify and still contain the head the inventory pinned (a rewritten or truncated chain is a break); the sandbox must run; and the new binding receipt must verify at the seam while the binding is live.

## The journal

The journal is one file per session, `<state>/resets/<session id>.json`, published whole after every step (temp file, fsync, rename, directory sync). It holds the inventory the reset was confirmed against, which step is done, the pre-reset snapshot, the recreated image, the digest of the new binding receipt, the audit flags, the failure if any, and the reset receipt once committed. Its state is one of:

- `running`: a reset is in progress or was interrupted.
- `committed`: every step is done.
- `rolled-back`: a step failed and the rollback restored the session. `failure` names the step and the catalogue code.
- `rollback-failed`: a step failed and the rollback itself failed (`rollbackError`). The journal and the pre-reset snapshot are kept; `realm reset rollback` retries.

While any session's journal is `running` or `rollback-failed`, the daemon does not stop itself when a `down` leaves no session: the reset's own stop step is such a `down`, and the steps after it and the rollback need the daemon. After an interrupted reset, `realm down` therefore leaves the daemon running until the reset is resumed or rolled back. A journal that cannot be read does not keep the daemon up.

Each write names the content it replaces by hash, so two runs on one session cannot both advance: the second write is refused (`LOCK_CONFLICT`). A journal is parsed strictly on read, its inventory digest recomputed, and a journal that fails any check is `SCHEMA_INVALID`; it must name the session whose file it was read from. The file proves what the machinery recorded, not who wrote it.

### Resume

A step is journalled `done` only after its effect happened, and every step is idempotent: the stop and the start are idempotent daemon calls, the boundary snapshot is idempotent per (phase, label), the restore runs only while the workspace digest differs, `verify` only reads and issues a receipt, and the lineage `reset` node is found by its label before it is added. A run that finds a `running` journal and the same confirmation continues from the first pending step. A different confirmation is refused (`RESET_REFUSED`) while a reset is unfinished, and `plan` shows the unfinished reset. A terminal journal with the same confirmation reports its outcome and does nothing.

The audit pair (`reset.begin` at admission, `reset.end` at result with `ok`, `RESET_ROLLED_BACK` or `RESET_ROLLBACK_FAILED`; the `ok` line carries the reset receipt's digest as its `sha256`) is written once each, the line first and the journal flag after. A crash between a line and its flag repeats the line on the resume, so the pair is at-least-once; a begin without an end is what the daemon's audit reconciliation marks `AUDIT_OUTCOME_UNKNOWN`.

### Rollback

Any failure of a step at or after the first rolls back: stop what runs now (a sandbox that runs after the stop step is the reset's own fresh one), put the workspace back from the pre-reset snapshot when its digest differs from the inventory, and start the sandbox again if it was running before the reset. A reset that fails before its snapshot step has journalled a snapshot (for example because a writer changed the workspace after the confirmation, which refuses the snapshot step) has changed nothing in the workspace, so its rollback restores nothing, leaves the tree as the writer left it, and only starts the sandbox again. The journal records `rolled-back` with the failed step and code. The lineage keeps the boundary and `restore` nodes it gained, since it only grows. A failure that happens after the lineage `reset` node was written but before the journal committed leaves that node in the lineage; a resume reuses it.

## The reset receipt

A committed reset leaves a receipt (`ResetReceipt`, contract `realm-reset-receipt` version `1.0`) in the journal and on stdout: the reset id, the session, the workspace, the inventory digest, the pre-reset snapshot (checkpoint id and content digest), the lineage `reset` node (id and hash), the digest of the new binding receipt, the image, and the completion time. Like the binding receipt, it is self-verifying: its digest is a domain-separated sha256 over the canonical form of the body, and `verifyResetReceipt` recomputes it and checks the session, the workspace and, when given, the inventory digest. The digest proves that the document is unchanged since it was built, not who built it.

`realm reset verify <receipt file>` therefore does not stop at the digest. It checks the shape and the digest, then looks for the anchor the committing reset wrote: the `reset.end` result line, outcome `ok`, whose `sha256` is the receipt's digest, in the hash-chained audit log of the receipt's session under the configured state directory (`src/audit/receipt-anchor.ts`, the lookup `realm lease verify` and `realm verify-clean --verify` use). The line of a committed reset carries the receipt's digest; the `reset.begin` line and the end line of a reset that did not commit carry the inventory digest. The receipt is accepted (exit 0) only when the chain verifies and holds that line; a hand-written body with a recomputed digest, a receipt of a reset that rolled back, a session with no audit file and a chain that does not verify are each refused (exit 1, the verdict's `reason` is `unanchored:<not-anchored|no-chain|chain-invalid>`). `--offline` skips the chain and prints `"anchor":"skipped"`: it proves only that the body is unchanged. The binding receipt the reset cites is not re-checked here (it expires and is superseded by the reset's own recreate).

`realm reset status` reports the verdict of each committed reset's receipt.

## Errors

| Code | Meaning |
| --- | --- |
| `RESET_INVENTORY_DIRTY` | The inventory is not clean, or a preserved fact changed during the reset. Nothing was reset (or the reset rolled back). |
| `RESET_REFUSED` | The target is not exactly one session, the confirmation does not match, the `--host` binding of a `run` is not live, another reset of the session is unfinished, a rollback has nothing to roll back, or the session has no known workspace. |
| `RESET_ROLLED_BACK` | A step failed after the stop and the session was restored; the journal names the step. |
| `RESET_ROLLBACK_FAILED` | The rollback failed too; its cause code is the catalogue code of the failing operation. |

Every async boundary is bounded (`TOOL_TIMEOUT`): reads 30 s, a stop 150 s, a start 270 s, a snapshot or restore 1020 s, above the daemon's own bounds for the same operations.

## What is proven, and what is not

Proven hermetically (`test/core/reset-contract.test.ts`, `test/session/reset.test.ts`, `test/session/reset-journal.test.ts`, `test/cli/reset.test.ts`), with real workspaces, a real state directory, the real checkpoint library, lineage, audit log and journal, and a fake driver behind the ports:

- `plan` calls nothing that mutates and writes nothing.
- A dirty inventory (a tampered checkpoint manifest, a tampered audit chain, an unpinned image, an unreadable or duplicated scratch item, a hung fact read) is refused with nothing changed.
- A wrong, malformed or stale confirmation is refused before anything is touched.
- A reset leaves the workspace byte-identical, the lineage verifying with a new `reset` node, a new binding receipt issued and accepted, and a reset receipt that verifies.
- A fresh sandbox that scribbles over the workspace is repaired by the restore step.
- A failure injected at each of the six steps rolls back to the pre-reset snapshot with the workspace byte-identical to before, the sandbox running again, and the journal `rolled-back`; a rollback that fails leaves `rollback-failed` and is finished by `realm reset rollback`.
- A crash after each step resumes from the journal without repeating a finished step.
- A list, a wildcard or `all` is refused at every entry point; a reset of one session never touches another session's workspace, lineage, audit file, journal or sandbox.

Not proven:

- No live reset was run. The production ports (the daemon's `down` and `up`, the config and policy facts, the preflight service) are exercised against a scripted stand-in daemon only (one committed `run --host`, one refusal without a live binding); the stop and recreate of a real sandbox through the OpenShell gateway and the compute driver are untested here.
- The production start port reads the recreated container's image digest from the Podman engine (`ImageDigest`). A rootless Podman socket the command can reach is required; a container the engine does not hold, or a report without a digest, fails the step and rolls the reset back.
- Scratch marked preserved is a port. The production port reports none: a session's scratch volume is recreated empty with the sandbox, so scratch is not preserved unless a later change adds a marking mechanism.
- The digest of a plan covers the audit head, so an active session that keeps appending audit lines makes the plan stale; quiesce the session first. A concurrent writer into the workspace is caught by the snapshot check, not prevented.
- The journal and the audit pair are not protected against a process of the same user that can write the state directory.

## Owner-only boundary

Deploying a reset, running one against a live sandbox, changing a cap and any reset of more than one session are owner operations. This change adds none of them: the API takes one session id, a list is refused, and no test or script in this change runs a live reset.
