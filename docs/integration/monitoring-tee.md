# Monitoring and the TEE-style external view

Phase 93 (V14-TEE). The goal: externally, a sandbox shows only
running / not-running. Everything richer is either same-uid local detail
behind the control socket, or publicly verifiable through devnet anchors
without disclosing content, paths or ids. This note records the contract,
the residuals that userspace naming cannot close, and why the container
naming scrub is documented here rather than implemented (see "Naming
scrub decision").

## External view: `realm status --minimal`

`realm status --minimal` prints exactly one line on stdout:

```json
{"state":"running"}
```

or:

```json
{"state":"not-running"}
```

That is the whole external contract:

- Exactly one key, `state`, with exactly two possible values. No paths,
  session ids, reasons, timestamps, mode words or counts are printed.
- The mapping follows the display mapping in `src/core/status.ts`:
  lifecycle state `active` is `running`; `unbound`, `connecting`,
  `stopping` and `error` are all `not-running`.
- A reply whose snapshot cannot be read falls back to the display label
  (`realm active` is `running`); anything else is `not-running`. The
  minimal view fails closed: it never claims `running` on evidence it
  could not read.
- With no daemon answering, the result is `{"state":"not-running"}`
  with exit code 0 and an empty stderr.
- On a daemon error reply or a thrown failure the stdout line is still
  exactly the minimal JSON (`not-running`), the exit code is 1, and the
  catalogue reason goes to stderr. Health checks should therefore parse
  stdout and treat exit code 1 as an operator-visible failure, not as a
  third state.

`--minimal` is accepted only by `status`, at most once, in any order with
`--workspace <absolute path>`. `--minimal` on `up`, `down` or `metrics`,
a repeated `--workspace` or `--minimal`, and unknown flags are usage
errors (exit 2, nothing on stdout). The default `realm status` output is
unchanged; `--minimal` is an opt-in reduction applied by the CLI after
the daemon reply, so the daemon, the socket protocol and every existing
consumer see no change.

The privacy tests for this contract live in
`test/cli/status-minimal.test.ts`: exact stdout bytes, exact key set,
every non-active state, the display-label fallback, the absent-daemon
and error paths, and the unchanged default output.

## Internal view: the detail path stays local and same-uid

The full status reply (snapshot, display label and reason, policy mode,
`boundRoot`, `sessionId`, startup notice, per-project usage) is unchanged
and remains available only through the internal detail path:

- Default `realm status` and `realm metrics` talk to the daemon over the
  control socket in the state directory (`run/control.sock`): the socket
  directory is mode 0700 and the socket mode 0600, so the detail path is
  reachable only by the same uid, never over a network listener. The
  daemon has no metrics listener and no tool exposes metrics.
- Tool-surface access from host agents goes through the capability-token
  gate (`capabilityTokens.mode`, default `enforce`): a per-host token is
  verified on every tool call and can only narrow what policy grants.
  That gate bounds the agent-facing surface; it does not turn the
  same-uid socket into a multi-uid boundary (a same-uid process that can
  read the token or key file is inside it — see `docs/integration/mcp.md`
  Q10).
- Metrics snapshots are closed-vocabulary counters only, and audit lines
  carry hashes and counts, never file content.

In short: an unconnected external observer gets the two-state line above;
a same-uid local operator gets the full reply from the default command;
neither view is available to a different uid or over the network.

## Public verifiability without disclosure: anchors

Live detail can also be verified publicly without disclosing it, through
the Phase 92 anchor queue:

- Anchor records v3 carry a random 16-hex pseudonym instead of the
  session id (`src/audit/anchor.ts`, `src/audit/anchor-key.ts`). The
  session-id-to-pseudonym mapping exists only in the local, mode-0600
  pseudonym file under the state directory. A v3 memo contains no
  session id, no graph id, no path and no line content — only
  `version`, `pseudonym`, `lineCount`, `rootSha256` and `createdAt`.
- Merkle inclusion proofs over the same lines reveal leaf and sibling
  hashes only, so "call N happened" is provable without disclosing the
  call.
- The privacy tests in `test/cli/status-minimal.test.ts` scan encoded v3
  memos and inclusion proofs for session-id, graph-id, path and content
  substrings; `test/audit/anchor-v3.test.ts` pins the exact v3 record
  and memo shapes.

### Anchor verification runbook (pointer)

Verification is operator-run and offline-capable; the commands and their
limits are recorded in the hardening plan, which is the runbook of
record:

- `docs/integration/hardening-plan.md` section H1 (anchoring interface:
  `realm anchor --session <id>` dry run, `--publish` to send,
  `--rpc <url>` defaulting to devnet) and section H2 (chain verification
  and its limits).
- Checks to run: `realm audit verify` (chain integrity),
  `realm audit verify --session <id> [--anchor <record.json>]`
  (the anchored prefix must still hash to the record root; a pre-chain
  prefix is reported unprotected, not as a break), and
  `realm audit verify --head <seq>:<sha256>` with a head pinned off-host
  (detects tail truncation; without a pinned head or anchor the chain
  alone cannot see truncation or a recomputed chain — see H2).

## Production wiring status: the ten anchor features

The ten Phase 93 anchor kinds (`ANCHOR_JOB_KINDS` in
`src/audit/anchor-digests.ts`) after the completion wiring. "Daemon-keypair
mode" below means `loadDaemonAnchorKey` succeeds at daemon startup (the
daemon keypair created by `realm anchor key --pubkey`): only then does the
daemon entry enable the cadence timer, at `ANCHOR_CADENCE_INTERVAL_MS`
(300,000 ms, five minutes) in `src/daemon/main.ts`, with the pseudonym
resolver it already built. In `REALM_ANCHOR_KEY_FILE` mode a publisher exists
but no pseudonym resolver, so cadence enqueues nothing (fail-closed; a
sessionId-bearing cadence record is never minted) while audit jobs publish
as before. With no key at all, no cadence runs.

