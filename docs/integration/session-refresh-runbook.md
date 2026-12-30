# Session refresh runbook (policy knob `sessionRefresh`)

How to enable, verify, and roll back the denial-reactive container swap,
and what the 2026-12-06 live attempt found.

## 1. What the knob does

- Policy key `sessionRefresh` in the **host** policy file only
  (`src/core/policy.schema.json`; `"default": "off"`). Absent reads as
  off: behavior is exactly today's (probe failure → bounded reattach or
  terminal error; no refresh call, audit, or metrics).
- `"on"` arms the daemon health-loop dispatch (`src/daemon/sessions.ts`):
  a probe failure whose classifier verdict is `"refresh"`
  (`src/lifecycle/refresh-classify.ts`) swaps the container under the same
  session id through `controller.refresh` (`src/lifecycle/controller.ts`):
  destroy-gone-is-success, record cleared to null, create and start, pinned
  workspace reused (never re-resolved), generation +1, `refresh.begin` /
  `refresh.end` audit pair around the swap.
- The flap guard (U0) is independent of the knob and always on: a Watch
  omission deletes only after `WATCH_DELETE_CONFIRM_POLLS = 3` consecutive
  misses, and a single snapshot omitting more than half of the known
  sandboxes is vetoed and re-polled at once
  (`src/runtime/driver/compute-driver.ts`).

## 1A. Liveness: heartbeat and revive (no knob)

Two health-loop behaviors are always on and have no policy key (liveness
contract, n2-1, `src/daemon/sessions.ts`):

- **Heartbeat.** The loop probes an active session every 10 s. A healthy
  probe writes nothing; every 6 consecutive healthy probes (one minute)
  emit one `health.heartbeat` daemon log line and one heartbeat count in
  the metrics snapshot (`heartbeats`). The line names what the probe
  proves — `transport: "answers"`, `runner: "answers"` — so a session's
  liveness, and the minute it stops, is readable from `daemon.log` alone.
  A failed probe resets the count.
- **Revive.** The bounded reattach runs as a named lifecycle wherever the
  daemon builds a reattach policy: `revive.begin` / `revive.end` audit
  lines (joining on one correlation id) in the session's audit file,
  `revive` counters (`attempts` / `success` / `failures`) in the metrics
  snapshot, and a closing `health.revive` log line. A revive restarts the
  runner against the session's recorded container and never creates or
  replaces a container — the container swap stays refresh's alone, under
  the knob above. Concurrent revives share one flight; while the session
  is in error, tool calls refuse `REALM_NOT_ACTIVE` (retryable), so a
  revive never runs concurrently with an exec. With no reattach policy
  built, a revive runs nothing and records nothing, exactly as reattach
  behaved before the contract.

## 1B. The verified session (no knob)

Under capability-token enforcement the gate keeps one live verified
session per client instance of a (session, host) pair, at most 16 per
pair, the least recently established dropped first
(`src/capability/session.ts`, n2-2). A client that names no instance
shares one record with every other such client of the pair:

- **Establish.** A successful attach records the session: the SHA-256
  fingerprint of the minted token (never the token itself), its kid,
  the host did under rcap2, its issue/expiry seconds and a generation
  counter. Daemon log: `capability.session_established`.
- **Verify.** Every tool check verifies the token as before, then
  consults the record: the token authorises only while its lineage is
  the session's current one. A delegated rcap2 token resolves to its
  chain root's fingerprint, so a delegation shares the root's session.
  A valid token with NO record is refused (fail closed): the record is
  daemon memory, so a daemon restart requires a fresh attach — which
  the daemon client's reconnect performs. Adoption was considered and
  rejected in review: it would resurrect a superseded or closed
  session whose record the restart voided.
- **Rekey.** A client's re-attach supersedes that client's previous
  token at once (log `capability.session_rekeyed`, generation +1); other
  clients keep theirs. The superseded token refuses `POLICY_DENIED` with
  cause `CAPABILITY_SESSION_STALE` for every tool, mutations included,
  and the daemon client re-attaches and resends once. The daemon
  client's renew-margin re-attach is the rekey driver, so a long-lived
  host rotates roughly once per token TTL.
- **Close.** When the daemon destroys a session it closes the records:
  a `capability.session_end` audit line lands in the session's audit
  file and the pair refuses until a fresh attach establishes it again.

## 1C. The tool-call checkpoint chain and async anchor (no knob)

Every admitted tool call leaves a checkpoint record in a hash-chained
ledger (`src/audit/checkpoint-chain.ts`, n2-3), distilled from the
call's admission + result audit pair:

