# Realm events

Realm 20, E19 (SPE-51416). Realm emits a versioned, typed, redacted event for each lifecycle fact the fabric
(Substrate, Core) needs to see, and appends it to a local spool file that the fabric tails. This page is the
contract: the envelope, the event names and payloads, the delivery rules, the spool, and the compatibility rules
a consumer can rely on.

Realm only emits. It never writes into a Substrate path, it holds no connection to Substrate, and the spool adds
no network egress. Substrate stays the sole writer of its own ledger; a consumer reads Realm's spool and writes
whatever it keeps itself.

## The envelope

One envelope is one JSON object on one line of the spool (`src/events/envelope.ts`).

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | integer | The version of this contract. `1` today. |
| `eventId` | string | `evt_` and 32 hex characters: a digest of `sessionId`, `seq`, `name` and `ts`. Stable if the same envelope is delivered twice, so a consumer dedupes on it. It proves the line is self-consistent, not that it was issued: anyone can recompute it over a forged body. |
| `name` | string | The event name (below). |
| `sessionId` | string | The session the event belongs to, or `daemon` for an event that belongs to no session (the startup reap). Same safe characters as a session id: `[A-Za-z0-9._-]`, at most 128. |
| `seq` | integer | Monotonic per `sessionId`; a scope the spool has not tracked starts above the spool's high-water mark (1 on a fresh spool, see The spool). |
| `correlationId` | string | Joins the event to the audit line or log line of the same flight (a reconcile flight, a budget breach). A fresh id when the event has no audit counterpart. |
| `ts` | string | An ISO 8601 UTC timestamp. For a lifecycle event it is the transition's own time. |
| `payload` | object | The event's facts (below). |

The payload is run through the audit redactor before the envelope is built: a credential-named key is replaced
and a credential-shaped string (a bearer token, a private key block, a cloud key, a GitHub token, a capability
token) is replaced by `[REDACTED]`. A payload that cannot be serialised, or that would take the line past 8 KiB,
is replaced by `{"truncated": true}`: the event is still delivered and the loss is visible.

### Events

