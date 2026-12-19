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
  Of two concurrent acquires exactly one wins. The same holder acquiring again while live renews and keeps its token.
  Any other acquire (no lease, an expired lease) issues the next token. A fenced lease is refused `SESSION_FENCED`
  whoever asks, and the record is not touched: the fence is the wedge detector's decision, it ends only with the
  session (the reap, or `realm down`), and an acquire that cleared it would un-fence a session whose reap is pending or
  failed.
- `renew` (the heartbeat) extends the lease to now plus its ttl. An expired lease is not revived: the holder acquires
  again and gets a higher token.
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
`rollback-execute` control method. Reads, listings, knowledge lookups, status and retry are not fenced. A tool frame
carries the token as the optional `fence` member (`DaemonClient.call(tool, { fence })`); it is a positive integer. A
`rollback-execute` frame carries it the same way (`DaemonClient.rollbackExecute(toSeq, digest, { fence })`, or
`realm rollback --workspace <path> --to <seq> --yes <digest> --fence <token>`), so the holder can rewind a leased
session and a stale driver cannot.

| Session state | No `fence` | A `fence` |
| --- | --- | --- |
| Never leased, or lease released or cleared | proceeds | `LEASE_STALE_TOKEN` |
| Held, live | `LEASE_HELD` | proceeds when it is the holder's current token, else `LEASE_STALE_TOKEN` |
| Held, expired | proceeds (nobody holds it) | `LEASE_STALE_TOKEN` |
| Fenced | `SESSION_FENCED` | `LEASE_STALE_TOKEN` |

A refusal runs nothing and writes nothing. It is one audit line (tool `lease.reject`, the code as the outcome, the
attempted tool as `path: tool:<name>`, the call's correlation id), one `tool.result` log line, and one count in the
`leases.rejected` metric. The store that cannot be read, parsed or verified, a lease directory that is not a real
directory at mode 0700, and a write that does not land are all `LEASE_STORE_FAILED` (not retryable): a mutating call is
refused rather than treated as "no lease". The git credential broker answers no credential for a fenced session
(`SESSION_FENCED`) or an unreadable store.

A session's lease ends with the session: `realm down`, a wedge reap and a fresh admission after a restart clear it
(`LeaseStore.end`), so a new session starts unfenced and the old driver's token stays stale. The one exception is a
member of an active loop crew (`docs/crews.md`): its lease is issued and ended by the crew, and it outlives the
member's own stop and start (`retainsLease`, `src/daemon/lease-service.ts`), because a handoff snapshots the
workspace while the sandbox is stopped. A wedge reap of such a member fences its lease and keeps it fenced until the
crew is dissolved.

## Commands

```
realm lease status --workspace <absolute path>
realm lease acquire --holder <id> --workspace <absolute path>
realm lease renew --holder <id> --token <n> --workspace <absolute path>
realm lease release --holder <id> --token <n> --workspace <absolute path>
realm lease verify <receipt file> [--audit-digest <sha256>]
```

`status`, `acquire`, `renew` and `release` send the `lease` control request (the session must be running except for
`status`) and print the daemon's reply as one JSON line. `acquire` and `renew` reply with the grant (`token`, `ttlMs`,
`heartbeatMs`, `acquiredAt`, `lastHeartbeatAt`, `expiresAt`); a driver renews every `heartbeatMs`. `verify` is offline.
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
3. **Receipt.** The reap writes the receipt beside the lease record (`<sessionId>.reap.json`), appends one audit line
   (tool `session.reap`, outcome `ok`, `sha256` the receipt digest) after the destroy line, and the status reply returns
   the receipt as `lease.lastReap`.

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

```
realm lease verify <stateDir>/leases/<sessionId>.reap.json --audit-digest <the sha256 of the session.reap line>
```

## Observability

- Logger events: `lease.acquired`, `lease.released`, `lease.renewed` (debug), `lease.rejected`, `lease.refused`,
  `lease.fenced`, `lease.reaped`, `lease.reap_failed`, `lease.fence_failed`, `lease.reap_abandoned`,
  `lease.probe_failed`, `lease.store_unreadable`, `lease.end_failed`, `lease.audit_failed`, `lease.reap_audit_failed`,
  `lease.receipt_unwritten`, `lease.tick_failed`.
- Metrics (`realm metrics`, additive `leases` member): `acquired`, `renewed`, `released`, `rejected`, `fenced`,
  `reaped`, `reapFailures`. The `lease` control method also appears in `controlRequests`.
- `realm doctor` item `session-leases` (last): a pass when there are no records or only live ones; a warn for overdue or
  fenced sessions (the detector reaps them while the daemon runs); a fail for an unreadable record or a lease directory
  that is not a private real directory. Counts only; no ids, holders, tokens or paths. `realm heal` has no repair for it:
  an overdue lease is the detector's, and a record carries the fencing counter, so no typed seam may rewrite or delete one.

## What it does not do

- No host plugin acquires a lease by itself: a driver that wants fencing calls `lease acquire`, heartbeats, and sends
  `fence` with its calls. A session that is never leased behaves as before.
- The fencing token is not a secret. A process of the same user that can read the state directory or call the control
  socket can read the lease record or acquire after expiry. The fence stops a stale or duplicate driver, not a hostile
  same-user process.
- Leases are per daemon run and per state directory: two daemons on one state directory are refused by the control
  socket's single owner, which is what makes the store's synchronous operations enough.
