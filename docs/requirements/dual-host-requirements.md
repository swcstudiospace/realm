# Dual-host requirements (n1): Omp no-machine path and Autonogrammer machine path

Refs: SPE-42325 (parent, Divergent host requirements).
Graph: ut-0fecf98e5e, node n1.
Step order mapping to the n1 rationale (step number in parentheses): step 1 = SPE-42335, step 2 = SPE-42337, step 3 = SPE-42332, step 4 = SPE-42334, step 5 = SPE-42336, step 6 = SPE-42333, step 7 = SPE-42338.
Persisted HITL answers, cited verbatim: q1 `validated session host identity = machine gate`; q2 `rootless container machine`; q3 `fail-closed-fast on machine-start failure`; q4 `existing trackers`.
Repo commit cited for the Omp disconnect: fd173ef.
Desktop doctor contract: the desktop check runs last in doctor report order.

## R1 (step 1, SPE-42335): Omp no-machine guarantee

The Omp path MUST initialize, attach and serve with machine code dormant and
unreferenced: zero machine latency, zero machine cost and zero machine failure
modes on that path.

Machine code stays out of the Omp entry's static import and runtime reference
set. The entry resolves state directory and control socket once, builds the
attach path and the boot observer, and hands them to the plugin; the plugin
stays free of environment and runtime reads (src/omp/extension.ts:1-3).
The load-time default is disconnected: only an explicit opt-in value turns
the plugin on; an unset or zero value leaves it off so Omp never boots the
realm until the operator opts in, and any other value fails the load with
SCHEMA_INVALID (src/omp/extension.ts:54-67). The attach never starts a
machine; it ensures a daemon answers on the control socket and runs the
idempotent up, because the daemon owns the sandbox (src/omp/extension.ts:10-14).
The host-id carried on attach is the canonical omp identity
(src/omp/extension.ts reference: CAPT-06 attach line; test evidence below).

Commit fd173ef flipped the default to disconnected and pinned it with an
entry test: with the enable variable unset, the entry registers nothing, so
no attach can start and no machine can be reached
(test/omp/extension.test.ts:500-507).

AC-1 story: R1 Given the enable variable is unset When the Omp entry loads
Then 0 tools and 0 handlers register, no attach starts and no machine
process is referenced, automated: true, check: entry-test.
AC-2 story: R1 Given an explicit invalid enable value When the entry loads
Then the load fails with code SCHEMA_INVALID before anything registers,
automated: true, check: entry-test.

## R2 (step 2, SPE-42337): Validated host identity is the machine gate

A session MAY use the machine build only when its validated session host
identity passes the gate at startup; the gate result selects the machine
build, and an unvalidated or unlabelled identity never selects it.

Host identity comes from the closed table of 22 host ids (src/host/types.ts:12-36).
A session started with no host flag carries the unlabelled identity, which
has no machine entitlement. The daemon-side capability gate is the only
code that touches the keyring and token module; attach mints a token for an
admitted session and check verifies the token of a tool request before the
dispatcher runs (src/capability/gate.ts:1-5). Minting throws POLICY_DENIED
for a host outside the closed id set; verifying never throws and fails
closed (src/capability/gate.ts:47-53). The mapping from tool object to
required capability is pure and never grants what policy refuses
(src/capability/admit.ts:1-7); the default policy is enforce with a 3600
second token lifetime and no per-host profiles until configured
(src/capability/admit.ts:16-20), and the per-host capability list is the
configured list intersected with the known six
(src/capability/admit.ts:70-76).

AC-3 story: R2 Given a session whose host identity is outside the closed
22-host table When attach runs Then the gate refuses with code POLICY_DENIED
and no token is minted, automated: true, check: gate-test.
AC-4 story: R2 Given a session with no host flag When the gate selects a
build Then the machine build is not selected, automated: true, check:
gate-test.

## R3 (step 3, SPE-42332): Machine lifecycle states and operations

The machine MUST expose create, attach, exec and teardown, and its state
MUST be exactly one of: disabled, starting, ready, failed-to-start,
stopping, stopped, orphaned-reaped.

State transitions are committed one at a time by the session state machine
(src/lifecycle/controller.ts reference: single state-machine instance owns
transitions) and the controller never bypasses it. Teardown runs the stage
sequence in turn, each stage under its own bound, so expiry leaves the
session in stopping and a repeated destroy resumes teardown rather than
starting a second teardown (src/lifecycle/bounds.ts:8-14,
src/runtime/teardown-stages.ts:30-53).
The rootless container machine is per q2 verbatim: `rootless container machine`;
no rootful machine path exists in this contract.

AC-5 story: R3 Given the machine in starting When create completes Then the
state is ready and attach and exec are served, automated: true,
check: machine-state-test.
AC-6 story: R3 Given the machine in ready When teardown runs Then the state
moves through stopping to stopped under the stage bounds, automated: true,
check: machine-state-test.
AC-7 story: R3 Given a machine process left behind with no owning session
When reaping runs Then its state is orphaned-reaped and no attach or exec
is served on it, automated: true, check: machine-state-test.

