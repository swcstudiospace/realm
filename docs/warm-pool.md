# Warm sandbox pool

Realm 20, E7 (SPE-51404). The policy key `warmPool` (`docs/policy-reference.md`) lets the daemon keep up to `size`
cap-counted readiness slots, so the daemon holds recent evidence that the platform probed ready for the pinned image.
Binding still probes the platform on every `up`: a slot is evidence and admission bookkeeping, never a substitute for
the probe. It is a readiness-evidence pool, not a pool of pre-started sandboxes.

## What it does not give you

- No start-latency benefit: a claimed `up` runs the same platform probe as a cold one (FF-K-5), so a stale slot can
  never mask a platform refusal. No container exists before the bind.
- No cold-versus-warm timing: nothing measures a warm bind against a cold one, and the metrics are counters only.
- No fair wait queue at the cap: a request that meets the cap evicts a slot, or is refused at once with the existing
  capacity refusal.
- Each slot occupies one of the daemon's sandbox slots, so a pool trades session capacity for that evidence.
  Leave `size` at 0 unless that trade is wanted.
- A slot's age is wall-clock time read from its file and is validated, not authenticated: a same-user process can write
  a slot file (the record is not signed), and a claimed slot's evidence can be up to `maxAgeMs` plus the 30 s clock
  skew old (see Slot age).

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
slot hands its cap slot to the claimant's normal bind. The claim is made only after the `up`'s platform probe passed
(the probe runs on every bind, FF-K-5), so a refused bind never consumes a slot; its readiness evidence is kept only in
the `warm.claim` audit pair and does not change the bind. A request that meets the cap claims nothing: the ledger's
capacity eviction (below) frees the one slot its reservation needs before the probe. Everything else is the cold path:
the claimant's workspace is bound and pinned as usual, its handle is built fresh, and its capability token is minted at
attach, so nothing from the warm period can reach it. A bind that fails after its claim does not return the slot; the
background fill replaces it.

## Eviction at the cap

A request for a new session that meets the cap calls the ledger's `evictWarm` hook before the ledger refuses it: a
corrupt or expired slot goes first, then the oldest. Only when no slot is left does the request fail with the existing
capacity refusal (`POLICY_DENIED`, `(N of M sandboxes active)`).

## Replenishment

A background tick (every 15 s, plus one after every claim or eviction) fills the pool to `min(size, free capacity)`.
A failed platform probe is retried up to three times in a row with a growing wait, each under a 10 s bound; then the
run ends and the next tick tries again. Expired slots are rotated out first, and slots beyond `size` are removed
(the freshest `size` are kept); the same size enforcement runs at the start of every claim. Between those runs the
pool can list, and the admission ledger count, more than `size` slots (for example after an extra file appears in
the directory); the excess is trimmed on the next replenishment or claim.

## Slot age

A slot's readiness time is wall-clock milliseconds persisted in its file, so it cannot be monotonic across a daemon
restart. It is validated instead: a slot whose readiness time leads the clock by more than 30 s (a clock stepped
back, or a forged file) is expired and reaped, one within 30 s counts as age 0, and a slot recorded as ready before
it was created is corrupt. A slot cannot stay valid forever by being dated in the future. Because a slot within the
skew is claimed at age 0, the freshness bound of a claimed slot is `maxAgeMs` plus 30 s from its recorded probe time.

## A disabled pool

With `size` 0 and no slot left on disk, the pool claims, evicts and fills nothing, and its claim, eviction and
replenishment tick never read `<stateDir>/warm`. The listing the admission ledger counts reads the directory whatever
the `size`, so a slot file any process writes into the same state directory counts against the session cap, and an
unreadable warm directory fails the admission closed rather than counting nothing. Startup adopt also reads the
directory whatever the `size`, so that slots left over from an earlier configuration are removed at the next start,
and an unreadable warm directory fails the daemon's start with `size` 0. A pool resized to 0 while
the daemon runs keeps listing its remaining slots, so the admission ledger still counts them against the session cap;
the next replenishment tick or claim removes them, and a bound request at the cap evicts one before it is refused.
Whether a disabled pool still holds slots to remove is the daemon process's own record, refreshed by every listing;
a claim or eviction that empties the directory leaves it set until the next listing, which costs one extra read and
never a wrong count.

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
