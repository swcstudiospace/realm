# Dual-host ambiguities audit (n5): what q1-q4 close and what remains open

Refs: SPE-42328 (parent, missing inputs and ambiguities, n5).
Notion: https://app.notion.com/p/429bc1a0c7ae818e88a6dc63a334a31e?pvs=204
Contract base: docs/requirements/dual-host-requirements.md (n1, SPE-42325).
Step order (n5 sub-issues): step 1 = SPE-42352, step 2 = SPE-42353,
step 3 = SPE-42358, step 4 = SPE-42354, step 5 = SPE-42355, step 6 = SPE-42356.
Persisted HITL answers (verbatim, n1 header): q1 `validated session host
identity = machine gate`; q2 `rootless container machine`;
q3 `fail-closed-fast on machine-start failure`; q4 `existing trackers`.

## Disposition summary

| Step / sub-issue | Question | Disposition |
| --- | --- | --- |
| step 1 / SPE-42352 | No defined Autonogrammer signal that loads the machine | OPEN (blocks code) |
| step 2 / SPE-42353 | Machine type (VM vs container, rootful vs rootless) | CLOSED by q2 (pick stated) |
| step 3 / SPE-42358 | Sizing and validation rules for the machine session | OPEN (blocks code) for desktop machine; sandbox sizing CLOSED |
| step 4 / SPE-42354 | Timeout, cleanup and observability for machine ops | OPEN (blocks code) |
| step 5 / SPE-42355 | Tracker and flow for this contract | CLOSED by q4 (pick stated) |
| step 6 / SPE-42356 | Done criteria for the contract | CLOSED (criteria stated in n1 AC-1..AC-12) |

## q1-q4: CLOSED with file proof

### q1 validated session host identity = machine gate — CLOSED

Pick stated: a session may use the machine build only when its validated
session host identity passes the gate at startup; unvalidated or unlabelled
identity never selects the machine build (n1 R2, AC-3/AC-4).
Proof: host identity is the closed table of 22 ids
(src/host/types.ts:12-36, HOST_IDS at 13-35); minting throws POLICY_DENIED
for a host outside that set and verifying never throws, failing closed
(src/capability/gate.ts:47-53); the gate is the only daemon-side code
touching keyring/token and the wire refusal is POLICY_DENIED with no cause
(src/capability/gate.ts:1-5). Nothing in q1 remains open: no new host id,
no entitlement mapping, no gate change is permitted by this contract.

### q2 rootless container machine — CLOSED

Pick stated: the machine path is a rootless container only; no rootful or
VM machine path exists (n1 R3, "no rootful machine path exists").
Proof: the frozen hardening profile sets `privileged: false`,
`no-new-privileges`, all capabilities dropped, read-only rootfs, network
none (src/runtime/hardening.ts:63-78); CPU/memory/PID limits are enforced
from the same profile and verified at create (src/runtime/hardening.ts:70-76,
272-273, 337-338); the sandbox image must be the configured digest exactly
and is pinned (src/runtime/driver/compute-driver-create.ts:144-146,
src/runtime/config.ts:125, src/runtime/libpod-client.ts:98,530-551).
What q2 does not settle (desktop-machine image, sizing, timeouts) is
listed as OPEN below, not reopened as machine type.

### q3 fail-closed-fast on machine-start failure — CLOSED

Pick stated: on machine-start failure the session fails closed and fast,
reports at startup within the startup window, serves 0 tool calls on a
machine that never reached ready, and leaves no partial state (n1 R4, AC-8).
Proof: until admission every attach/input path refuses fail-closed and only
the state answer is served (src/runtime/desktop-attach.ts:7-13); load-time
misconfiguration fails the load before anything registers
(src/omp/extension.ts:43-52,54-67); the capability gate fails closed with
POLICY_DENIED and no detail (src/capability/gate.ts:1-5); the control
channel refuses wrong-mode/foreign-owner run dirs with SCHEMA_INVALID
(src/daemon/channel.ts:5-9,73-79). The retryable flag shape is fixed:
attach refusal REALM_NOT_ACTIVE, input refusal POLICY_DENIED
(src/runtime/desktop-attach.ts:61-66).

### q4 existing trackers — CLOSED

