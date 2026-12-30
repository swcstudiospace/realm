# Sandbox health SLOs and self-healing

Realm 20 E12 (SPE-52107). The daemon judges each session it holds against service level objectives you set in
the policy, publishes a verdict, and, only if you allow it, runs the existing bounded heal loop when a burn is
sustained. Everything here is read-only until that last step, and that step is off by default.

The policy key is `health` (`docs/policy-reference.md`). The code is `src/health/` and `src/daemon/health-wiring.ts`.

## Indicators

Each indicator is measured per session over the rolling window (`health.windowMs`, one hour by default) from the
events the daemon already counts in its metrics, scoped to the session they belong to.

| Indicator | What counts | Target (`health.targets`) |
| --- | --- | --- |
| `status-latency` | Status replies. A reply slower than `statusP95Ms` is a slow reply. A p95 target allows 5 percent of replies to be slow. | `statusP95Ms` (2000) |
| `exec-success` | `exec` and `run_code` calls. `done` is good. `failed` is bad. A refusal is bad only for a service fault (`AGENTOS_CRASH_LOOP`, `AGENTOS_STOP_FAILED`, `OPENSHELL_START_FAILED`, `PODMAN_MACHINE_DOWN`, `AUDIT_WRITE_FAILED`); a policy, path, shell, egress, schema or lock refusal is the system working as configured and is not counted. A `TOOL_TIMEOUT` is not counted either: an exec that outlives its deadline is a user's long build or test as often as a stalled service, and the call site cannot tell them apart; a stalled runner shows as failed probes, recoveries and wedge fences. A command that ran and exited non-zero is a `done` call. | `execSuccessRatio` (0.99) |
| `probe-success` | Runner liveness probes (the 10-second health loop). A probe that finds the session in error, or throws, is bad. | `probeSuccessRatio` (0.99) |
| `recoveries` | Revive, reconcile and refresh recoveries begun for the session. | `maxRecoveries` (3) |
| `start-latency` | `up` calls that took a session that was not active to `active`. A start slower than `startP95Ms` is a slow start; a p95 target allows 5 percent. | `startP95Ms` (60000) |
| `wedges` | Wedge fences: a session whose driver stopped heartbeating while its runner stopped answering (`docs/leases.md`). Counted once per wedge, when the lease is fenced, and kept across the reap that follows. | `maxWedges` (1) |
| `broker-success` | Brokered credential requests that policy admitted. Good is a granted answer, bad is a credential source that failed or timed out; a policy refusal is not counted. | `brokerSuccessRatio` (0.99) |

An indicator with fewer than 5 events in the window has no verdict of its own and burns nothing: one failed call
out of one is an anecdote, not a burn.

## Burn rate and verdict

The burn rate is the rate at which the window spends its error budget. For a ratio target the budget is
`1 - target`; for the status latency it is 5 percent; for recoveries it is `maxRecoveries`. A burn rate of 1 spends
exactly the budget over the window, 2 spends it twice over. A zero budget (`execSuccessRatio: 1`, `maxRecoveries: 0`)
burns at the cap of 1000 on any bad event. Rates are rounded to three decimals.

The session verdict follows the worst indicator:

| Verdict | Worst burn rate |
| --- | --- |
| `healthy` | 1 or below: every target is met. |
| `degraded` | Above 1 and below `burnThreshold` (2). |
| `burning` | `burnThreshold` or above. |

The evaluator (`evaluateHealth`, `src/health/slo.ts`) is pure: it reads no clock and no file, so a test with a fake
clock reproduces any window rollover. The daemon stamps every event, and judges every window, the heal cooldown and the
attempt cap, on a monotonic clock, so a wall clock that steps (NTP, a resumed virtual machine) neither hides recent
failures nor erases history nor reopens the heal bounds; the wall time appears only as `evaluatedAt`.

The event store is bounded by the window, not by a count: events older than the window are dropped, and a list that
grows very large is thinned (every second event of its older half goes, failed or slow events counted apart from the
rest, so the shares the burn rates use are kept and the oldest failure stays), so a flood of good calls or status polls
cannot push a failure out of the window. Wedges and recoveries are counted, so they are not thinned (their lists are
only cut at twice the bound). A session's
events and heal budget stay after the daemon stops holding it until they age out, so a destroy or wedge reap followed by
a fresh `up` continues the window it left. Events older than the window are dropped; the instant exactly one window old is
outside it.

## Where the verdict appears

- `realm status` and every `status`, `up` and `down` reply: an additive `health` member
  (`verdict`, `burnRate`, `windowMs`, `evaluatedAt`). It is absent until the monitor has judged the session, and from a
  daemon that predates it.
- `realm metrics`: `sessionHealth`, one row per session (`verdict`, `burnRate`, `healAttempts`).
- The daemon log: `health.verdict` on each change, and `health.heal_*` lines for the heal decisions.

## Self-healing

With `health.heal.enabled: true`, a burn that lasts for `sustainedEvaluations` consecutive evaluations (every 30
seconds) runs the heal loop of `realm heal` (`src/doctor/heal.ts`) through the session's own dispatcher. The bounds:

- at most `maxAttemptsPerWindow` attempts per session in one rolling window;
- `cooldownMs` of quiet after each attempt, and a fresh sustained run before the next;
- never for a session that is not bound: unbound sessions, and sessions that are connecting or stopping, are skipped;
  a session in error with its binding kept is healed, which is the state the loop exists for;
- never while an operation holds the session's lock (an `up`, `down` or similar in flight: the operation owns the state and
  reports its own outcome, so a heal would restart a failed start behind the caller; logged as `operation-in-flight`), and
  never for a session in error that has not reached active since the daemon began to hold it (a start failure belongs to
  the `up` that reports it; logged as `never-active`). Neither spends any of the budget;
- never two at once for one session: a heal that outlives its 120-second wait is recorded as `TOOL_TIMEOUT` and the
  session stays in flight until the loop settles;
- each attempt writes an audit pair (tool `health.heal`, admission then result) in the session's chain before and after
  the loop. An attempt whose admission cannot be written is not made and spends none of the budget. The heal tool's own
  audit pair is written as well;
- each attempt is receipted: the result line carries the sha256 of the heal receipt (`src/health/heal-receipt.ts`: the
  verdict and burn that sustained it, the loop's rounds, applied repairs and remaining ids, the outcome), and a
  `realm.health.heal` event repeats that digest (`docs/integration/events.md`). The digest proves the receipt is
  self-consistent, not that the daemon issued it;
- the budget outlives the session's registry entry: the cap and the cooldown are not reset by a destroy or reap followed
  by a fresh `up`.

What the loop can repair inside the daemon: a session in error. The session's heal seams
(`src/realm/heal-seams.ts`) diagnose it as an `attach-refusal` finding and restart it through the controller (the same
create path an `up` takes), refusing with the code the session settled on when it is still in error. `ensure-daemon`
and `attach-workspace` do not apply to a session the daemon already holds and stay unsupported, never claimed.

Repeat failure escalates. When `maxAttemptsPerWindow` attempts in a row leave the session unhealthy, or the cap is spent
while the session still burns, the monitor writes one `health.escalate` audit line, emits one `realm.health.escalated`
event and logs `health.escalated` at error level. The escalation latches: no further heal runs for the session until its
verdict is `healthy` again (or a window passes with no attempt), so a repair that does not work is not retried for ever.

No repair is added beyond that restart. The loop keeps its own rules: it never changes the policy file or its mode, never touches the
workspace beyond its one pinned bit, starts no gateway or driver, and leaves a repair it cannot do in its `remaining`
list. A burn the loop cannot repair stays visible as `burning`.
