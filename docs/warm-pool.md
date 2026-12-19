# Warm sandbox pool

Realm 20, E7 (SPE-51404). The policy key `warmPool` (`docs/policy-reference.md`) lets the daemon keep up to `size`
warm slots ready, so binding a session claims a slot that is already proven instead of starting from nothing.

## What a warm slot is

A slot is a durable record, `<stateDir>/warm/w<12 hex>.json` (directory 0700, file 0600), that says: the container
platform was probed ready at time T for this digest-pinned image. It holds no workspace, no pin, no path and no token.

The pool deliberately pre-creates no container. The compute driver mounts a sandbox's workspace when it creates the
sandbox: the sandbox name (`realm-<sessionId>`), its scratch volume, its workspace registry entry and its seccomp and
secret material are all keyed by one session id, and the driver has no verb that rebinds a workspace into a container
that already exists (`src/runtime/driver/`). A pre-created sandbox could serve only the one session id it was built for.
The conservative design the driver supports is therefore a cap-counted readiness slot. If the driver gains a rebind
verb, slots can carry containers later without changing the claim contract below.

## The cap

The daemon owns one admission ledger (`AdmissionLedger`, `src/daemon/admission.ts`) whose bound is
`MAX_CONCURRENT_SESSIONS`. Slot ids are counted in that ledger beside the session records, so warm and bound sandboxes
together can never exceed it. The pool fills only while the ledger has free capacity, and re-checks that
synchronously immediately before each write. The cap value is read, never set: `warmPool.size` is bounded by the cap's
current maximum in the schema, and a cap change is an owner decision.

## Claim

`up` for a session that is not yet committed calls `claimFor`. It offers the freshest slot that is inside `maxAgeMs`
and was probed for the current image, and consumes it with an atomic rename of its file. Two concurrent claims never get
the same slot: the second rename finds no file and the claimant moves on to the next slot or binds cold. A claimed
slot hands its cap slot to the claimant's normal bind (the ledger reservation that follows) and its readiness evidence
replaces that one `up`'s platform probe. Everything else is the cold path: the claimant's workspace is bound and pinned
as usual, its handle is built fresh, and its capability token is minted at attach, so nothing from the warm period can
reach it. A failed bind does not return the slot; the background fill replaces it.

## Eviction at the cap

A request for a new session that meets the cap calls the ledger's `evictWarm` hook before the ledger refuses it: a
corrupt or expired slot goes first, then the oldest. Only when no slot is left does the request fail with the existing
capacity refusal (`POLICY_DENIED`, `(N of M sandboxes active)`).

## Replenishment

A background tick (every 15 s, plus one after every claim or eviction) fills the pool to `min(size, free capacity)`.
A failed platform probe is retried up to three times in a row with a growing wait, each under a 10 s bound; then the
run ends and the next tick tries again. Expired slots are rotated out first.

## Restart

At start the daemon adopts what it can trust and reaps what it cannot, before it serves: leftover temp and taken files,
corrupt slots, expired slots, slots for another image, and slots beyond a smaller or disabled `size` are removed; the
rest are kept. A slot holds no container, so a restart cannot strand one.

## Observability

- Request log: `warm.fill`, `warm.fill_failed`, `warm.claim`, `warm.evict` (with the reason), `warm.adopt`,
  `warm.cleanup_failed`.
- Metrics (`realm metrics`, key `warmPool`): `fills`, `fillFailures`, `claims`, `evictions`, `adopted`, `reaped`.
- Audit: each claim and each capacity eviction writes an admission line then a result line (`warm.claim`,
  `warm.evict`, one correlation id) into the claimant session's audit file. A claim or eviction that loses its slot to a
  concurrent consumer ends its pair with `LOCK_CONFLICT`.
- Doctor: the `warm-pool` item (last) warns, never fails, when the pool is off with slot files remaining, empty, or
  carrying expired or unreadable slots.
