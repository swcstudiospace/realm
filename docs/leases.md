# Session leases and fencing (`realm lease`)

One driver at a time acts on a sandbox. A driver takes the session's lease, heartbeats it, and presents the lease's
fencing token on every call that mutates the session. A driver that stops heartbeating while its runner stops
answering is fenced, and its session is reaped by the daemon, with a receipt you can verify. This is Realm 20
Enhancement 5 (SPE-51389). The contract is `src/core/lease-contract.ts` (id `realm-session-lease`, version `1.0`).

The fence is a correctness guard against a stale or duplicate driver, not containment: a process of the same user can
still read the state directory and call the control socket (see "What it does not do").

## The lease

A lease belongs to one session (the session id of the workspace, as for `realm status`). It records the holder, a
fencing token, the ttl, the last heartbeat and the expiry. The token is the number a driver presents:

- It is **strictly increasing per session**. The session's counter is the highest token ever issued; it is persisted in
  the same atomic write as the lease it numbers, in `<stateDir>/leases/<sessionId>.lease.json` (directory mode 0700,
  file mode 0600), and the record is never deleted. A token is therefore never issued twice, across releases, expiries,
  fences and daemon restarts.
- `acquire` while another holder's lease is live is refused `LEASE_HELD` (retryable: it frees at expiry or release).
  Of two concurrent acquires exactly one wins. The same holder label acquiring again while live is refused too: the
  label is public (`status` prints it), so the live token is never handed to an acquire, and the holder renews with its
  token. Any other acquire (no lease, an expired lease) issues the next token. A fenced lease is refused `SESSION_FENCED`
  whoever asks, and the record is not touched: the fence is the wedge detector's decision, it ends only with the
  session (the reap, or `realm down`), and an acquire that cleared it would un-fence a session whose reap is pending or
  failed.
- `renew` (the heartbeat) extends the lease to now plus its ttl, but never past the lease's maximum life from its acquire
  (`leases.maxLifeMs`, default four hours): a holder that heartbeats forever, or an acquire no host ever releases, ends at
  the bound (`renew` is then `LEASE_STALE_TOKEN`) and the next acquire takes the session. An expired lease is not revived:
  the holder acquires again and gets a higher token.
- `release` frees the lease at once; the counter stays.
- A lease that is not renewed expires at `lastHeartbeat + ttlMs` and is free for the next driver.
- Expiry and the heartbeat age the wedge detector reads are measured on the monotonic clock (`CLOCK_MONOTONIC`, which
  never steps), not on the wall clock: a heartbeat records the boot id and the monotonic reading beside its wall-clock
  stamps, and a lease is judged at its last heartbeat plus the monotonic time since. A wall-clock step (NTP, a VM
  resume) neither extends a dead driver's lease nor expires a live one. A record without that stamp (written by an
  earlier release) and a lease stamped under another boot are judged on the wall clock, the only time there is for them.
  The monotonic clock does not advance while the host is suspended.