| Feature (kind) | Production path today | Status |
| --- | --- | --- |
| Audit segment anchoring (`audit`) | CheckpointLedger segment jobs on the Phase 92 queue; publish when a publisher is configured, otherwise pending locally | Production-live (Phase 92) |
| Heartbeat (`heartbeat`) | Cadence tick in `startAnchorCadence` (seams.ts): audit head seq, hash and pseudonym of each admitted session | Production-live in daemon-keypair mode |
| Head pin (`head-pin`) | Same cadence tick: the pinned head seq and hash | Production-live in daemon-keypair mode |
| Metrics (`metrics`) | Same cadence tick, first admitted session's ledger only, so one tick mints one job | Production-live in daemon-keypair mode |
| Doctor attestation (`doctor`) | Cadence source `doctorChecksOf`, supplied by the daemon entry from one startup `runChecks` run (doctor/checks.ts) mapped to id+status+detail rows in `productionDoctorChecks` (daemon/main.ts): bounded by the doctor items' own probe/hash bounds, computed once at startup before serving. A failure or no rows skips the kind (one `daemon.anchor-doctor-unavailable` warn, no raw text); rows refresh on daemon restart, not per tick | Production-live in daemon-keypair mode |
| Host-boot head (`host-boot`) | Same cadence tick: head hash of the host-boot chain | Production-live in daemon-keypair mode |
| Binary digests (`binary-digests`) | Cadence source `binaryDigestsOf`, supplied by the daemon entry from `hostBinaryDigests` (doctor/checks-host.ts): full sha256 of supervisor, openshell, openshell-gateway and podman, bounded by `HOST_BINARY_HASH_TIMEOUT_MS`, computed once at startup. A missing or unhashable binary is omitted; an empty snapshot skips the kind. Snapshots refresh on daemon restart, not per tick | Production-live in daemon-keypair mode |
| Rollback receipt (`rollback`) | Event-driven, not cadence-polled: a successful daemon `rollback-execute` enqueues `rollbackReceiptDigest` on the session ledger via `enqueueRollbackReceiptDigest` (seams.ts). An enqueue failure logs one warn line and never fails the rollback; without a pseudonym the enqueue is skipped | Production-live |
| Principal batch (`principal-batch`) | Cadence tick default producer in `startAnchorCadence` (seams.ts): scans only audit lines appended since the last tick from an in-memory per-session byte offset held by the cadence closure, initialised to the audit file size at cadence start; bounded to 64 complete lines and 4 MiB of line bytes per tick (`AUDIT_LINE_MAX_BYTES`), an incomplete trailing line left for the next tick. Lines are grouped by stamped `did:key` (lines without a valid did excluded), each principal's segment root is `merkleRoot` over its line bytes (anchor.ts), and `principalBatchDigest` commits to the map; an empty or no-did window enqueues nothing. A supplied `principalBatchOf` overrides the scan. Lines appended before cadence start or while the daemon was down are unattested (the restart gap: offsets are memory-only and re-initialise on restart) | Production-live in daemon-keypair mode |
| Equivocation evidence (`equivocation`) | Cadence tick in `startAnchorCadence` (seams.ts): the shared detector (`detectEquivocationInAuditTail`, src/audit/equivocation.ts) over a bounded tail window (last 64 lines, at most 4 MiB total) of the session audit file each tick, anchored at any `seq-regress`/`prev-mismatch` break in the window, enqueued through `equivocationDigest`; the deterministic cadence receipt dedups a recurring fork across ticks. The offline `realm audit verify` path runs the same detector over the whole file at the reported break. A fork whose two successors are not both in the tail window is invisible to the tick (the accepted limit of the bounded scan); the offline path still sees it | Production-live (event-driven within tick) in daemon-keypair mode; also live offline |

