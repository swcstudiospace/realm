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

Receipt ids are `rcpt-realm-<nodeId>-<seq>` where `nodeId` is `<graph>/<worktree>`, so receipt ids (and refs
`ledger://receipts/<id>`) contain a `/`: consumers must take everything after the prefix as the id, not split on `/`.

Queries reach `bendsql` as a single `--query` argv argument, and `saveSnapshot` persists the full history JSON,
so a long-lived node's snapshot grows without bound until it nears Linux's ~128KiB single-argument limit; the
sender then fails descriptively instead of with a generic argv error. Compact/rotate such a node's snapshot
(or move queries to stdin) before it reaches that ceiling.

Vendored-machine fidelity (kernel 1.0.0 / machine 1.1.0) is pinned by conformance vectors in `mapping.test.mjs`
that drive `phase-state.machine.mjs` directly; there is still no upstream hash check, so re-verify those vectors
against upstream when bumping `PHASE_MACHINE_VERSION`. `xstate` stays a runtime dependency (not dev) because the
sender is run as a standalone `node` script after a production `npm ci --omit=dev`, where devDependencies are absent.
