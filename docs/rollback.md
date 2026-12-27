# Tool-call rollback (`realm rollback`)

Rollback replays one session's tool-call chain in reverse order, restoring file
edits from pre-images captured before each write. The chain (`src/audit/checkpoint-chain.ts`)
orders the replay; the pre-image store (`src/rollback/store.ts`) holds the past.
The audit log never rolls back: every restore travels through the dispatcher as a
new write, so replay writes are chained calls themselves, and the receipt is
audited. Undo of undo works for restores; a file a replay deleted has no
pre-image, so a later replay stops at that delete.

Capture is always on: the dispatcher snapshots the target's bytes before every
admitted workspace write. A file over 8 MiB is recorded as too large and its step
replays as unrestorable. A per-session quota (64 MiB) evicts the oldest captures
first; an evicted step replays as unrestorable with its metadata kept, so the
plan names it instead of hiding it. A session keeps at most 400 captures; the
oldest are removed. A write that creates its file records no
bytes: replay deletes the file instead of restoring it.

## Commands

```
realm rollback --workspace <absolute path> --to <seq>
realm rollback --workspace <absolute path> --to <seq> --yes <digest>
```

Without `--yes`, the command fetches the plan and prints it with its digest;
nothing executes. With `--yes <digest>`, the daemon re-derives the plan, refuses
on digest mismatch, and replays the executable prefix. The digest is the plan's
own hash: the operator echoes back exactly what was printed.

- `--workspace` is an absolute path resolving to the session, as for `realm status`.
- `--to` is a non-negative integer: replay restores the state as of chain seq N
  by replaying every record above N, newest first.
- `--yes` is the 64-hex plan digest from the printed plan.

A usage error changes nothing. It is reported with exit code 2 when a flag is
missing, repeated, unknown, or malformed, or the workspace is relative.

## Output and exit codes

| Exit | Meaning | Output |
| --- | --- | --- |
| 0 | The plan was printed, or the replay finished (fully or stopped). | The plan (steps, blocked step, pending seqs, digest) or the receipt (done, blocked step, pending seqs), one block on stdout. |
| 1 | A refusal, or the daemon is absent. | The catalogue code on stdout, one line. The reason on stderr. |
| 2 | A usage error. | A usage message on stderr. Nothing is written. |

A stopped replay is still exit 0: the receipt is the outcome. `done` lists each
restored step, `blockedAt` names the seq, tool, and reason where the replay
stopped, and `pending` lists the seqs never attempted. Resume is a new explicit
invocation with a fresh plan.

## What replays

| Record | Replay |
| --- | --- |
| `write` over an existing file, pre-image stored | Restore the stored bytes through the dispatcher (policy, locks, credentials, audit, and fresh pre-images apply), conditional on the content the file was verified to hold. |
| `write` that created its file | Delete the file under the workspace guards (canonicalize, credential check, session lock, unlink). An already-absent target counts as done. |
| `write` with no, oversized, evicted, or unreadable pre-image | Unrestorable: the walk stops here. |
| `write` whose correlation id another write in the chain also used | Unrestorable (the pre-image is ambiguous): the walk stops here. |
| A `rollback` call itself (dry run, refusal or execution) | Skipped: its restores and deletes are recorded on their own. |
| A file a replay deleted | No pre-image: the walk stops here. |
| Any other tool (`exec`, `read`, `list`, `status`, `retry`) | No inverse: the walk stops here. |

Before any step changes a file, replay checks that the file still holds what the
audited write produced: the byte count and sha256 of the file, with its path, must
reproduce the `call` digest of that write's chain record. A file that was edited
outside the audit since, recreated after a recorded create, removed, or larger than
the replay cap (8 MiB) is not touched: the replay stops there with `blockedAt` naming
the step, and the later change is kept. The restore write also carries the verified
sha256 as `ifMatchSha256`, so a change between the check and the write refuses it.

Binary pre-images (no lossless UTF-8 round trip) stop the replay at that step:
the write tool is string-shaped and replay must not corrupt bytes it cannot
represent.

Session-record fields need no restore: tool calls mutate no session-record
field. Capability tokens and the audit ledger are never rolled back.

## Refusals

Each refusal is a catalogue code. The retry column is the catalogue's `retryable` value.

| Code | Retry | What it means |
| --- | --- | --- |
| `REALM_NOT_ACTIVE` | yes | No session is admitted for the workspace. |
| `SCHEMA_INVALID` | no | `--to` or `--yes` is malformed, or the selection is not a workspace. |
| `ROLLBACK_REFUSED` | no | The plan cannot run: the chain is broken, the range is empty, the head moved since the plan was printed (digest mismatch), a step in range is unrestorable past the executable prefix rules, or the range exceeds 100 executable steps (narrow `--to`). |
| `TOOL_TIMEOUT` | yes | A replay step ran past its bound. The receipt names what completed before the stop. |

## Limits

- At most 100 executable steps per confirmed replay. A larger range refuses at
  plan time so the operator narrows `--to`.
- One replay step runs at most one dispatcher call under its bound; the execute
  request is bounded at five minutes.
- Pre-image capture never fails the file call: a capture that throws leaves the
  write completed and the step unrestorable.