In short: all ten are production-live after this wiring (audit,
heartbeat, head-pin, metrics, host-boot, doctor, binary-digests, rollback,
equivocation, principal-batch), and no Tier B deferral remains (see
"Tier B deferrals: closed" below).
The seam and hook tests are
`test/doctor/host-binaries.test.ts` (binary digests), `test/daemon/main.test.ts`
(cadence enablement and the doctor snapshot), `test/daemon/anchor-cadence.test.ts`
(rollback enqueue, the doctor tick, the equivocation tick and the
principal-batch per-tick window),
`test/audit/equivocation.test.ts` (the shared detector and its bounded tail)
and `test/audit/chain.test.ts` (the equivocation pins through the CLI path).

### Tier B deferrals: closed

Both former Tier B deferrals are resolved; no seam-only cadence source
remains, and no retention design is needed for either.

- **Principal batch (`principalBatchOf`) — resolved.** The cadence tick
  itself is the producer when no supplier is supplied (per-tick window
  semantics, owner HITL 2026-12-11): it scans only the audit lines appended
  since the last tick, from an in-memory per-session byte offset held by the
  cadence closure and initialised to the audit file's size at cadence
  start, bounded to 64 complete lines and 4 MiB of line bytes per tick
  (`AUDIT_LINE_MAX_BYTES`), with an incomplete trailing line left for the
  next tick and any lines past the caps picked up by later ticks. Window
  lines are grouped by stamped `did:key` (lines without a valid did are
  excluded), each principal's segment root is the `merkleRoot` over its
  line bytes (anchor.ts), and `principalBatchDigest` commits to the
  principal-to-root map; an empty or no-did window enqueues nothing. The
  accepted limit is the restart gap: the offsets are memory-only, so lines
  appended before cadence start or while the daemon was down are
  unattested, and a session first seen after cadence start attests only
  from its first sight. A supplied `principalBatchOf` still overrides the
  scan, unchanged in shape for tests.
- **Equivocation (`equivocation`) — resolved.** The shared detector in
  src/audit/equivocation.ts (seq-only grouping, first two distinct line
  hashes, each side carrying its own prev — the semantics the offline
  `realm audit verify` path always had, including its `prev-mismatch` and
  `seq-regress` triggers) now also runs in the cadence tick over a bounded
  tail window of the session audit file: at most 64 lines and 4 MiB per tick,
  anchored at any `seq-regress`/`prev-mismatch` break in the window, so a
  fork is attested within one tick interval of appearing in the tail instead
  of only when an operator runs the offline verifier. The one accepted limit
  is the window itself: both competing successors must be inside the last
  64 lines for the tick to see the fork.

## Residuals (verbatim limits)

The following are residuals, not solved properties. The minimal view and
the pseudonym memos reduce disclosure; they do not claim to close these.

