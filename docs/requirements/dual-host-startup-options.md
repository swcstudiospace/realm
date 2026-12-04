# Dual-host conditional startup options (n3): gated machine startup on the Omp side

Refs: SPE-42326 (parent, Conditional startup options). Graph: ut-0fecf98e5e, node n3.
Contract base (n1): `docs/requirements/dual-host-requirements.md` — all guarantees below anchor on R1–R7 there; nothing here weakens them.
Settled HITL constants, cited verbatim: q1 `validated session host identity = machine gate`;
q2 `rootless container machine`; q3 `fail-closed-fast on machine-start failure`; q4 `existing trackers`.
Repo commit cited for the no-boot Omp plugin pattern: fd173ef.
Step order mapping to sub-issues (step number in parentheses): step 1 = SPE-42347, step 2 = SPE-42346,
step 3 = SPE-42348, step 4 = SPE-42349, step 5 = SPE-42350, step 6 = SPE-42351.

## Step 1 (SPE-42347): Anchor on n1 guarantees

Any conditional startup design n3 adopts MUST preserve, without exception:

- R1 (n1): the Omp path initializes, attaches and serves with machine code dormant and
  unreferenced — 0 machine latency, 0 machine cost, 0 machine failure modes. The Omp entry's
  static import set excludes machine code; the load-time default is disconnected (fd173ef:
  with the enable variable unset the entry registers nothing; an invalid value fails the load
  with SCHEMA_INVALID).
- R2 (n1): the session MAY use the machine build only when its validated session host identity
  passes the gate at startup; an unvalidated or unlabelled identity never selects it.
- R4/R5 (n1): failure is fail-closed-fast and carries only a catalogue code.
- R6 (n1): every operation carries an explicit per-operation bound.
- R7 (n1): no log, audit or error line carries a token, key or payload; hygiene is
  machine-checkable Given/When/Then with a number, status code or error code.

Acceptance for step 1: every option compared below is scored against R1–R7, and the
recommendation is rejected if it trades any of them away.

## Step 2 (SPE-42346): Explicit trigger signals

A conditional startup design fires only on an explicit, inspectable signal set. The signals a
credible design may use are:

1. The validated session host identity (q1) — a host id present in the closed 22-host table
   (`src/host/types.ts:12-36`) and already verified by the capability gate path
   (`src/capability/gate.ts`), never a raw client-supplied string.
2. An explicit operator opt-in value read once at the Omp edge (`src/omp/extension.ts`), on the
   fd173ef pattern: only `1` turns the feature on, unset or `0` leave it off, any other value
   fails the load with SCHEMA_INVALID.
3. The session-start event itself (`session_start` / attach), the earliest point at which both
   signals above are known together.

A design that fires on mere time, on ambient process state, or on an environment variable read
inside the plugin is disqualified: the plugin stays free of environment reads
(`src/omp/extension.ts:1-3`), so every signal MUST be resolved at the edge and handed in.

## Step 3 (SPE-42348): Gating points

Three candidate gating points are compared (options A, B, C below are defined by their gating
point). The gate always runs before any machine import, spawn, dial or mount:

- option A: the branch sits at session startup, inside the session-start handler, after host
  identity validation and before attach/up.
- option B: the gate is deferred until first machine use — a lazy per-session machine handle
  is constructed on first use after the same checks pass.
- option C: the gate runs at the same startup point as A, but requires both signals — validated
  host identity AND the explicit opt-in value — before any machine reference is created.

A gating point is admissible only if, on the negative branch, the code path reaches the plugin's
normal no-machine completion with 0 machine imports, spawns, dials or mounts.

## Step 4 (SPE-42349): Dormancy by construction

For the Omp path, dormancy MUST hold by construction, not by discipline:

- import-closure: the static import graph of the Omp entry (`src/omp/extension.ts`) contains no
  edge to machine code (machine runtime, rootless container driver, sandbox gateway, or any
  module that transitively reaches `node:child_process` for machine lifecycle). Machine code is
  reachable only through a dynamic import executed after the gate passes on the positive branch.
- no-default construction: no module-level or default-export construction creates a machine
  handle, client or connection. Construction happens only inside the gated call, so an unset
  opt-in, an unlabelled identity, or an unvalidated identity leaves construction unexecuted.
- negative-branch equivalence: with the gate closed, the observable Omp behaviour is identical
  to the n1 R1 path — entry registers nothing machine-related, attach serves the no-machine
  path, and the entry test (n1 AC-1: unset enable ⇒ 0 tools/handlers, no attach, no machine
  process referenced) still passes unchanged.

## Comparison of the three conditional startup designs