## R4 (step 4, SPE-42334): Fail-closed-fast on machine-start failure

When the machine fails to start, the session MUST fail closed and fast: the
failure is reported at startup within the startup run window, no tool call
is served on a machine that never reached ready, and no partial state is
left behind.

This restates q3 verbatim: `fail-closed-fast on machine-start failure`.
The desktop attach logic already applies the same rule on its path: until
admission, every attach and input path refuses fail-closed and only the
state answer is served (src/runtime/desktop-attach.ts:7-13).
Any load-time misconfiguration fails the load before anything registers
(src/omp/extension.ts:43-52, src/omp/extension.ts:59-67), which is the
fail-closed-fast shape on the Omp path.

AC-8 story: R4 Given the machine never reaches ready before the start window
ends When the session reports startup Then it fails closed with a
catalogue-coded refusal and 0 tool calls are served on the machine,
automated: true, check: startup-test.

## R5 (step 5, SPE-42336): Fail-closed policy on both paths

Both the Omp path and the machine path MUST fail closed: a refusal carries
only a catalogue code and no cause or detail reaches the client, and a
refusal never performs a partial write.

The capability gate is explicit: everything here fails closed, the wire
answer is POLICY_DENIED with no cause and no detail, and the internal
refusal class never reaches a client (src/capability/gate.ts:1-5).
The desktop module header pins the same rule: a violation stops closed with
one catalogue-coded refusal and no partial write
(src/runtime/desktop-attach.ts:12-13). The control channel refuses with
SCHEMA_INVALID on a foreign-owned, wrong-mode or non-directory run
directory, and caps control lines so an overlong line is refused unread
(src/daemon/channel.ts:1-9).

AC-9 story: R5 Given a request that violates policy on either path When it
is checked Then the answer is one catalogue code, detail is empty and no
file is partially written, automated: true, check: refusal-test.

## R6 (step 6, SPE-42333): Timeouts as explicit per-operation bounds

Every operation on either path MUST carry an explicit timeout bound; no
operation waits on an unbounded default.

Bounds in force (all milliseconds): socket operations 5000
(src/daemon/channel.ts:33-34); control methods status 5000, up 230000
(200000 startup budget plus 30000 reply margin), down 110000, doctor 60000,
tool 40000, metrics 5000, host-boot 5000, capability-attach 5000,
desktop-attach 5000 (src/daemon/channel.ts:51-71); session-end stages
AgentOS stop 15000, container stop grace 2000, sandbox delete 15000,
container-end confirmation 10000, and the summed worst-case session-end
bound (src/runtime/teardown-stages.ts:10-53). Teardown expiry returns
REALM_STOPPING with the session kept in stopping so a retry resumes
(src/lifecycle/bounds.ts:8-14). Each stage that misses its own bound
reports its own code first; the aggregate bound never masks the stage code
(src/lifecycle/bounds.ts:10-13).

AC-10 story: R6 Given any control method or machine operation When it runs
Then it completes or fails within its named bound and never waits past it,
automated: true, check: timeout-test.

## R7 (step 7, SPE-42338): Containment, redaction, hygiene and acceptance shape

Containment: the run directory and socket use restrictive modes (directory
0700, socket 0600) and a foreign owner or wrong mode refuses
(src/daemon/channel.ts:5-8, src/daemon/channel.ts:73-79).
Redaction: no log line, audit line or error built by the gate carries a
token, a key or a payload; a log line names the host, the kid, the session
id, the tool name and the refusal class only (src/capability/gate.ts:7-8).
Hygiene: requirement ids stay stable across revisions and every criterion
carries an observable Then clause with a number, a status code or an error
code so the set is machine-checkable; the session host identity is the
machine gate per q1 verbatim: `validated session host identity = machine gate`.
Acceptance shape: every criterion above states Given, When and Then with
its check named in the same block; stories track q4 verbatim:
`existing trackers`, so no new tracker is introduced for this contract.

AC-11 story: R7 Given a run directory with wrong mode or foreign owner When
the channel checks it Then it refuses with code SCHEMA_INVALID,
automated: true, check: fs-guard-test.
AC-12 story: R7 Given a gate refusal When its log and audit lines are read
Then they contain no token, key or payload value and name only host, kid,
session id, tool name and refusal class, automated: true, check:
redaction-test.

## Traceability (story bracket is the requirement)

| Criterion | Traces to | Check kind |
| --- | --- | --- |
| AC-1, AC-2 | R1 | entry-test |
| AC-3, AC-4 | R2 | gate-test |
| AC-5, AC-6, AC-7 | R3 | machine-state-test |
| AC-8 | R4 | startup-test |
| AC-9 | R5 | refusal-test |
| AC-10 | R6 | timeout-test |
| AC-11, AC-12 | R7 | fs-guard-test, redaction-test |

Non-goals: no solution design, no new tracker, no change to the 22-host
table, no rootful machine path. Open question: none blocking; the
persisted answers q1-q4 above settle the selections this contract needs.