- **Record.** One per completed call, in
  `<stateDir>/ledger/<sessionId>.chain.jsonl`, chained by `seq`/`prev`
  exactly as the audit log is. Its payload (`call`) is the SHA-256 of
  the canonical call facts — tool name, args and the redacted diff: a
  write contributes its path, byte count and content digest (never the
  content), an exec its redacted summary, a read its path and result
  facts, and the non-file tools (status, retry) are metadata-only.
- **Derivation.** The ledger derives from the audit log, which stays
  the durable source: the dispatcher pokes it after each audit line
  and it drains asynchronously, pairing lines by correlation id. The
  first drain backfills the whole log, and a restart rescans with
  dedupe by the result line's audit seq, so a crash loses no record.
  Tool calls never wait on the ledger, and a ledger failure never
  fails a call.
- **Anchor queue.** When the chain head advances, a pending anchor job
  is ensured for the audit prefix the head covers, in
  `<stateDir>/ledger/<sessionId>.anchors.jsonl`. A job carries the
  anchor record (Merkle root over that prefix) and a deterministic
  receipt id, `anc-<sha256(session:lineCount:root)>`; re-ensuring the
  same head is a no-op. A newer head supersedes a still-pending older
  job; an anchored job is history and is never superseded.
- **Publishing.** Off unless the operator names the anchor key for the
  daemon: `REALM_ANCHOR_KEY_FILE` (the same key file, under the same
  rules, as `realm anchor --publish`); `REALM_ANCHOR_RPC_URL` overrides
  the endpoint, whose default is the devnet API. The devnet genesis
  check runs before any send, and only the record is published, never
  audit content. A key that fails to load logs `daemon.anchor-disabled`
  once and the daemon runs unpublished.
- **Failure behaviour.** A failed publish records the attempt, the
  error code and the next due time (5s doubling to a 5-minute cap) and
  the job stays pending; offline simply means pending persists across
  restarts until a publish succeeds. The two ledger files are the
  operator's record: a job's receipt id names it across restarts.

## 2. Enable

1. Edit the host-local policy file (never commit it): the daemon's
   `policy.json` under its state directory → add `"sessionRefresh": "on"`.
2. Rebuild and restart on the new code so the daemon carries the knob:
   `npm run build`, then kill the daemon and `realm up` (ensure respawns
   it). Required env for the realm CLI on this host:
   `REALM_DRIVER_SOCKET`, `REALM_DRIVER_GATEWAY_ENDPOINT`,
   `REALM_DRIVER_GATEWAY_CA`, `REALM_ALLOW_ROOTFUL_PODMAN=1`,
   `REALM_OMP_ENABLED=1` (root login shell already exports these).
3. Confirm: `realm status` shows the daemon alive; the policy the daemon
   loaded carries `sessionRefresh: "on"` (readback via the knob's presence
   in the file the daemon read at start).

## 3. Verify (controlled induction — the honest recipe)

Use a **scratch workspace session**, never a working session:

1. `realm up` in the scratch workspace; record `generation` from
   `<stateDir>/sessions/<sessionId>.json` (absent reads as 0) and
   `sha256sum` the workspace files.
2. Revoke the sandbox identity through the gateway's own path (do not
   kill the container out of band — that tests the unhealthy path, which
   correctly stays `transient`/`hydrate`):
   `openshell sandbox delete realm-<sessionId>`
   (verb reference: `openshell sandbox delete --help`; sandbox names are
   `realm-<sessionId>`).
3. Watch one health tick, then observe ALL of:
   - session back to `active` under the same session id;
   - `generation` exactly prior + 1;
   - audit `refresh.begin` + `refresh.end`/`result/ok` pair for one
     correlation id;
   - workspace files byte-identical (`sha256sum` unchanged);
   - no second container created (one swap, one bump — concurrent
     refreshes share one flight).
4. U0 during the same window: no synchronized multi-session deletion
   cluster — transitions in `requests.log` must stay per-session
   sequential, and no `sandbox_deleted` burst across sessions within one
   second (the 2026-12-06T09:25:24Z signature: three emissions + store
   deletes in one second followed by `unknown_identity` denials).

## 4. Roll back

Set `"sessionRefresh": "off"` (or delete the key) in the host policy file
and restart the daemon as in §2. Legacy behavior is restored exactly: the
dispatch never runs, so no refresh is classified, called, audited, or
counted (pinned by `test/daemon/session-health-refresh.test.ts`, knob-off
case). No workspace or record migration is involved; `generation` stays
where it is and is ignored while the knob is off.

