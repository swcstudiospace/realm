# Graph Phase Continuum sender

Mirrors Realm graph transitions into the estate Graph Phase Continuum (kernel 1.0.0, phase machine 1.1.0).
Nothing in Realm runs it. The graph event log that `appendEvent` writes is the outbox:

```sh
npm ci && npm run build
node scripts/continuum/send.mjs <state-dir>
```

Each run sends the events after the cursor in `<state-dir>/continuum/cursor.json`. A worktree stops at its first
failed event and the next run retries it, so order is kept; transitions are rewritten, not duplicated, on retry.
Refusals by the kernel machine are reported and retried next run (the cursor is not advanced past them, so a
refusal caused by a stale snapshot cannot silently drop the event). A malformed log line is reported once and
remembered in the cursor, so a corrupt line cannot fail every run forever. The exit code is 1 when anything failed
or was refused (a refused event is left unprocessed with the cursor not advanced, so 0 means the log is drained).

Crash windows are ordered record -> publish -> snapshot; a crash after publish but before the snapshot replays
by re-driving with the same `Nats-Msg-Id` (`<nodeId>:<seq>`). JetStream dedups that id only within its duplicate
window, so a retry after the window can duplicate the message: consumers must dedup on `(node_id, seq)`.

It needs `bendsql`, a python with `nats-py`, the Databend password file and the NATS token; the header of
`send.mjs` and `publish.py` list the environment variables. The password reaches `bendsql` in `BENDSQL_DSN`,
never on its command line.
