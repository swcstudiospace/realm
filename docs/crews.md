# Loop crews (`realm crew`)

A crew is an ordered set of members, each bound to its **own** sandbox (session), that pass work along a pipeline by
**handoff**. The work moves as a checkpoint, under a fencing token: the holder's workspace is snapshotted, the snapshot
is copied into the next member's workspace, and the next member takes a lease whose token is greater than every token
the crew has issued while the previous holder is fenced. This is Realm 20 Enhancement 13 (SPE-52108, Phase 4). The
contract is `src/core/crew-contract.ts` (id `realm-loop-crew`, version `1.0`); the service is `src/session/crew.ts`.

A crew is a coordination guard, not containment: a process of the same user can still read the state directory and call
the control socket (see "What it does not do").

## Hard limits (v1)

Each is refused before anything changes.

- **No shared mounts.** No two members share a host path: the same directory (also through a link) is the same sandbox
  and is refused `CREW_REFUSED` (cause `SANDBOX_NAME_IN_USE`); a workspace inside another one is refused
  (cause `PATH_ESCAPE`). A member is in at most one active crew. A handoff **copies** a checkpoint into the next
  member's workspace; it never links, bind-mounts or otherwise exposes the source workspace to the target.
- **Inside the cap.** Member sandboxes count against the daemon's one session cap (10). Creating a crew checks, through
  the admission ledger, that every member that is not yet counted would be admitted together with the sandboxes
  already in the cap; if not, the ledger's own capacity refusal (`POLICY_DENIED`, naming the counts) is the answer. The
  check holds no slot: a member holds one when its sandbox exists, as any session does. Nothing changes the cap, and
  `crews.maxMembers` (2 to 10) can only lower a crew.
- **Substrate stays the sole writer of its ledger.** The crew layer only emits Realm events
  (`docs/integration/events.md`) and writes its own records, the audit lines of the sessions involved and the lineage of
  the checkpoint library. Nothing is written into a Substrate path.
- **Off by default.** Crews need the policy key `crews` with `enabled` true (`docs/policy-reference.md`) and the
  `leases` policy in `enforce` mode.

## The crew record

`<state dir>/crews/<crewId>.crew.json` (directory 0700, file 0600, every write atomic, never deleted): the crew id
(`crew-<12 hex>`), the members in pipeline order (`order`, `role`, the `sessionId` derived from the workspace and its
canonical root), the order of the member that **holds** the pipeline, the **fence** (the highest fencing token the crew
has issued), the history of handoff receipts, and `status` (`active` or `dissolved`). A record that cannot be read or
that breaks a rule of the contract (a shared path, a duplicate role, a tampered receipt) is refused, never repaired.

A member's lease holder label is `crew:<crewId>:<role>`. The label is what tells a crew's lease from a driver's own; the
fencing token is what authorises.

## The handoff

`realm crew handoff --crew <id> --token <the holder's fencing token>` hands the pipeline from the holder to the next
member (a linear pipeline: the last member has nobody to hand off to, so the crew is dissolved instead).

1. **Proof, nothing changed yet.** The holder must hold the live lease of its session under the crew's label and
   present its current token. A stale, fenced, expired, foreign or never-issued token is refused (`LEASE_STALE_TOKEN`)
   and **nothing is copied**. Both member sandboxes must be stopped (`LOCK_CONFLICT` otherwise: the checkpoint library
   snapshots and restores only a stopped sandbox), and the next member's lease must not be another driver's live one
   (`LEASE_HELD`). The handoff then extends the holder's lease, so a long copy does not expire it.
2. **Snapshot.** A phase-boundary snapshot of the holder's workspace, through the existing boundary path
   (`takeBoundarySnapshot`, `docs/checkpoint.md`). It is recorded in the holder's lineage graph with **phase = the
   crew id** and **label = the handoff id**.
3. **Copy, restore, verify.** The next member's own workspace is snapshotted the same way (label `<handoff id>-prior`:
   its rollback point), the holder's snapshot is copied into the next member's checkpoint directory
   (`src/session/checkpoint-import.ts`, verified against the source manifest) and restored into its workspace through
   the existing restore path (`restoreRecorded`, which records the adoption and the restore in the next member's
   lineage). The restored tree is then scanned and must equal the snapshot's manifest.