## 5. U6 live-attempt finding (2026-12-06, branch `feat/session-refresh`)

**Live proof was not claimed: it is infeasible on the landed code, for a
precise wiring reason — not for lack of trying.** Trace, all verified
against the built tree:

- The only live caller of `controller.refresh` is the daemon health-loop
  dispatch (`src/daemon/daemon.ts`, refresh closure; `src/daemon/sessions.ts`
  `#dispatchAfterFailure` / `#dispatchThrown`).
- Its inputs come from `refreshInputOfSnapshot` / `refreshInputOfThrown`.
  The snapshot builder marks the gateway as answering ONLY when
  `snapshot.reason` is literally `IDENTITY_DENIED`, and the daemon holds
  no sandbox-listing signal (listing always unknown).
- The production probe (`SessionExecution.probe` →
  `src/runtime/session-execution.ts`, via libpod inspect + `agentos.check()`)
  normalizes every denial before the dispatch sees it: a removed sandbox
  reads as `"unhealthy"` → reason `"probe failed"`; a gateway-refused exec
  (`unknown_identity` / `sandbox-removed` stderr → `REALM_NOT_ACTIVE` with
  the denial cause at the exec layer) is classified by the AgentOS holder
  as `AGENTOS_CRASH_LOOP`, and `controller.enterError` keeps only the code
  as the reason — the cause is dropped there
  (`src/lifecycle/controller.ts`, `enterError`). `controller.probe()` itself
  never throws with the denial cause (its throws are `SCHEMA_INVALID`,
  budget expiry, or causeless port failures).
- Hence every production-shaped failure reaches the classifier as
  `{gatewayAnswers: null/unknown, ...}` and resolves to `"transient"`
  (gateway gate dominates), or to `"hydrate"` for a listed dead runner —
  never to `"refresh"`. Demonstrated against the rebuilt `dist` on
  2026-12-06: `probe failed`, `AGENTOS_CRASH_LOOP`, and `REALM_NOT_ACTIVE`
  snapshots all classify `transient`; only a synthetic
  `REALM_NOT_ACTIVE`+denial-cause throw classifies `refresh`.
- The missing link for a future unit: carry the denial cause (and/or the
  gateway-answers + listing signals) from the probe into the dispatch
  input. Until that lands, turning the knob on changes nothing observable
  live — so the knob was left **OFF** (default), the shared daemon was
  **not** restarted, and no session was induced against.

What stands in for live proof meanwhile (all hermetic, honestly labeled):

- `test/integration/session-refresh-denial-chain.test.ts` (6 pass after the U7 pin):
  gateway stderr literals → `isIdentityDenial` → `REALM_NOT_ACTIVE` with
  the shared cause → `refreshInputOfThrown` → `refresh` verdict; plus the
  fail-safe pins (production-shaped snapshots never `refresh`; listed dead
  runner stays `hydrate`).
- Already landed unit proof of the swap mechanics themselves:
  `test/lifecycle/controller.test.ts` (swap under same session, record
  cleared, container replaced, generation +1, audit pair; knob-off no-op;
  hydrate/transient no-op; concurrent single flight),
  `test/lifecycle/refresh-classify.test.ts` (precedence),
  `test/daemon/session-health-refresh.test.ts` (dispatch on/off, metrics,
  no reattach fallback).
- U0 bounded check 2026-12-06: `daemon.log` holds zero `sandbox_deleted`
  lines and zero identity lines; `requests.log` transitions are
  per-session sequential error→connecting→error cycles (single-session
  crash-loop retries), with no multi-session synchronized deletion
  cluster. That is absence-of-recurrence in the logs, not a proof of the
  guard — stated as such.

## 6. U7 live re-attempt with the denial-cause link closed (2026-12-06, knob ON)

The U6 missing link has since landed (denial cause flows
`enterError` → `denialCause()` / `withDenial()` → `refreshInput` builders
with `gatewayAnswers=true`), so the induction was re-run live with the knob
ON. **Result: still no refresh — and the chain-stop is now one step earlier,
at the probe, not in the fixed plumbing.**

Setup (all verified, times UTC 2026-12-06):

- Rebuilt `dist`, set `"sessionRefresh": "on"` in the host policy file only,
  killed the daemon and respawned it on the new code via `up` (daemon
  `startedAt` 12:08:31Z; `daemon.ts` wires `policy.sessionRefresh` into the
  dispatch, so the dispatch ran with the knob on).
