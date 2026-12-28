# Realm's continuum core

`src/continuum/` records units of work as nodes of the estate Graph Phase Continuum (kernel 1.0.0, phase machine
1.1.0): a node's state moves, and every move is appended to a ledger before it counts.

No Realm flow calls it yet. The table under [Flows](#flows) is the plan for that wiring.

## Phase machine

`machine.ts` is pure. Five states, nine events; `landed` is terminal.

| From | Event | To |
|---|---|---|
| `proposed` | `ACTIVATE` | `active` |
| `active` | `GATE` (question) | `gated` |
| `gated` | `GATE_APPROVE` | `active` |
| `gated` | `GATE_REJECT` (reason) | `held`, origin `gated` |
| `active`, `gated` | `HOLD`, `BLOCK` (reason, optional not-before) | `held`, origin recorded |
| `held` | `RESUME` | the recorded origin |
| `held` | `REPROPOSE` | `proposed` |
| `active` | `LAND` (evidence ref) | `landed` |

A hold out of a gate keeps the gate question, `GATE_REJECT` included, as the vendored kernel does (Cosmo's port clears
it on reject). The not-before instant is Realm's addition: until it passes, neither `RESUME` nor `REPROPOSE` leaves the
hold.

## Ledger

`<state dir>/continuum/graphs/<graphId>/ledger.jsonl`, one append-only file per graph (directories `0700`, file `0600`,
synced on every line). A line is either a node (`title`, `owner`) or a transition (`seq`, `from`, `to`, `at`, `event`).
State is replayed from the file, so nothing is lost on restart.

- A write takes the graph's lock (the checkpoint session lock: pid, start time and boot id, taken over only from a dead
  owner), applies the machine to the node's current state and appends. A live holder means `LOCK_CONFLICT`.
- A refused event writes nothing: `REALM_INVALID_TRANSITION`. Malformed input is `SCHEMA_INVALID`.
- A last line with no newline was never committed; it is ignored, then cut off by the next write.
- A complete line that does not replay makes its graph `SCHEMA_INVALID`. Nothing is skipped or rewritten.
- A file where a ledger directory belongs is `SCHEMA_INVALID`, on reads and writes alike.
- After `WRITE_NOT_ATOMIC` the line may or may not be there: read the node before retrying.

## Node API

```ts
const continuum = openContinuum({ stateDir, resolveEvidence });

continuum.propose(graphId, nodeId, { title, owner }); // idempotent for the same title and owner
continuum.activate(graphId, nodeId);
continuum.gate(graphId, nodeId, question);
continuum.approve(graphId, nodeId, note);
continuum.reject(graphId, nodeId, reason);
continuum.hold(graphId, nodeId, { reason, blocked, notBefore });
continuum.resume(graphId, nodeId);
continuum.repropose(graphId, nodeId, note);
await continuum.land(graphId, nodeId, evidenceRef);

continuum.node(graphId, nodeId); // state, gate question, hold reason, origin, not-before, evidence ref, history
continuum.graph(graphId);
continuum.graphs();
```

Ids are `[A-Za-z0-9][A-Za-z0-9_-]{0,127}`.

`resolveEvidence(ref, node)` answers whether the ref names evidence that exists and passes for this node. The caller
supplies it and the ledger never produces evidence: with no resolver, a false answer, or no answer within
`evidenceTimeoutMs` (10 s, `TOOL_TIMEOUT`), the node stays `active`. It also stays when it moved while the evidence was
being checked.

## Flows

| Flow | Graph, node | Gate or hold | Evidence to land |
|---|---|---|---|
| Heal attempts and escalation (`health/heal-governor.ts`, `doctor/heal.ts`) | per session, per failing check | cooldown is a hold with a not-before; an exhausted cap is a block | a passing re-diagnosis |
| Session recovery (`daemon/sessions.ts`, `daemon/reconcile.ts`, `runtime/agentos.ts`) | per session, per recovery | attempts run out: hold until an explicit trigger | the reconcile or revive audit line |
| Crew handoff (`session/crew.ts`) | per crew, per handoff | a rollback is a hold | the handoff receipt |
| Great Reset (`session/reset.ts`) | per session, per reset | a failed step is a hold | the reset receipt anchored in the audit chain |
| Break-glass request and approve | per session, per request | gate on the owner's approval | the grant's audit line |
| Boundary snapshots and clean-room verification | per loop, per phase | a failed verification is a hold | the `verify-clean` receipt |

## Estate mirror

[`scripts/continuum/`](../scripts/continuum/README.md) copies this ledger into the estate ledger and flow. It is run by
an operator and is not part of the daemon.

## Delta-thread reconciliation (v19.0, Phase 121)

`reconcile.ts` is the pure rule that combines the edits several delta threads (worktree-bound sessions) made
against one base text of a file. It never rejects a concurrent edit: disjoint edits all apply; edits whose
ranges overlap (or an insertion strictly inside a replaced span) form one group whose combined span is replaced
by each member's text in arrival order (`seq`, then thread id). An insertion on a span's edge does not join it,
so one on the shared boundary of two replacements lands between them; two insertions at one point both land, in
arrival order, with no notice. Every overlap group spanning more than one thread returns one notice naming its
threads and its span on the base — a same-thread overlap makes none; the ledger record and the live steering
notice are the caller's (the dispatcher write-path row joins the flows table when that wiring lands).

Malformed input is `SCHEMA_INVALID`: an edit whose range lies outside the base, `end < start`, a non-integer
or negative `seq`, an empty or over-long thread id, two edits sharing one `(threadId, seq)` arrival key, more
than 1024 edits, or more than 1,048,576 total edit-text characters.