| Aspect | (A) Validated host-context branch at session startup | (B) Lazy per-session machine handle | (C) Explicit opt-in flag layered on host identity |
| --- | --- | --- | --- |
| Mechanism | At `session_start`, after host identity validation, branch: validated + entitled host id ⇒ select machine build, else no-machine path. Single signal (q1). | No branch at startup; first machine use constructs the per-session handle, checking identity then. | At `session_start`, require q1 identity pass AND explicit opt-in `1` (fd173ef pattern) before any machine reference. Two signals, both resolved at the edge. |
| Dormancy for Omp: imports | Weakest of the three if the machine build is statically imported for the branch: the import edge exists even when not taken. Admissible only with dynamic import after the branch. | Strongest on the negative path by default: nothing imports machine code until first use. But the lazy call site is reachable from tool dispatch, widening the audit surface. | Same import-closure rule as A (dynamic import only, post-gate). Because the opt-in defaults off, the dynamic import is unreachable in the default Omp configuration — matches fd173ef's "never boots until the operator opts in". |
| Dormancy: spawns / dials / mounts | 0 on the negative branch (branch precedes attach/up; `src/omp/extension.ts:10-14` attach never starts a machine). | 0 until first machine use, then spawn/dial/mount occur mid-session rather than at startup — startup latency moves into the first tool call. | 0 on the negative branch, identically to A. On the positive branch, spawn/dial/mount happen inside the existing bounded attach. |
| Logged startup decision | Host id (from the closed table), gate verdict, build selected (machine / none), refusal class on refusal. No token/key/payload (n1 R7). | Log is split: a startup line records "handle deferred"; the real decision is logged at first use, with the tool name that triggered construction — harder to audit per-session. | One startup line: host id, opt-in state as on/off (never the raw value), gate verdict, build selected, refusal class. A single line answers "why did this session get (or not get) a machine". |
| Isolated teardown + reaping | Teardown is the n1 R3 sequence (stopping under stage bounds, `src/lifecycle/bounds.ts:8-14`; stage bounds `src/runtime/teardown-stages.ts:30-53`). Sessions that never built a machine have nothing to tear down; holder of a machine tears down only its own sandbox. | Teardown must cover handles constructed lazily, including ones constructed late in the session; an idle-but-constructed handle still needs the full stage sequence and orphaned-reaped detection (n1 AC-7). More states to prove ended. | Identical to A: machine exists only if the gate passed at startup, so the set of sessions owing teardown is exactly the set that logged a startup decision to build one. Reaping is per-session; a dead session's sandbox is orphaned-reaped with no other session affected. |
| Fail-closed behaviour (q3) | Startup failure ⇒ fail-closed-fast per n1 R4/AC-8: catalogue-coded refusal, 0 tool calls served, no partial state. Invalid enable value ⇒ SCHEMA_INVALID load failure (n1 AC-2). | Worst fit to q3: failure surfaces at first tool call, not at startup; the "fail fast" window is lost and the first tool call pays startup cost and startup failure. | Identical to A, plus one extra fail-closed case: opt-in present but host identity unvalidated ⇒ POLICY_DENIED, nothing constructed. Both failure modes resolve inside the startup window. |
| Fit to q1–q3 and fd173ef | Satisfies q1 and q3. Reuses fd173ef only partially: the branch is a new second toggle to keep in sync with the plugin toggle. | Strains q3 (fail-fast moves out of startup) and weakens q1's "at startup" wording. No fd173ef reuse. | Satisfies q1 (`validated session host identity = machine gate` stays the entitlement), q2 (rootless container machine, unchanged), q3 (fail-closed-fast inside startup). Reuses fd173ef exactly: the same default-off / explicit-`1` / invalid⇒SCHEMA_INVALID convention, extended — not replaced — by the q1 gate. |

## Step 5 (SPE-42350): Observable startup decisions

Every session that passes through the gate records one startup decision. Contents, bounded per
n1 R7 (no token, key or payload; host, session id and refusal class only):

- session id, host id (closed-table value or `unlabelled`), opt-in state as `on`/`off`,
- gate verdict (`admitted` / `refused`) and refusal class on refusal,
- build selected (`machine` / `none`), and on machine start failure the catalogue code,
- durations within the n1 R6 bounds (control methods: up 230000 ms, capability-attach 5000 ms).

The decision line is emitted through the existing boot observer / host-boot report
(`src/host/boot-observer.ts` pattern in `src/omp/extension.ts:1-8`); it never changes an attach
outcome. A session with no decision line and a constructed machine is a defect; a session whose
decision says `none` but spawns, dials or mounts is a defect.

## Step 6 (SPE-42351): Isolated teardown

Teardown isolation follows from construction isolation:

- Only sessions that logged `build selected: machine` own teardown. Their teardown is the n1 R3
  sequence — AgentOS stop 15000 ms, container stop grace 2000 ms, sandbox delete 15000 ms,
  container-end confirmation 10000 ms, under the summed worst-case bound
  (`src/runtime/teardown-stages.ts:10-53`) — moving through stopping to stopped; expiry keeps
  the session in stopping so a retry resumes rather than starting a second teardown
  (`src/lifecycle/bounds.ts:8-14`).
- A machine process left behind with no owning session is reaped to `orphaned-reaped` and serves
  no attach or exec (n1 AC-7). Because construction required the logged startup decision,
  reaping can enumerate orphan candidates from decision lines, never by scanning all sessions.
- No other session's 0-machine behaviour changes during or after a teardown: the Omp path never
  held a handle, so it never waits on one.

## Recommendation