Pick stated: no new tracker is introduced for this contract; stories track
the existing tracker set (n1 R7, AC shape so "no new tracker is
introduced"). Proof: the contract base carries the tracker ids in its
header and traceability (docs/requirements/dual-host-requirements.md:3-6,
traceability AC-1..AC-12 table); the repo's planning trackers are the
existing ones (.planning/REQUIREMENTS.md, .planning/ROADMAP.md,
.planning/STATE.md). No tracker selection, creation or migration remains.

## Remaining OPEN items (each blocks code until named)

### OPEN-1 (step 1, SPE-42352): Autonogrammer signal undefined

State: OPEN — blocks code. The Omp no-machine side is closed (entry
defaults disconnected; unset enable registers nothing,
test/omp/extension.test.ts:500-507 per n1 R1; plugin free of env reads,
src/omp/extension.ts:1-3). What is missing is the signal that loads the
machine on Autonogrammer connect: the code names only the intent
("the machine loads only on Autonogrammer connect, same Realm",
src/omp/t310c-surfaces.ts:196-204; "machine loads only on desktop connect",
src/runtime/desktop-attach.ts:12-14), and the blueprint defers the consumer
("AutonogrammerMCP (Phase 73 contract surface, consumer out of scope)",
docs/architecture/blueprint.md §3 container note). No operation, payload,
capability or refusal code for that signal is defined in this repo.
Needed to close: named operation + required capability + refusal code +
where it is validated (control method or transport seam).

### OPEN-2 (step 3, SPE-42358): image-digest admission timing for desktop image gates

State: OPEN — blocks code. The gate shape is closed but the admitted digest
is not: admission is `refused-until-phase-71` (src/runtime/desktop-attach.ts:39-51,
ADMISSION_REFUSED/LABEL constants), the sandbox create path refuses every
image/tag/digest variant of the desktop proof image with REALM_NOT_ACTIVE
before any other check (src/runtime/driver/compute-driver-create.ts:21-27,
137-146; proof image `localhost/realm-desktop-proof:phase70`,
src/runtime/desktop-attach.ts:33-35), and the daemon's admit route is the
Phase 71 U2 allow path (`admitted: true` only there, src/daemon/daemon.ts:744-766).
The sandbox image digest itself is closed (exact configured digest,
src/runtime/driver/compute-driver-create.ts:144-146). Needed to close: the
Phase 71 admission change that names the admitted desktop digest (or
accepts the recorded digests file sandbox/expected-digests-desktop.json)
and the exact gate that compares it; until then no code may admit the
desktop image.

### OPEN-3 (step 3, SPE-42358): runtime CPU/mem numbers for the machine session

State: OPEN — blocks code. Sandbox sizing is closed and pinned:
per-container 2 CPUs (nanoCpus 2_000_000_000) and 1 GiB
(memoryBytes 1024^3), aggregate 4e9 nanoCpus / 4 GiB, all in
src/runtime/hardening.ts:70-76 and enforced in src/runtime/libpod-client.ts:600-601
and src/runtime/session-execution.ts:69-70,234-235. Those numbers bound the
sandbox session container only. No CPU/memory numbers are stated anywhere
for the desktop machine session (the machine that loads on connect), and
the driver's portable limits (src/runtime/driver/compute-driver.ts:5) do
not name them. Needed to close: nanoCpus/memoryBytes (and aggregate) for
the machine session, or an explicit "same as HARDENING_PROFILE" pick.

### OPEN-4 (step 4, SPE-42354): exact machine state observability surface

State: OPEN — blocks code. n1 R3 names seven machine states (disabled,
starting, ready, failed-to-start, stopping, stopped, orphaned-reaped) and
the create/attach/exec/teardown ops. The repo's frozen observable surface
is different and smaller: five lifecycle states (src/core/states.ts:8-14)
with nine allowed edges (src/core/states.ts:35-46) and two user-visible
labels (src/core/status.ts:8-11, `realm active` / `realm disconnected`).
No mapping from the seven machine states to state/label/reason, and no
status/doctor/metrics field carrying them, is defined. Needed to close:
the mapping (or an explicit "machine state is not user-visible" pick) and
the surface (status, doctor, metrics, or none) that exposes it.

### OPEN-5 (step 4, SPE-42354): per-operation timeout values for machine ops

State: OPEN — blocks code. Bounded values that are closed: control-method
timeouts (src/daemon/channel.ts:59-71: status/metrics/host-boot/
capability-attach/desktop-attach 5000, up 200000+30000, down 110000,
doctor 60000, tool 40000), socket 5000 (src/daemon/channel.ts:53-58),
session-end stage bounds (src/runtime/teardown-stages.ts:10-25,31-44:
AgentOS stop 15000, container stop grace 2000, sandbox delete 15000,
container-end confirm 10000, poll 500) with TEARDOWN_TIMEOUT_MS as their
sum plus 3000 margin (src/lifecycle/bounds.ts:3-18), desktop boot budget
60000 and probe budget 3 attempts / 30000 (src/runtime/desktop-attach.ts:55-58).
Missing: per-operation timeouts for the machine ops themselves
(create, attach, exec, teardown of the desktop machine) and cleanup
bounds for orphaned-reaped (who reaps, on what trigger, within what
bound). Needed to close: one named bound per machine op in ms, plus the
cleanup owner/trigger/bound.

## Step 6 done criteria: CLOSED (stated, not open)

Done for this contract means all of: n1 AC-1..AC-12 pass by their named
checks (entry-test, gate-test, machine-state-test, startup-test,
refusal-test, timeout-test, fs-guard-test, redaction-test; n1 traceability
table, docs/requirements/dual-host-requirements.md:176-188), q1-q4 picks
above are implemented, and OPEN-1..OPEN-5 are closed by named picks.
No done criterion remains open beyond those; if an OPEN item is closed by
a pick, its AC gains the named check that proves the pick.
