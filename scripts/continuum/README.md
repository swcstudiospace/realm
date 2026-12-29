# Graph Phase Continuum sender

Mirrors Realm's continuum ledger ([docs/continuum.md](../../docs/continuum.md)) into the estate Graph Phase Continuum
(kernel 1.0.0, phase machine 1.1.0). Nothing in Realm runs it:

```sh
npm ci && npm run build
node scripts/continuum/send.mjs <state-dir>
```

The local ledger is the record and the outbox. Each run sends the transitions after the cursor in
`<state-dir>/continuum/sender/cursor.json`: ledger row, then flow event, then snapshot. A node stops at its first
failure and the next run retries it from there; the exit code is 1 when anything failed.

- Estate ids are `realm-<installation id>-<graphId>` and `<that>/<nodeId>`; the installation id is created once per
  state directory.
- A transition is inserted only when the estate has no row for its node and seq. A different row there fails the node,
  and nothing is rewritten.
- The sender writes no evidence. A `ledger://receipts/<id>` ref must already resolve in `continuum_receipts`; any other
  ref is Realm's own and is copied as it is.

It needs `bendsql`, a python with `nats-py`, the Databend password file and the NATS token; the header of `send.mjs`
and `publish.py` list the environment variables. Statements reach `bendsql` on stdin and the password in
`BENDSQL_PASSWORD`, never on its command line. A `CONTINUUM_DATABEND_HOST` other than `127.0.0.1`, `localhost` or
`::1` is reached over TLS. A `CONTINUUM_NATS_URL` naming any other host must be `tls://` or `wss://`, or nothing is
published.