The daemon is the only writer of the state directory, and every store operation is synchronous, so one process cannot
interleave two acquires. A holder id is a bounded label (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`); it names the driver,
and the token is what authorises. Use a distinct holder id per driver instance.

## The fence

Every mutating call the daemon admits for a session is checked before it runs: a `tool` request whose tool needs
`fs.write`, `fs.destructive`, `exec.argv`, `exec.shell` or `realm.heal` capability (writes, edits, exec, run_code,
checkpoint create and restore, rollback, heal, and the git ops that write or reach the network) and the
`rollback-execute` control method, and the control methods `egress-phase` (a switch; reading the phase is not fenced),
`snapshot-boundary` and `verify-clean`, which carry the same optional `fence` member (`realm checkpoint boundary
--fence <token>`, `realm confinement phase --to <phase> --fence <token>`, `realm verify-clean --fence <token>`) and, when
the daemon has a capability gate, an optional capability `token` whose verified principal is written into the call's
`control.<method>` audit line (a token that does not verify is `POLICY_DENIED`). A call that presents no capability token
is the owner's own CLI call and is held by the fence alone: a same-user process that can open the control socket is not
stopped from a session that has no live lease (the socket's user-only directory is the boundary). `verify-clean` is the exception to the
token-less owner call: the fence is checked first, and the clean room's own gate then requires an `exec.argv` token under capability tokens
and limits a caller's rooms in flight (`docs/clean-room.md`). Reads, listings, knowledge lookups, status and retry are
not fenced. A tool frame carries the token as the optional `fence` member (`DaemonClient.call(tool, { fence })`); it is
a positive integer. A `rollback-execute` frame carries it the same way (`DaemonClient.rollbackExecute(toSeq, digest,
{ fence })`, or `realm rollback --workspace <path> --to <seq> --yes <digest> --fence <token>`), so the holder can rewind
a leased session and a stale driver cannot.

`up` and `down` are not fenced. `down` is the documented way out of a stuck session and ends the lease. `up` is the
lifecycle the fence stands on, not a mutation it governs: a held or fenced session must still start, so its state can be
inspected and the recovery paths (expiry, reap, break-glass, a crew handoff) can run. The fence governs what a started
session may change, which is where a second driver's damage would land. Neither `up` nor `crew` is a guarded method of
`src/daemon/control-fence.ts` (`GuardedControlMethod`).

A crew is not fenced either: it spans sessions by construction, so no one session's lease can fence it. Its handoff is
checked against the holder's own lease instead. `realm crew handoff --token` must present the holder's current fencing
token; a stale, fenced, expired, foreign or never-issued one is refused `LEASE_STALE_TOKEN` before anything is copied,
and the commit fences the previous holder's lease (`docs/crews.md`, "The handoff"; `src/session/crew.ts`). The handoff
checks the token through `LeaseStore.check` (`src/session/lease.ts`), whose decision is `decideFence` in
`src/core/lease-contract.ts`: a presented token on a fenced lease is `LEASE_STALE_TOKEN`, not `SESSION_FENCED` (that
code is for a call that presents no token). `test/session/crew.test.ts` asserts each refusal.

| Session state | No `fence` | A `fence` |
| --- | --- | --- |
| Never leased, or lease released or cleared | proceeds | `LEASE_STALE_TOKEN` |
| Held, live | `LEASE_HELD` | proceeds when it is the holder's current token, else `LEASE_STALE_TOKEN` |
| Held, expired | proceeds (nobody holds it) | `LEASE_STALE_TOKEN` |
| Fenced | `SESSION_FENCED` | `LEASE_STALE_TOKEN` |

A refusal runs nothing and writes nothing. It is one audit line (tool `lease.reject`, the code as the outcome, the
attempted tool as `path: tool:<name>`, the call's correlation id, and the verified host, key id and did when the call
presented a capability token), one `tool.result` log line, and one count in the
`leases.rejected` metric. The store that cannot be read, parsed or verified, a lease directory that is not a real
directory at mode 0700, and a write that does not land are all `LEASE_STORE_FAILED` (not retryable): a mutating call is
refused rather than treated as "no lease". The git credential broker answers no credential for a fenced session
(`SESSION_FENCED`) or an unreadable store.

An admitted call is also held to the lease while it runs: an `exec` that waited in the queue asks the fence again before
it starts (a lease taken over or fenced in the meantime refuses it), and its runner deadline is bounded by what the lease
has left (at least one second). Writes, edits and the other synchronous mutations run in the tick that admitted them, so
there is nothing between the check and the commit; the `git` tool checks the lease again before every git subprocess, not
while one runs. A checkpoint create or restore and a heal are likewise checked before they start and then run to completion, so a
takeover never leaves one half applied. A rollback, whether the `rollback` tool or `rollback-execute`, asks again before
each step: after a takeover it replays nothing further, and the receipt's `blockedAt` carries the refusal's reason.

The lease operations are audited too (FF-L-7): each `acquire`, `renew`, `release` and `recover`, refused or done, is one
result line (tool `lease.<op>`, outcome `ok` or the code, `path: holder:<label>`). The holder is the label the caller
declared, not a verified identity.

A session's lease ends with the session: `realm down`, a wedge reap and a fresh admission after a restart clear it
(`LeaseStore.end`), so a new session starts unfenced and the old driver's token stays stale. The one exception is a
member of an active loop crew (`docs/crews.md`): its lease is issued and ended by the crew, and it outlives the
member's own stop and start (`retainsLease`, `src/daemon/lease-service.ts`), because a handoff snapshots the
workspace while the sandbox is stopped. A wedge reap of such a member fences its lease and keeps it fenced until the
crew is dissolved.

## Hosts that take the lease (`leases.hostAcquire`)

With `"leases": { "hostAcquire": true }` the stdio hosts (`realm mcp`, `realm acp`) and the Omp plugin take the lease of their
own session (FF-L-5). The key is absent by default, so an existing install is unchanged: no host acquires anything, and a
policy with leases `off` (or a daemon that predates the key) never makes a host touch a lease. The shared attach
(`src/host/attach.ts`) wraps the client it adopts (`src/host/host-lease.ts`):

- After a successful `up` the host reads the policy cadence (the `lease` status op), acquires under a holder label unique to
  the process and to the attach (`<host id>-<12 random characters>`), and heartbeats every `heartbeatMs`.
- Omp runs the plugin again in each subagent of a process. Those registrations share the session's one lease (one
  holder label, one token), and it is released when the last one ends.
- It presents the fencing token on every call (the `fence` member of a tool frame and of `rollback-execute`), so mutating
  calls run under the lease and a stale duplicate host is refused.
- A call refused `LEASE_STALE_TOKEN` (the lease expired, reached `maxLifeMs`, or the session was recreated) makes the host
  drop the token, acquire again and replay that call once; a refused call ran nothing, so the replay doubles no effect.
  `maxLifeMs` still bounds every lease: at it the host simply takes a new one.
- **Held by another driver (`LEASE_HELD`) or fenced (`SESSION_FENCED`): the host fails closed and stays attached read-only.**
  It presents no token, so the daemon refuses its mutating calls (`LEASE_HELD`, retryable, or `SESSION_FENCED`) while reads,
  listings, knowledge lookups and status keep working. It says so once on stderr (never stdout), asks again about once per
  `ttlMs`, and takes the lease as soon as it frees. It never forces a lease.
- At shutdown (stdin end, a signal, the end of the last Omp registration on the session) it releases the lease within
  two seconds; one it cannot release expires at `ttlMs`.

## Commands

```
realm lease status --workspace <absolute path>
realm lease acquire --holder <id> --workspace <absolute path>
realm lease renew --holder <id> --token <n> --workspace <absolute path>
realm lease release --holder <id> --token <n> --workspace <absolute path>
realm lease recover --workspace <absolute path>
realm lease verify <receipt file> [--audit-digest <sha256>] [--offline]
```

`status`, `acquire`, `renew` and `release` send the `lease` control request (the session must be running except for
`status`) and print the daemon's reply as one JSON line. `acquire` and `renew` reply with the grant (`token`, `ttlMs`,
`heartbeatMs`, `acquiredAt`, `lastHeartbeatAt`, `expiresAt`); a driver renews every `heartbeatMs`. `recover` is for a
lease record that cannot be read or verified (a truncated or hand-edited file, a file that is not a regular file at mode
0600 owned by the daemon user): it keeps the record aside (`<sessionId>.lease.quarantine-<ms>`, for the operator) and
atomically replaces it (a directory at the record path is moved aside first) with a fresh record with no lease and a counter floor equal to the wall clock in milliseconds (above any counter a record
could hold, so no earlier token is issued again), and replies `{ recovered, counterFloor, quarantinedAs }`; a readable
record is left alone (`recovered: false`), and a lease directory that is not private stays `LEASE_STORE_FAILED`. The record
carries a seal (FF-L-10): a tag over its canonical content, `counter` included, made with the daemon's own key (the Ed25519
anchor keypair that signs binding receipts, `src/session/state-seal.ts`). A record edited without the key (a lowered
counter, a changed holder, a seal copied from another session or removed) is `LEASE_STORE_FAILED`, and `recover` repairs it
as it repairs a truncated file. Records written before the seal
existed are sealed once, at the first daemon start with leases enforced; `<state-dir>/leases/.sealed` records that this
has happened, and an unsealed record found later is refused. The seal is tamper evidence, not a boundary against the daemon's own user: the key file is
mode 0600 and owned by that user like the records, so a process of that user that reads it can seal a record it writes. A
store older than the seal left records with no seal; the daemon seals each readable one once when it starts (trust on
first use), and a record that has no seal after that is refused. `verify` reads the audit chain
(see "The reap receipt").
Exit codes: 0 success (verify: accepted), 1 a catalogue refusal (the code on stdout) or a refused receipt, 2 a usage
error. The `lease` method is a concurrent control method, so a heartbeat never waits behind an `up` or a `down`. It is
not capability-token gated, as `up` and `down` are not.

Status replies (`realm status`, the control `status`, `up` and `down`) gain an additive `lease` member when the mode is
`enforce` and the session has a lease record or a reap receipt: `state` (`free`, `held`, `expired`, `fenced` or
`unreadable`), the holder, the times, the policy cadence and `lastReap`. The fencing token is never reported.

## The wedge detector

The daemon ticks (every `min(heartbeatMs, wedgeAfterMs / 4)`, at least 250 ms) over its live sessions. A session is a
candidate when its lease is `held` and its last heartbeat is older than `wedgeAfterMs`, or it is already fenced and its
reap is pending. For a held candidate the runner is probed under a 10 s bound (`controller.probe`; a session already in
`error` needs no probe; a session still connecting is not judged). A runner that answers leaves the session alone. A
runner that is in error, throws, or does not answer in time makes the session wedged:

1. **Fence.** The counter advances and the lease is marked fenced (`LeaseStore.fence`, idempotent), so the old driver's
   token is stale from this moment.
2. **Reap.** The daemon destroys the session under its session lock through the same `destroyEntry` a `realm down` uses
   (the lifecycle controller's `destroy`, whose transitions the E3 lifecycle contract judges; an illegal transition is still
   `REALM_INVALID_TRANSITION` citing the contract version). There is no second teardown path, and a reap never stops the
   daemon.
3. **Receipt.** The receipt is issued and journalled before the destroy runs: it is written under its own name
   (`<sessionId>.reap-<fencedToken>-<digest>.json`, one file per reap attempt, so an earlier receipt can still be verified and a retry never overwrites the journal an earlier intent line names) and one audit
   line (tool `session.reap.intent`, `sha256` the receipt digest) records the intent, so a crash between the destroy and
   the end of the reap leaves both. A journal that cannot be written stops the attempt before anything is destroyed.
   After the destroy the reap writes the latest receipt beside the lease record (`<sessionId>.reap.json`) and appends
   the anchor line (tool `session.reap`, outcome `ok`, `sha256` the receipt digest) after the destroy line; a failed
   destroy writes that line with the failure code, which anchors nothing. The status reply returns the receipt as
   `lease.lastReap`.

A failed reap is retried on the next tick, at most three attempts per session in one daemon run (`MAX_REAP_ATTEMPTS`);
after that the session stays fenced, one `lease.reap_abandoned` error line is logged, and `realm down` is the way out.
Every step is bounded (probe 10 s, reap the teardown bound plus 30 s). A lease store that cannot be read stops the detector
from acting on that session (`lease.store_unreadable`).

## The reap receipt

The receipt (`ReapReceipt`) names the session, the fenced holder, `previousToken`, `fencedToken`, `lastHeartbeatAt`,
`overdueMs`, `runner: "unresponsive"`, `stateBefore`, `stateAfter: "unbound"`, the lifecycle contract id and version that
judged the transitions, `reapedAt`, and `digest`: a domain-separated sha256 over the canonical JSON of every other field
(keys sorted at every depth), the same style as the binding receipt. `verifyReapReceipt` accepts it only when it is well
formed, its digest recomputes, it names the expected session and, when you give the digest the audit chain line carries,
that digest matches. A tampered body fails the digest; a re-digested body is self-consistent (a digest proves no
issuance) and fails the audit comparison, because the chain line cannot be edited without breaking the chain
(`realm audit verify`).

`realm lease verify` makes that comparison itself: unless `--audit-digest` or `--offline` is given, it verifies the audit
chain of the receipt's session and accepts only a receipt whose digest a `session.reap` result line (outcome `ok`) carries
(`src/audit/receipt-anchor.ts`); a forged body that was re-digested is refused with `unanchored:not-anchored`. The
`verify-clean --verify` check of a clean-room receipt does the same with its `verify.clean` result line. `--offline` skips
the chain and says so (`anchor: skipped`) for a verifier that cannot reach it. The reset receipt has no CLI verifier.

```
realm lease verify <stateDir>/leases/<sessionId>.reap-<fenced token>-<receipt digest>.json
```

## Observability

- Logger events: `lease.acquired`, `lease.released`, `lease.renewed` (debug), `lease.rejected`, `lease.refused`,
  `lease.fenced`, `lease.reaped`, `lease.reap_failed`, `lease.fence_failed`, `lease.reap_abandoned`,
  `lease.probe_failed`, `lease.store_unreadable`, `lease.end_failed`, `lease.audit_failed`, `lease.reap_audit_failed`,
  `lease.reap_journal_failed`, `lease.recovered`, `lease.receipt_unwritten`, `lease.tick_failed`.
- Metrics (`realm metrics`, additive `leases` member): `acquired`, `renewed`, `released`, `rejected`, `fenced`,
  `reaped`, `reapFailures`. The `lease` control method also appears in `controlRequests`.
- `realm doctor` item `session-leases` (last): a pass when there are no records or only live ones; a warn for overdue or
  fenced sessions (the detector reaps them while the daemon runs); a fail for an unreadable record or a lease directory
  that is not a private real directory. Counts only; no ids, holders, tokens or paths. `realm heal` has no repair for it:
  an overdue lease is the detector's, and a record carries the fencing counter, so the only repair of an unreadable record is
  the owner's `realm lease recover`.

## What it does not do

- No host plugin acquires a lease unless the policy asks it to (`leases.hostAcquire`, below): by default a driver that wants
  fencing calls `lease acquire`, heartbeats, and sends `fence` with its calls. A session that is never leased behaves as
  before. Because a stray `lease acquire` followed by a renew loop would lock every standard host out of mutating calls, a
  lease ends at its maximum life (`maxLifeMs`) however it is renewed, and `realm down` ends it at once.
- The fencing token is not a secret. A process of the same user that can read the state directory or call the control
  socket can read the lease record or acquire after expiry. The fence stops a stale or duplicate driver, not a hostile
  same-user process.
- Leases are per daemon run and per state directory: two daemons on one state directory are refused by the control
  socket's single owner, which is what makes the store's synchronous operations enough.
