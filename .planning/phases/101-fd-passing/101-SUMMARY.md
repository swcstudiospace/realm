# Phase 101 Summary: mediated control channel (byte-proxy broker pivot)

Delivered 2026-12-15 via PR #379 (broker) and PR #381 (absolute agent resolution,
marker-dir grant, settings labelling), on top of #380 (agent bin/state grants).

## Design pivot

The fd-inherited daemon channel spike (PR #376, closed as superseded) would have
handed the confined agent a raw daemon connection. Instead `src/cli/ssh-broker.ts`
is a byte-transparent proxy: the trusted ssh-session broker listens on a
per-session socket and dials the daemon control socket per connection; the
confined agent holds only a Landlock CONNECT grant for the broker path
(ABI >= 5). The broker is the sole dialer; the daemon per-frame capability gate
stays the only protocol check.

Fail-closed posture (suite-verified):

- Absent/untrusted broker socket (root/dir not 0700, socket not 0600, symlink or
  uid mismatch) refuses the session; no daemon-socket fallback on the confined path.
- Broker start failure aborts ssh-session before spawn; admission audit always
  records `broker: true` with `landlockConnect` stating the real profile.
- Broker root: per-user private root only (XDG_RUNTIME_DIR 0700, else HOME leaf,
  else SCHEMA_INVALID). Environment is threaded from the entry edges; the broker
  module reads no process.env. Absolute agent resolution (agent-path.ts) resolves
  bare names through PATH with one wrapper hop; unresolvable refuses.

## Verification

Hermetic: ssh-broker, ssh-session, stdio-host, stdio-host-matrix, E1 and
TEST-HOST-06 muse-ssh suites green; build/lint/check:gates clean; CI Verify
(Node 22.x + 24.x) and Muse Review passed on the merged heads.
Live (2026-12-15, realmdev second account): SSH forced-command session reached
ACTIVE readback, broker started, admission line recorded
`landlockAbi:4, landlockConnect:false, broker:true`, then the launcher refused
closed on this ABI4 kernel (exit 97, agent never executed). See 102-SUMMARY.