- Scratch workspace `realm-refresh-scratch` (a fresh directory outside the
  repo and outside any user-active workspace), two files, `sha256sum`
  recorded.
- `up` → `active`, session `pdeeceb557458`, session record carries no
  `generation` (reads as 0, never refreshed), container
  `edd00fb66a1617e2370f8adeadc1987cc7301bd4e7b8955955a6749afcfa14d5`.

Induction: `openshell sandbox delete realm-pdeeceb557458` (the gateway's own
DeleteSandbox RPC) → accepted, "cleanup is pending"; container gone from
`podman ps`.

Observed (12:09–12:11Z):

- 12:09:04 `health.probe_failed`, reason `"probe failed"`, session `error`.
  Metrics: `healthProbeFailures [{code: "probe failed", count: 1}]`,
  `refresh {attempts: 0, success: 0, failures: 0}` — the dispatch ran and the
  classifier said `transient`, so `controller.refresh` was never called. No
  `refresh.begin` / `refresh.end` pair; no audit file for the session exists.
- 12:09:14 and 12:09:34 the bounded reattach tried `restart` and hit Podman
  engine refusals (`OPENSHELL_START_FAILED`, i.e. a non-2xx non-409 create
  reply) — inside the gateway's async "cleanup is pending" window after the
  delete. Third attempt failed `SCHEMA_INVALID` (the record's `containerId`
  was already null, and `controller.probe` throws that when there is nothing
  to probe). Session terminal `error`, `generation` still 0, `containerId`
  null.
- 12:13:10 a manual diagnostic `up` in the same scratch workspace reached
  `active` in ~6s with a new container (`a2e7227a…`): the environment was
  healthy, so the reattach failures were the cleanup-race window, not a
  persistent outage. (Manual, therefore not refresh proof; recorded as such.)
- Workspace `sha256sum` identical before induction, during `error`, and
  after — untouched throughout.

Precise chain-stop: `SessionExecution.probe`
(`src/runtime/session-execution.ts`) returns `"unhealthy"` — a value, never
a throw — when libpod inspect finds no container, which short-circuits
before any gateway call, so no denial is ever observed on this path.
`controller.probe` (`src/lifecycle/controller.ts`) maps `"unhealthy"`
straight to `transition("error", "probe failed")`, bypassing `enterError` —
so `lastDenialEpoch` is never set, `denialCause()` is null, and
`refreshInputOfSnapshot` yields `{probeOutcome: "unhealthy",
gatewayAnswers: null, denialCode: null}` → `transient`. The U6 fix is
correct but unreachable here: nothing throws a denial on the deleted-sandbox
path. Pinned hermetically by the last test in
`test/integration/session-refresh-denial-chain.test.ts` (deleted sandbox →
unhealthy → "probe failed" → no denial → transient).

Next link for a future unit (unchanged in kind, moved one step earlier): the
probe itself must surface identity-denial for a gateway-deleted sandbox
(e.g. consult the gateway, or distinguish libpod-unknown from
gateway-denied), or the dispatch needs a listing signal (still always
unknown; `sessions.ts` holds no sandbox-listing source). Until then the knob
changes nothing observable live.

Cleanup after the run: scratch session `down` (container removed), knob
restored to OFF (policy file byte-identical to its pre-run content),
ON-knob daemon stopped; a later `up`/`down` cycle proved the daemon respawns
healthy on the OFF knob, then the scratch was left fully torn down (no
daemon, no containers, empty `sessions/`). Note: the 12:08 restart's startup
maintenance reaped 4 stale containerless session records
(`p30b629b`, `p599767c`, `p87e3ee`, `pc12306457de6`); workspace files are
kept by that path, and any owner of those sessions re-ups normally.

## 7. U8 live re-attempt with the probe gateway-identity link closed (2026-12-06, knob ON)

The U7 missing link has since landed: when libpod reports no such container,
the probe asks the gateway on that failure path only
(`openshell sandbox list --names`; `src/runtime/session-execution.ts`), and a
gateway that no longer lists the sandbox throws the identity-denial class
(`REALM_NOT_ACTIVE` with the shared denial cause), which the controller
records through `enterError` so the landed refresh dispatch admits it. Pinned
hermetically by the new probe-link cases in
`test/integration/session-refresh-denial-chain.test.ts` (9 pass: gone
container the gateway no longer lists throws the denial and reaches
`refresh`; unreadable listing reads as denied; gone container the gateway
still lists stays `unhealthy` and routes `transient`). The induction was
re-run live with the knob ON. **Result: still no refresh — and the
chain-stop moved one layer up, out of the probe into the AgentOS
supervisor.**

