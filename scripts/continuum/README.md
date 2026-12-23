# Graph Phase Continuum sender

Mirrors Realm graph transitions into the estate Graph Phase Continuum (kernel 1.0.0, phase machine 1.1.0).
Nothing in Realm runs it. The graph event log that `appendEvent` writes is the outbox:

```sh
npm ci && npm run build
node scripts/continuum/send.mjs <state-dir>
```

Each run sends the events after the cursor in `<state-dir>/continuum/cursor.json`. A worktree stops at its first
failed event and the next run retries it, so order is kept; transitions are rewritten, not duplicated, on retry.
Refusals by the kernel machine are reported and skipped. The exit code is 1 when anything failed.

It needs `bendsql`, a python with `nats-py`, the Databend password file and the NATS token; the header of
`send.mjs` and `publish.py` list the environment variables. The password reaches `bendsql` in `BENDSQL_PASSWORD`,
never on its command line.

Each query reaches `bendsql` as one argument, so a worktree whose snapshot history outgrows Linux's 128 KiB
per-argument limit (hundreds of transitions) fails loudly; compact its snapshot before then.