| `name` | Emitted when | Payload |
| --- | --- | --- |
| `realm.lifecycle.transition` | The state machine commits a transition. | `from`, `to` (states), `reason` (text), and `recoveredCode` when the first transition after a stale-container recovery. |
| `realm.lifecycle.transition.rejected` | The state machine rejects a transition (`REALM_INVALID_TRANSITION`). Commits nothing. | `from`, `to`, `contractVersion` (the lifecycle contract that rejected it, `src/core/lifecycle-contract.ts`). |
| `realm.binding.receipt.issued` | `realm preflight` issues a binding receipt. Emitted by the CLI process that issued it. `correlationId` is the one of the `binding.issue` audit pair. | `digest`, `checksDigest`, `host`, `issuedAt`, `expiresAt`, `ttlSeconds`. Never the workspace path. |
| `realm.binding.receipt.verified` | A binding receipt is presented at a seam (`realm preflight --verify`, or `realm checkpoint boundary --receipt`) and accepted. Emitted by the CLI process that judged it. `correlationId` is the one of the `binding.verify` audit pair. | `seam` (`verify` or `boundary`), `reason` (`accepted`), `digest` (the presented receipt's digest, or `null` when it did not parse). Never the workspace path or the receipt body. |
| `realm.binding.receipt.refused` | The same presentation, refused. | `seam`, `reason` (the receipt contract's refusal word: `malformed`, `digest-mismatch`, `unauthenticated`, `binding-mismatch`, `binding-superseded`, `not-yet-valid`, `expired`, `binding-not-live`), `digest`. |
| `realm.reap.completed` | The daemon's startup reap finishes (`sessionId` is `daemon`). | `containersRemoved`, `recordsDeleted`, `adopted`, and `reapFailure` (a catalogue code) when the reap failed. Counts only: no container id, no path. |
| `realm.reconcile.completed` | A session reconcile flight ends. `correlationId` is the flight's, the one its `reconcile.begin` and `reconcile.end` audit lines carry. | `outcome` (`success` or `failure`), `attempts`, and `code` (a catalogue code) on failure. A flight does not run, and so emits nothing, while an operation (an `up`, a `down`, a tool call) holds the session lock: that operation reports its own failure, and the daemon logs `reconcile.skipped` with reason `operation-in-flight`. |
| `realm.budget.breach` | A per-sandbox budget (policy key `budgets`, `docs/policy-reference.md`) is crossed. `correlationId` is the one of the budget audit line. | `dimension` (`cpu`, `memoryMb`, `pids`, `diskMb`, `execWallMs`, `writeBytesPerMin`), `level` (`soft` or `hard`), `limit`, `observed`, `unit`. |
| `realm.budget.forecast` | A session's disk footprint, observed by the daemon's disk monitor, trends to `diskMb` within the 15 minute horizon at its observed growth rate, before the limit is crossed. Once per rise. `correlationId` is the one of the audit line (tool `budget.forecast.diskMb`). | `dimension` (`diskMb`), `limit` and `observed` (MiB), `unit`, `ratePerMinute` (MiB a minute), `exhaustsInSeconds`, `horizonSeconds`. |
| `realm.checkpoint.boundary` | A phase-boundary snapshot is reached (`realm checkpoint boundary`), by the daemon that took it or by the CLI process that took it with no daemon; a repeat of the same (phase, label) is emitted too, with `reused: true`. `sessionId` is the session. | `checkpointId`, `nodeId`, `phase`, `label` (when given), `contentDigest`, `receiptDigest` (when a verified binding receipt was named), `lineageSeq`, `lineageHash`, `reused`. |
| `realm.lease.fenced` | The wedge detector fenced a held lease (`docs/leases.md`): its fencing counter advanced and every token the old driver holds is stale. | `holder`, `overdueMs`. No fencing token is emitted. |
| `realm.lease.reaped` | The wedge detector reaped the fenced session. | `holder`, `overdueMs`, `stateBefore`, `digest` (the digest of the reap receipt the audit chain holds), `contractVersion`. |
| `realm.cleanroom.completed` | A `realm verify-clean` call finished (`docs/clean-room.md`). `sessionId` is the bound workspace's session, not the room's one-shot id; `correlationId` is the one of the `verify.clean` audit pair. | `outcome` (`exited`, `timeout`, or `failed` when no receipt was issued), `roomId`, `exitCode` (`null` for a timeout), `durationMs`, `receiptDigest` for a receipt; `code` (a catalogue code) for `failed`. Never the command text. |
| `realm.reset.completed` | A `realm reset run` or `realm reset rollback` ended (`docs/reset.md`), emitted by the CLI process that ran it: committed, rolled back, or stopped in `rollback-failed` (the command then also exits with `RESET_ROLLBACK_FAILED`). A reset interrupted before it ended, or refused before it began, emits nothing; the run or rollback that finishes it does. `correlationId` is the reset id, the one of the `reset.begin` and `reset.end` audit lines. | `resetId`, `outcome` (`committed`, `rolled-back` or `rollback-failed`), `receiptDigest` for a committed reset, `failureStep` and `failureCode` for a reset that failed, `rollbackCode` (the catalogue code the undo failed on) for `rollback-failed`. |
| `realm.crew.created` | `realm crew create` creates a loop crew (`docs/crews.md`). `sessionId` is the crew id; `correlationId` is the crew id. | `crewId`, `members` (`order`, `role`, `sessionId`), `contractVersion`. |
| `realm.crew.handoff.completed` | A crew handoff committed. `sessionId` is the crew id; `correlationId` is the handoff id, the one of the `crew.handoff` audit pair of the previous holder's session. | `crewId`, `handoffId`, `fromSessionId`, `toSessionId`, `fromRole`, `toRole`, `snapshotCheckpointId`, `snapshotDigest`, `receiptDigest` (the digest of the handoff receipt), `contractVersion`. No fencing token is emitted: the tokens stay in the receipt and the crew record. |
| `realm.crew.handoff.failed` | A crew handoff failed after its admission and was undone (or the undo failed). Same scope and correlation id. | `crewId`, `handoffId`, `fromSessionId`, `toSessionId`, `stage`, `code` (the failing catalogue code), `rolledBack` (`false` when an undo step also failed), `contractVersion`. |
| `realm.crew.dissolved` | `realm crew dissolve` ends a crew. | `crewId`, `released` (the sessions whose crew lease was ended), `contractVersion`. |
| `realm.health.heal` | The health monitor's heal attempt for a session ends (`docs/health-slos.md`). `correlationId` is the one of the `health.heal` audit pair. | `outcome` (`ok` or a catalogue code), `healthy`, `verdict`, `burnRate`, `rounds`, `applied`, `remaining` (check and finding ids), `attempt`, `digest` (the heal receipt's, also the `sha256` of the audit result line). |
| `realm.drift.reprovision.proposed` | The drift sentinel observed a drift that a fresh sandbox would cure and proposes it (`docs/env-drift.md`, Reprovision proposals). `sessionId` is the drifted session, or `daemon` for the warm pool; `correlationId` is a fresh id. The drift that grounds it has its own audit line (`drift.detected.<dimension>`, or `drift.detected.pool`). It changes nothing by itself. | `target` (`session` or `pool`), `subjects` (the session id, or the slot ids), `grounds` (the drifted dimensions, or the slot finding reasons `image-changed`, `expired`, `malformed`), `action`, `digest`. |
| `realm.health.escalated` | Repeat heal failure: `maxAttemptsPerWindow` attempts in a row left the session unhealthy, or the cap was reached while it still burns. Emitted once; no further heal runs for the session until its verdict is healthy. `correlationId` is the one of the `health.escalate` audit line. | `reason` (`repeat-failure` or `window-cap`), `verdict`, `burnRate`, `attempts` (in the window). |

A hard breach is also refused with `BUDGET_EXCEEDED`; a soft breach is the event alone.

## Delivery

Delivery is at-most-once, in order per session: an event is appended to the spool once or, when the spool cannot
be written, dropped and counted (never queued and never retried), and a rotation discards the oldest events with no
consumer acknowledgement. The sink assigns `seq` under an owned lock and persists it durably before it appends
the line, so a crash between the two leaves a gap in `seq` and never a repeat. A consumer should:

- treat `(sessionId, seq)` and `eventId` as the same identity and drop a repeat;
- keep one cursor per `sessionId`, the highest `seq` it has processed;
- not assume `seq` is gapless.

An event is emitted after the fact it reports. A consumer that must not miss one reads the spool before rotation
discards it, and reconciles against the audit chain, which every event with an audit counterpart is joined to by its
correlation id or digest: see Failure behaviour.

## The spool

The one built-in sink (`createSpoolSink`, `src/events/spool.ts`) is an append-only JSONL file under the state
directory, and the sink port (`EventSink`, `src/events/sink.ts`) is the seam a different sink would implement.

- `<stateDir>/events/events.jsonl` holds the newest envelopes. When a line would take it past half the spool cap
  (8 MiB by default, so 4 MiB a file) it is renamed to `events.jsonl.1`, replacing it, and a new file starts. At
  most two files exist, so the retained bytes never pass the cap. A consumer that tails the file reopens it when
  the file is replaced.
- `<stateDir>/events/seq.json` is the sequence state, written durably (fsynced, then renamed). It tracks at most 1024
  scopes: a clean room mints a one-shot scope per run, so a new scope past the bound evicts the lowest-`seq` scopes
  (down to 768) and raises the high-water mark (`_floor`) to the highest `seq` evicted. A scope the state does not
  track starts above the mark, so an evicted scope that returns continues above where it stopped, never at a repeat.
  The state is rebuilt from the retained spool when it is missing or unreadable, with the highest retained `seq`
  as the mark. `<stateDir>/events/health.json` is the emitter's record of its own failures, read by `realm doctor`.
- The directory is `0700` and the files are `0600`, opened with `O_NOFOLLOW`. A directory that is a link or a file is
  refused.
- Only the daemon appends in steady state. The `realm preflight` process also appends one line when it issues a
  receipt or judges one (as does `realm checkpoint boundary --receipt`); the two take a short lock file (`.seq.lock`, holding its owner's pid and a nonce) around the sequence
  reservation and the append. A lock not taken within 250 ms drops that event. A lock is taken over only when its
  holder's process is gone and it is older than 2 s, or after 60 s whatever its holder; a holder checks it still owns
  the lock before it persists the reservation, and only the owner removes it, so a stalled holder neither loses a
  live lock nor removes a successor's.

### `realm events tail`

```text
realm events tail [--since <seq>] [--session <id>] [--json]
```

Prints the retained envelopes, oldest first. It reads the files; no daemon is needed and nothing is written.
`--since <seq>` keeps only envelopes whose `seq` is greater than `<seq>`; `seq` is per session, so with several
sessions pass `--session <id>` as well, or the bound applies to each session separately. Without `--json` each
line is `<ts> <session> #<seq> <name> <payload JSON>`; with it each line is the envelope as the spool holds it.
Repeats are removed on `eventId`. A line of a newer schema version, and a line that is not an envelope (a torn tail
after a crash), is skipped and counted on stderr. Exit 0 with what was read (an absent spool is an empty reading),
2 for a usage error or an unresolvable state directory, 1 when the spool cannot be read.

## Failure behaviour

A spool failure never fails a tool call and never blocks the dispatcher beyond the sink's bounded synchronous
write. It is:

- counted: `events.dropped` in `realm metrics` (`events.emitted` counts the deliveries);
- logged: one `events.dropped` warning with the event name and a closed failure category (`dir`, `lock`, `seq`,
  `build`, `write`);
- recorded in `health.json`, which the `disk-quotas` item of `realm doctor` reads: it fails while the last delivery
  failed and none has succeeded since, and warns when the directory or a spool file is readable by other users. A
  healthy or absent spool adds nothing to that item.

## Compatibility rules

1. Adding an event name, or a field to a payload, does not change `schemaVersion`. A consumer ignores a name it does
   not know and a payload field it does not know.
2. Removing or retyping an envelope field, or changing the meaning of a field, bumps `schemaVersion`. A payload
   field that exists is not retyped or removed within a version.
3. A reader of version N skips a line whose `schemaVersion` is greater than N and does not guess. `realm events
   tail` counts such lines on stderr.
4. The set of event names and the shape of each payload are the tables above; a change to a listed payload is a
   change to this page in the same release.