4. **Commit.** Only after the restore verified: the next member's lease is acquired with a token greater than the
   holder's token and the crew's fence (`LeaseStore.acquire`'s `above` floor; per-session tokens stay strictly
   increasing), the crew record is written with the next member as holder and the receipt in its history, and the
   previous holder's lease is **fenced**, so its later writes are refused (`LEASE_STALE_TOKEN` with its token,
   `SESSION_FENCED` without one).

The previous holder stays in charge until the last write lands. A failure at any step undoes the steps already done,
in reverse (the crew record, the new lease, the next member's workspace back to its prior snapshot, the imported
checkpoint) and answers `CREW_HANDOFF_ROLLED_BACK` with the failing code as its cause: the holder still holds its lease
under its own token, the next member's workspace is as it was, and the same handoff can be requested again. If an undo
step itself fails, every other undo step still runs and the answer is `CREW_ROLLBACK_FAILED` (cause: the original
failure); the previous holder is still in charge, and `realm crew status` and `realm lease status` show what needs
attention (`realm crew dissolve` ends the crew). The boundary snapshots a failed attempt took stay in the lineage as
evidence; the imported checkpoint and every work directory are removed.

One handoff of a crew runs at a time (a second is refused `LOCK_CONFLICT`), and the daemon holds the in-process
session locks of both members for its whole run, so no `up` or `down` of a member interleaves with it and a session
never has two holders. A dissolve of a crew whose handoff is running is refused `LOCK_CONFLICT`.

### The receipt

A handoff returns a self-verifying receipt (`HandoffReceipt`): the crew id, the handoff id, the from and to sessions
and roles, the snapshot's checkpoint id, lineage node id and content digest, **both tokens**, the time, and a
domain-separated sha256 over the canonical form of every other field. It proves the body is unchanged since it was
issued, not that Realm issued it (the same idiom as the binding receipt and the reap receipt). `realm crew verify
<receipt file> [--crew <id>] [--handoff <id>]` checks it offline and exits 0 only when it is accepted; a tampered body is
`digest-mismatch`, a receipt of another crew or handoff is refused, a malformed one is `malformed`.

The receipt is also the history entry of the record. The reply of `create` and `handoff` carries the lease **grant** of
the member that now holds the pipeline: its token is that member's credential, so pass it only to that member's
driver. `status` never shows a token.

### Audit and events

One audit pair per handoff in the **holder's** session chain: tool `crew.handoff`, an `admission` line after the proof
and a `result` line (`ok`, or the code the handoff ended on; the `sha256` of a committed handoff's result line is the
receipt digest), both with the handoff id as correlation id. A handoff refused during the proof writes one `result` line
with the refusal code and no admission. `create` and `dissolve` write one `crew.create` / `crew.dissolve` line. Events:
`realm.crew.created`, `realm.crew.handoff.completed`, `realm.crew.handoff.failed` and `realm.crew.dissolved`
(`docs/integration/events.md`); the completed event carries the receipt digest and no token.

## Leases outlive a member's sandbox

A handoff snapshots the workspace while the sandbox is stopped, but a lease normally ends with its session
(`docs/leases.md`). While a crew is active, its members' leases are kept across the member's `realm down` and `realm
up` (`retainsLease`): the holder's token is still the proof at the handoff, and the fenced lease of the previous holder
stays fenced when its sandbox starts again. The window is the lease: the holder's lease must not have expired when the
handoff is requested, so request it within `leases.ttlMs` of the holder's last heartbeat (raise `ttlMs`, up to one
hour, for a crew whose members stop before the handoff). An expired holder lease is refused, never revived. A wedge reap
of a crew member fences its lease and keeps it fenced; `realm crew dissolve` ends it.

## Commands

```
realm crew create --member <role>=<absolute workspace path> --member <role>=<absolute workspace path> [--member ...]
realm crew status [--crew <id>]
realm crew handoff --crew <id> --token <fencing token>
realm crew dissolve --crew <id>
realm crew verify <receipt file> [--crew <id>] [--handoff <id>]
```