- **/proc same-uid argv.** Any same-uid local observer can read
  `/proc/<pid>/cmdline` for the daemon, the compute driver and the
  OpenShell CLI processes Realm spawns. Live exec argv is kernel-visible
  to that observer: it includes the sandbox name argument
  (`realm-<sessionId>`, see below) and the workload argv of dispatcher
  execs. Userspace naming inside Realm cannot hide a same-uid process's
  own argv from `/proc`; only a host kernel policy such as `hidepid`
  (outside Realm's control and not set by Realm) narrows it. This
  residual is documented, never claimed solved.
- **In-root writes.** A same-uid process (or code running inside the
  workspace root) can write inside the root. Anchoring and the hash
  chain make such writes detectable after the fact; they do not prevent
  them, and the external two-state view says nothing about root content.
- **Host egress.** Host network egress is observable by whoever observes
  the host network: anchor publishing reaches the configured devnet RPC
  endpoint, and the OpenShell gateway/worker traffic crosses the host.
  Pseudonym memos minimise what a published memo discloses, but the
  fact, timing, size and destination of egress remain visible to a host
  network observer. Realm has no off-machine telemetry of its own; the
  anchor publish path is the deliberate exception and is operator-opted
  (`realm anchor --publish`).

## Naming scrub decision: document-only this phase

### What the names contain today

The session sandbox name is `realm-<sessionId>`
(`src/runtime/openshell.ts`, `realmSandboxName`), restated in
`src/session/paths.ts` (`sandboxNameOfSession`). For workspace sessions
the session id is `p` plus the first 12 hex characters of
`sha256(canonicalPath)` (`sessionIdOfWorkspace`), so the container name
never contains path text. It is still linkable: the hash is unsalted and
fast, so any observer who can guess candidate paths can compute the name
and match it. The 19-character gateway sandbox-name limit
(`GATEWAY_SANDBOX_NAME_MAX_LENGTH`) also binds any replacement: the
example shape `realm-sandbox-<8 hex>` is 22 characters and exceeds it.

### Why the name is not scrubbed here

The name is not cosmetic. Code parses the session id back out of it, in
ways a rename would break silently:

- `src/runtime/openshell.ts` — `sessionOfRealmSandbox` slices the
  `realm-` prefix and validates the remainder as a session id. A hashed
  suffix such as `sandbox-<8hex>` still passes the session-id pattern,
  so a naive rename would make this return a plausible-looking but wrong
  session id instead of failing.
- `src/runtime/driver/registry-rebuild.ts` — on driver restart the
  registry is rebuilt by adopting surviving sandboxes; the session id is
  recovered from the sandbox name and an unparseable name is
  `SCHEMA_INVALID`. This is the identity-recovery path for live
  containers across a driver restart.
- `src/runtime/driver/lifecycle.ts` — session ids derived from sandbox
  names drive the scratch-volume lookup on create/teardown paths.
- `src/runtime/driver/compute-driver-create.ts` — the create path slices
  the prefix to recover the session id.
- `src/runtime/libpod-client.ts` and `src/runtime/session-execution.ts`
  — ownership and session derivation from sandbox names during inspect
  and exec identity checks.
- `src/runtime/driver/compute-driver-state.ts` — `containerNameOf`
  derives the driver container name from the sandbox name (adding the
  prefix when absent), so the container name carries the same identifier.

Other session-bearing names of the same class: the scratch volume name
(`realm-scratch-<sessionId>`, `src/runtime/hardening.ts`), the
`io.realm.session` label on it, the runtime-channel server name
(`sandbox.<sessionId>.openshell.internal`,
`src/runtime/driver/runtime-channel.ts`), and the driver's state/secret
directories keyed by sandbox name under its roots. All are same-uid
filesystem/kernel-visible names.

### Decision

Document-only in this phase. Scrubbing the sandbox name to a
session-free form (for example `realm-<first 8 hex of sha256(sessionId)>`,
which fits the 19-character limit) requires replacing parse-back with a
name-to-session lookup (session records or labels already carried on
volumes/containers), migrating the registry-rebuild adoption path to
accept both legacy and scrubbed names during transition, and doing the
same for the scratch volume, channel server name and driver state
directories. That is a migration of the driver's identity recovery, not
a rename, and it is left as its own scoped change. Until it lands, the
container/sandbox name remains a same-uid-visible, dictionary-linkable
identifier — covered by the /proc residual above, and not claimed
otherwise anywhere in this document.