Setup (all verified, times UTC 2026-12-06):

- Rebuilt `dist`, set `"sessionRefresh": "on"` in the host policy file only,
  daemon spawned fresh on the new code via the first `up` (startup
  12:44:07Z). Knob-on is established by that ordering — the policy edit
  preceded the spawn and the file was untouched until the restore — since
  the dispatch logs no knob readback line. `metrics` carries the new
  `refresh` counters, proving the new code served the window.
- Scratch workspace (a fresh directory under the policy workspace roots but
  outside the repo and outside any user-active workspace), two files,
  `sha256sum` recorded. Lesson for the recipe: a first `up` attempt outside
  the policy roots is denied (`POLICY_DENIED`) with no session created, so
  the scratch must sit under the policy roots.
- `up` → `active`, session `pfa950ea00e98`, session record carries no
  `generation` (reads as 0, never refreshed), container `fe3e4d82…`
  (recorded in full in the receipt).

Induction: `openshell sandbox delete realm-pfa950ea00e98` (the gateway's own
DeleteSandbox RPC) at ~12:44:49Z → accepted, "cleanup is pending" (server
round trip ~13.8s).

Observed (no manual `up` afterwards; watched to 12:47:33Z):

- 12:44:49Z `active` → `error`, reason `AGENTOS_CRASH_LOOP` — not the probe's
  `"probe failed"`. `health.probe_failed` logged once with that code.
  Metrics: `refresh {attempts: 0, success: 0, failures: 0}` — the dispatch
  ran and the classifier said `transient`, so `controller.refresh` was never
  called. No `refresh.begin` / `refresh.end` pair; no audit file exists for
  the session.
- 12:44:59Z the bounded reattach ran `restart` (`error` → `connecting`) and
  hit a Podman engine refusal (`OPENSHELL_START_FAILED` back to `error`) —
  inside the gateway's async "cleanup is pending" window. Attempts 2 and 3
  (12:45:23Z, 12:45:53Z) failed `SCHEMA_INVALID` with the record's
  `containerId` already null. Terminal `error`, `generation` still 0.
- Gateway sandbox list afterwards empty; no containers; workspace
  `sha256sum` identical before induction, during `error`, and after.

Precise chain-stop: the failure never reached the new probe link because at
the probe tick the container still existed in libpod (the gateway deletes
its identity row first and reaps the container asynchronously), so the probe
took the container-present branch and the liveness check failed instead.
That check fails through the AgentOS supervisor's hold/classify
(`src/runtime/agentos.ts`): it asks whether the gateway and driver answer —
the gateway does answer (it just deleted the sandbox) — and throws
`AGENTOS_CRASH_LOOP` with **no cause**. The identity-denial the exec layer
may have observed is dropped at that classification, one layer above the
landed `enterError` → `denialCause()` link, which therefore stays null, so
the dispatch input carries `{probeOutcome: unknown, gatewayAnswers: null,
denialCode: AGENTOS_CRASH_LOOP-as-catalogue-code}` — and the gateway gate
dominates to `transient` before the denial literal is ever consulted.
Pinned live by the receipt's metric and log lines; the hermetic suite pins
the complementary shape (a denial that reaches the dispatch classifies
`refresh`).

Next link for a future unit (unchanged in shape, moved one layer up): carry
the denial through the supervisor classification (e.g. consult gateway
identity on the check-failure path, or propagate the exec denial cause
through `hold`/`classify`), not just the libpod-absent probe branch. Until
then the knob changes nothing observable live.

Cleanup after the run: scratch session `down` (record gone, no containers),
knob restored to OFF (policy file byte-identical to its pre-run content),
daemon exited with the last `down` (no daemon, empty `sessions/`),
scratch directory removed. Workspace files verified byte-identical
throughout and then removed with the scratch. The compute driver that
predated the window was left untouched.

## Outcome — live proof 2026-12-06 (row-delete induction, refresh ON)

Knob `sessionRefresh: "on"` in the host policy only; daemon rebuilt from
merged main and restarted; scratch workspace up → active, generation
absent (=0). Identity row for the sandbox deleted directly in the
gateway store (container left running — the exact natural failure).
Session stayed active ~5 min, then swapped automatically: generation
0→1, new container id, `refresh.begin` (admission/ok) + `refresh.end`
(result/ok) audit pair, back to active with no manual `up`. Workspace
bytes verified identical before and after. No outage window beyond the
health-tick detection; tool calls during the swap see the ordinary
error-then-active transition, never a stuck session.