`create` takes the members in pipeline order (a role is `[A-Za-z0-9][A-Za-z0-9_-]{0,31}`, unique within the crew), takes
the first member's lease and prints the crew and that lease's grant. `status` prints one crew, or every crew with the
ids of records it could not read. `dissolve` ends every lease the crew holds (a lease under another label is not the
crew's to end), keeps the record, the history and **every snapshot**, and is repeatable; the members are free to join
another crew. All but `verify` need the daemon (`REALM_NOT_ACTIVE` when it is not there). Exit codes: 0 success
(`verify`: accepted), 1 a catalogue refusal (the code on stdout) or a refused receipt, 2 a usage error.

The control method is `crew` (`src/daemon/crew-host.ts`; no selection, a closed key set per op; an ordered method like
`snapshot-boundary`: later frames of its connection wait for its reply). It has no public tool: the tool contract stays at 19.

## Errors

| Code | Meaning |
| --- | --- |
| `CREW_REFUSED` | Refused before anything changed: policy off (cause `POLICY_DENIED`), too many members (`POLICY_DENIED`), a shared path (`PATH_ESCAPE` or `SANDBOX_NAME_IN_USE`), a member in another crew (`SANDBOX_NAME_IN_USE`), an unknown or dissolved crew, or no next member. |
| `CREW_HANDOFF_ROLLED_BACK` | A step failed and everything was undone; the cause is the failing code. The holder is still in charge. |
| `CREW_ROLLBACK_FAILED` | A step failed and an undo also failed; the holder is still in charge, the next member may need attention. |
| `LEASE_STALE_TOKEN`, `SESSION_FENCED`, `LEASE_HELD` | The holder's proof, or the next member's lease, was refused (see `docs/leases.md`). |
| `LOCK_CONFLICT` | A member sandbox is running, a handoff of the crew is already running, or a checkpoint lock is held. |
| `POLICY_DENIED` | The admission ledger's capacity refusal (a crew that does not fit the cap), or a workspace outside the policy roots. |

## What is proven, and what is not

Proven hermetically (`test/session/crew.test.ts`, `crew-store`, `checkpoint-import`, `test/core/crew-contract.test.ts`,
`test/daemon/crew-host.test.ts`, `test/daemon/crew-daemon.test.ts`, `test/cli/crew.test.ts`): a real state directory, real
workspaces, the real checkpoint library, lease store and lineage graph, a fake clock and the fake execution service in
the daemon test (no container). The cases: a handoff moves exactly the snapshot (byte-identical, as a copy), the new
token is greater, the old holder's write is refused afterwards (also through the daemon's fence), the receipt verifies
and a tampered one is refused; a stale, fenced, expired or foreign token copies nothing; a failure injected at the
holder's snapshot, the next member's snapshot, the import, the restore, the verification, the lease acquire, the record
write and the fence each leaves the previous holder in charge with no orphan, and a failing undo is reported; members
that would share a host path, a member in two crews, a crew over the cap, a disabled policy and an unreadable record are
refused; two handoffs of one crew and handoffs of two crews at once never give a session two holders; a dissolve ends the
leases and keeps the snapshots.

Not proven live: no handoff has run between two real rootless sandboxes, with real containers stopped and started
through the OpenShell gateway, and the lease window and the snapshot sizes of a real workload are not measured. A live
run, and any change to the cap, are owner operations. The pipeline is linear (no loops back to an earlier member), the
members' sandboxes are stopped by the operator or the driver (the crew never stops or starts one), and a handoff
between members on different hosts is out of scope.

### A daemon that stops in the middle of a handoff

The crew record and the holder's lease change only in step 4, so a daemon that stops (or a process that is killed) before
then leaves the previous holder in charge. What it may leave behind is the next member's copy: its workspace may already
hold the snapshot, an imported checkpoint directory may remain in its checkpoint directory, and its lease may already be
taken (a retry is refused `LEASE_HELD` until that lease expires, at most `leases.ttlMs`). The handoff has no journal in
v1 (unlike `realm reset`): the audit chain shows an admission line with no result line, which the daemon's reconciliation
marks `AUDIT_OUTCOME_UNKNOWN` at its next start; a retry replaces the next member's workspace wholesale and uses a new
handoff id, and the next member's prior state is the `<handoff id>-prior` snapshot in its lineage (`realm checkpoint
restore`). A handoff that stopped after the record was written but before the previous holder was fenced leaves the
crew holding the next member while the old holder's lease is still live until it expires or the crew is dissolved.

## What it does not do

It does not contain a driver: a process of the same user can read the state directory (the lease and crew records hold
tokens) and call the control socket. It does not mount, link or share a workspace between members. It does not stop,
start or create a sandbox. It does not change the cap. It does not write a Substrate path.