Adopt option (C) — explicit opt-in flag layered on validated host identity.

- Gating point: inside the Omp plugin's session-start / attach path, after the edge has resolved
  the opt-in value and the session's validated host identity, and before `createDaemonAttach`
  runs the idempotent up (`src/omp/extension.ts:10-14`). Both signals must pass; either one
  failing takes the negative branch. Machine code is reached only via dynamic import inside
  this gated call.
- Why C over A: C is A plus the operator opt-in the fd173ef pattern already establishes
  (`only an explicit 1 turns the plugin on; unset or 0 leave it off`, `src/omp/extension.ts:54-67`).
  A alone makes host identity a sufficient trigger, so any entitled host id boots a machine
  with no per-operator consent; C keeps q1 as the entitlement gate and adds the consent gate,
  so the default Omp session stays exactly the n1 R1 zero-machine session. Reusing one
  convention (default-off, explicit `1`, invalid ⇒ SCHEMA_INVALID) instead of a second toggle
  keeps the audit surface single.
- Why C over B: B defers failure to first tool use and breaks q3's "fail-closed-fast on
  machine-start failure" at startup; C resolves every failure mode inside the startup run
  window (n1 R4/AC-8), keeps one auditable startup decision line (step 5), and bounds teardown
  to the sessions that logged a build decision (step 6). B's only win — later construction —
  is not needed once C's import-closure rule makes construction unreachable by default.
- Fit to q1–q3: q1 `validated session host identity = machine gate` — entitlement still comes
  solely from the validated identity against the closed 22-host table, verified through the
  capability gate (`src/capability/gate.ts:47-53`); an unlabelled or unvalidated identity never
  selects the machine build. q2 `rootless container machine` — the machine lifecycle is
  untouched, so the rootless-container path is the only machine path. q3
  `fail-closed-fast on machine-start failure` — invalid opt-in fails the load with SCHEMA_INVALID,
  refused identity yields POLICY_DENIED with no token minted, and machine start failure refuses
  inside the startup window with 0 tool calls served and no partial state (n1 R4/R5).

Dormancy proof shape (the proof obligation this recommendation carries):

1. import-closure: the static import graph of the Omp entry (`src/omp/extension.ts` and
   everything it statically imports) has no edge to machine runtime, container driver or
   sandbox code, and no such module is reachable transitively; machine code appears only as a
   dynamic import in the gated session-start call. Proven by an import-graph test over the
   entry's static closure, plus the existing fd173ef entry test extended: unset opt-in ⇒ 0
   machine tools/handlers registered, no machine process referenced (n1 AC-1).
2. no-default construction: no module-level, default or singleton construction creates a
   machine handle, client or connection anywhere on the Omp path; the only construction site is
   the gated call, executed only when opt-in is `1` and the identity gate admitted the session.
   Proven by a negative-branch test: opt-in unset ⇒ the machine constructor is never invoked
   and 0 spawns/dials/mounts occur, with the startup decision line recording `build selected: none`.

Acceptance criteria (Given/When/Then, machine-checkable):

AC-1 (step 1/4, C gate): Given the opt-in is unset When the Omp entry loads and a session
starts without a validated machine-entitled host identity Then 0 machine imports, spawns, dials
or mounts occur, the startup decision records build selected none, and the session serves the
n1 no-machine path, automated: true, check: import-closure-test.

AC-2 (step 2/3, C gate): Given opt-in is `1` and the session's validated host identity is in
the closed table with machine entitlement When session start runs Then the gate admits, one
startup decision line is logged with host id, verdict admitted and build selected machine, and
the rootless container machine is constructed exactly once for that session, automated: true,
check: startup-decision-test.

AC-3 (step 3, fail-closed): Given opt-in is `1` When the session's host identity is unlabelled
or outside the closed table Then the gate refuses with code POLICY_DENIED, no machine is
constructed and no token is minted, automated: true, check: gate-test.

AC-4 (step 3, fail-closed): Given an invalid opt-in value When the entry loads Then the load
fails with code SCHEMA_INVALID before anything registers, automated: true, check: entry-test.

AC-5 (step 5): Given a session passes the gate When its startup decision line and audit lines
are read Then they contain no token, key or payload value and name only session id, host,
verdict and refusal class, automated: true, check: redaction-test.

AC-6 (step 6): Given a machine session ends When teardown runs Then it moves through stopping
to stopped within the stage bounds, a session that never built a machine waits on 0 teardown
stages, and a machine process with no owning session is reaped as orphaned-reaped serving no
attach or exec, automated: true, check: teardown-test.

Traceability: AC-1 → steps 1,4 (R1); AC-2 → steps 2,3,5 (R2, R6); AC-3, AC-4 → step 3 (R4, R5);
AC-5 → step 5 (R7); AC-6 → step 6 (R3). Alternatives (A) and (B) are recorded above as
considered and rejected for the reasons in the comparison table. Non-goals: no change to the
22-host table, no rootful machine path, no new tracker (q4 `existing trackers`); this document
selects among conditional startup designs and does not design the machine implementation.
Open question: none blocking; q1–q4 and the n1 contract settle the selection.
