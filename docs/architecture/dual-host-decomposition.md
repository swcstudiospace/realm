# Dual-host decomposition (n2): file-disjoint implementation units

Refs: SPE-42327 (parent decomposition; execution task n2 of graph
ut-0fecf98e5e). Contract base: `docs/requirements/dual-host-requirements.md`
(n1, SPE-42325). Settled HITL, cited verbatim from n1: q1
`validated session host identity = machine gate`; q2
`rootless container machine`; q3 `fail-closed-fast on machine-start failure`;
q4 `existing trackers` (no new tracker introduced).

Scope: this document is the implementation decomposition only. It names
seven file-disjoint units, each with owned files, a frozen interface, and
acceptance. It writes no product code, no schema DDL, and no config. No
shims, aliases, re-exports, or compatibility wrappers are permitted in any
unit: a consumer imports the owned interface directly or the unit is not
landed. Dependency direction is acyclic:

```text
U3 (Omp dormant) ──imports types only──> U1 (host-context gate)
U4 (Autonogrammer) ──calls──> U1, U2, U5
U2 (machine lifecycle) ──calls──> U5 (validation/redaction, leaf)
U6 (status/diagnostics) ──reads──> U1, U2 (snapshots only)
U7 (tests) ──exercises──> U1..U6 (no production imports beyond interfaces)
U5 imports nothing from U1..U4 or U6. U3 imports nothing from U2 or U4.
```

## Bound existing paths (evidence, not new surface)

| Existing path | Evidence | Binds to |
| --- | --- | --- |
| Omp entry, default disconnected | `src/omp/extension.ts:1-3` (only env-reading module; plugin free of env/runtime reads), `src/omp/extension.ts:54-67` (only explicit `1` turns plugin on; unset/`0` off; other values fail load with `SCHEMA_INVALID`) | U1, U3 |
| Omp attach never starts a machine | `src/omp/extension.ts:10-14` (ensure daemon answers, idempotent up; daemon owns sandbox) | U3, U4 |
| Dormant entry test (fd173ef) | `test/omp/extension.test.ts:500-507` (unset enable: 0 tools, 0 handlers, no attach) | U3, U7 |
| Capability gate / admit | `src/capability/gate.ts:1-5` (only keyring/token code; fail-closed; wire answer `POLICY_DENIED`, no cause/detail), `src/capability/gate.ts:7-8` (redaction rule), `src/capability/admit.ts:1-7` (pure mapping, never grants what policy refuses), `src/capability/admit.ts:16-20` (default enforce, 3600 s TTL) | U1, U5 |
| Host runtimes table | `src/host/types.ts:12-36` (closed 22 host ids), `src/host/types.ts:103-124` (`HostRuntimeEntry`) | U1 |
| Lifecycle controller / bounds | `src/lifecycle/controller.ts:1-12` (single state machine owns transitions; checked transitions only), `src/lifecycle/bounds.ts:8-14` (teardown bound; expiry leaves session in stopping so retry resumes) | U2 |
| Control channel bounds & guards | `src/daemon/channel.ts:33-34` (socket 5000 ms), `src/daemon/channel.ts:51-71` (per-method bounds), `src/daemon/channel.ts:73-79` (socket 0600, run dir 0700) | U2, U5, U6 |
| Desktop attach (Autonogrammer-adjacent) | `src/runtime/desktop-attach.ts:7-13` (fail-closed until admitted; only state answer served), `src/runtime/desktop-attach.ts:112-123` (`refuseAttach` → `REALM_NOT_ACTIVE`, `refuseInput` → `POLICY_DENIED`), `src/runtime/desktop-attach.ts:82-86` (boot/probe budgets) | U4, U6 |
| Doctor desktop check, last | `src/doctor/checks.ts:245-246` (desktop appended last in report order), `src/doctor/checks.ts:861-883` (`desktopCheck`: desktop image refused with `REALM_NOT_ACTIVE`, never replaced/admitted) | U6 |

## Unit 1 — Host-context gate (SPE-42339, step 1)

Host-context detection and machine actuation separation: detection is a pure
decision; actuation is a separate call that only a `true` decision permits.

- Owned files (new, exclusive): `src/host-context/gate.ts`,
  `src/host-context/types.ts`. No other unit owns or edits these files.
- Interface (frozen before any consumer is CLAIMED):

```ts
export interface ValidatedHostIdentity { readonly hostId: HostId; readonly sessionId: string; readonly source: "flag" | "unlabelled"; }
export interface HostContextDecision { readonly machineAllowed: boolean; readonly reasonCode: "admitted" | "unlabelled" | "unknown-host"; }
export function decideMachineAllowed(identity: ValidatedHostIdentity): HostContextDecision;
export function logGateDecision(decision: HostContextDecision, log: (line: string) => void): void;
```

  Input: validated host identity + session metadata (from the closed table
  at `src/host/types.ts:12-36`; unlabelled = no host flag). Output:
  `machineAllowed` boolean + logged decision. Default is machine-off:
  `unlabelled` and `unknown-host` both yield `machineAllowed: false`.
  This gate composes with, and never replaces, the capability gate at
  `src/capability/gate.ts:1-5` / `src/capability/admit.ts:1-7`.
- Acceptance: Given an unlabelled identity When `decideMachineAllowed` runs
  Then `machineAllowed` is `false` with `reasonCode: "unlabelled"` and no
  actuation function is callable; Given a host id in the 22-host table When
  it runs Then `machineAllowed` is `true` and the log line names only host,
  session id, and reason code (no token/key/payload, per
  `src/capability/gate.ts:7-8`).

## Unit 2 — Machine lifecycle controller (SPE-42340, step 2)

Single lifecycle state machine for machine states, owning every transition;
no other module mutates machine state.

- Owned files (new, exclusive): `src/machine/lifecycle.ts`,
  `src/machine/states.ts`, `src/machine/bounds.ts`. No overlap with U1, U3–U7.
- Interface:

```ts
export type MachineState = "disabled" | "starting" | "ready" | "failed-to-start" | "stopping" | "stopped" | "orphaned-reaped";
export interface MachineSnapshot { readonly state: MachineState; readonly reason: string; readonly at: string; }
export class MachineLifecycle {
  snapshot(): MachineSnapshot;
  requestStart(): MachineSnapshot;   // disabled|stopped -> starting
  markReady(): MachineSnapshot;      // starting -> ready
  markFailedToStart(reason: string): MachineSnapshot; // starting -> failed-to-start
  requestStop(): MachineSnapshot;    // ready|failed-to-start -> stopping
  markStopped(): MachineSnapshot;    // stopping -> stopped
  markOrphanedReaped(): MachineSnapshot; // any non-ready -> orphaned-reaped
}
```

  Bounded timeouts: start window and each teardown stage carry explicit
  millisecond bounds (mirroring `src/lifecycle/bounds.ts:8-14` and
  `src/daemon/channel.ts:51-71`); expiry leaves state in `stopping` so a
  retry resumes rather than starting a second teardown. Tree cleanup:
  stop reaps the whole process/container tree before `markStopped`.
  Rootless container machine only (q2); no rootful path exists here.
  This machine FSM is distinct from the session FSM
  (`src/lifecycle/controller.ts:1-12`); neither imports the other's states.
- Acceptance: Given `starting` When the start window expires Then state is
  `failed-to-start`, 0 attach/exec are served, and no partial machine state
  remains (q3 fail-closed-fast); Given `ready` When stop runs Then state
  moves `stopping` → `stopped` within the stage bounds and the tree is
  reaped; Given a machine process with no owning session When reaping runs
  Then state is `orphaned-reaped` and no attach/exec is served on it.

## Unit 3 — Omp dormant load path (SPE-42342, step 3)

Proves the Omp path loads, attaches, and serves with zero machine
references, zero machine latency, and zero machine cost.

- Owned files (new, exclusive): `src/omp/dormant.ts`,
  `src/omp/dormant-types.ts`. The existing entry
  (`src/omp/extension.ts:1-3`, `src/omp/extension.ts:54-67`) is consumed,
  not edited, by this unit.
- Interface:

```ts
export interface DormantLoadProof { readonly machineImports: readonly string[]; readonly machineLatencyMs: 0; readonly attachServed: boolean; }
export function proveDormantLoad(importClosure: readonly string[]): DormantLoadProof;
```

  Import-closure note (the proof): the static import closure of the Omp
  entry is the import list at `src/omp/extension.ts:19-41` (daemon launch,
  client, channel, host attach/boot/manifest, plugin). None of those
  modules is `src/machine/*` (U2) or `src/autonogrammer/*` (U4), and U3's
  own contract forbids importing them. Dormancy is therefore provable
  without running anything: enumerate the transitive static imports of
  `src/omp/extension.ts`; if any path starts with `src/machine/` or
  `src/autonogrammer/`, `proveDormantLoad` returns a non-empty
  `machineImports` and the load is refused. The entry test at
  `test/omp/extension.test.ts:500-507` (unset enable → 0 tools, 0 handlers,
  no attach) is the runtime half of the same proof; this unit adds the
  static half so dormancy cannot regress silently.
- Acceptance: Given the current import list at
  `src/omp/extension.ts:19-41` When `proveDormantLoad` runs Then
  `machineImports` is empty, `machineLatencyMs` is `0`, and `attachServed`
  is `true`; Given any import closure containing `src/machine/lifecycle.ts`
  When it runs Then the proof fails closed and names the offending import.

## Unit 4 — Autonogrammer session path (SPE-42341, step 4)

The only path that actuates the machine: request, attach, exec, teardown —
and only when U1 admits and U2 is `ready`.

- Owned files (new, exclusive): `src/autonogrammer/session.ts`,
  `src/autonogrammer/types.ts`, `src/autonogrammer/diagnostics.ts`.
  No overlap with U1–U3, U5–U7.
- Interface:

```ts
export interface MachineRequest { readonly hostId: HostId; readonly sessionId: string; readonly argv: readonly string[]; readonly timeoutMs: number; }
export type MachineOutcome = { readonly ok: true; readonly output: string } | { readonly ok: false; readonly code: "REALM_NOT_ACTIVE" | "POLICY_DENIED" | "SCHEMA_INVALID"; readonly retryable: boolean };
export function requestMachine(req: MachineRequest, gate: HostContextDecision, lifecycle: MachineLifecycle, validate: (r: MachineRequest) => MachineOutcome | null): MachineOutcome;
export function attachMachine(req: MachineRequest, snapshot: MachineSnapshot): MachineOutcome;
export function execMachine(req: MachineRequest, snapshot: MachineSnapshot): MachineOutcome;
export function teardownMachine(snapshot: MachineSnapshot): MachineOutcome;
export function unavailableMachineDiagnostic(snapshot: MachineSnapshot): { readonly code: "REALM_NOT_ACTIVE"; readonly machineState: MachineState };
```

  Fail-closed unavailable-machine diagnostic: any request/attach/exec when
  U1 is `machineAllowed: false` or U2 is not `ready` returns
  `unavailableMachineDiagnostic` — one catalogue code (`REALM_NOT_ACTIVE`,
  mirroring `src/runtime/desktop-attach.ts:112-116`), no cause, no detail,
  0 tool calls served, no partial write. Teardown delegates to U2
  `requestStop`/`markStopped` and never bypasses it.
- Acceptance: Given U1 `machineAllowed: false` When `execMachine` runs Then
  the outcome is `code: "REALM_NOT_ACTIVE"`, `retryable: true`, 0 commands
  executed; Given U2 `ready` and a valid request When `execMachine` runs
  Then the command executes within `timeoutMs` and the outcome is `ok: true`;
  Given U2 `failed-to-start` When `attachMachine` runs Then the diagnostic
  names `machineState: "failed-to-start"` with the same single code.

## Unit 5 — Shared validation and redaction (SPE-42344, step 5)

One leaf module every other unit calls; owns all input validation and all
log/audit redaction so no unit re-implements either.

- Owned files (new, exclusive): `src/validate/machine-input.ts`,
  `src/validate/redact.ts`. Leaf: imports nothing from U1–U4 or U6.
- Interface:

```ts
export interface MachineInput { readonly image: string; readonly workspaceRoot: string; readonly stateDir: string; readonly cpuLimit: number; readonly memoryLimitMiB: number; }
export function validateMachineInput(input: unknown): { readonly ok: true; readonly value: MachineInput } | { readonly ok: false; readonly code: "SCHEMA_INVALID" };
export function redactForLog(value: unknown): string;
```

  Rules: image must be the digest-pinned runtime image (desktop image
  refs refused, per `src/doctor/checks.ts:861-883`); workspace and state
  dir must be absolute, canonical, traversal-free (`..` refused), and
  inside their allowed roots; CPU/memory must be positive integers within
  the configured bounds; credential paths (keyring, token, and any path
  under the state dir's credential material) are denied outright.
  `redactForLog` strips token/key/payload values, mirroring
  `src/capability/gate.ts:7-8` and `src/runtime/desktop-attach.ts:150-155`
  (`secretFree`); every log/audit line it produces names only host, kid,
  session id, tool name, and refusal class.
- Acceptance: Given an image that is a desktop variant When validated Then
  `code: "SCHEMA_INVALID"` and nothing is written; Given a workspace path
  containing `..` or a credential path When validated Then the same single
  code and no partial write; Given any log/audit line built from a refused
  request When read Then it contains no token, key, or payload value.

## Unit 6 — Status and diagnostics (SPE-42343, step 6)

Surfaces realm-active state and machine state as two distinct facts, and
keeps the doctor desktop check last.

- Owned files (new, exclusive): `src/status/machine-status.ts`,
  `src/status/types.ts`. Reads snapshots only; owns no state.
- Interface:

```ts
export interface DualHostStatus { readonly realmActive: boolean; readonly machineState: MachineState | "not-applicable"; readonly hostId: HostId | "unlabelled"; }
export function dualHostStatus(realmActive: boolean, snapshot: MachineSnapshot | null, hostId: HostId | "unlabelled"): DualHostStatus;
```

  `realmActive` (daemon answers on the control socket) and `machineState`
  are reported independently: a session can be realm-active with
  `machineState: "disabled"` (the Omp dormant path, U3) or realm-active
  with `machineState: "ready"` (the Autonogrammer path, U4). The doctor
  desktop check stays last in report order
  (`src/doctor/checks.ts:245-246`) and uses the diagnostic code from U4,
  never admitting a desktop image (`src/doctor/checks.ts:861-883`).
- Acceptance: Given realm-active with no machine When `dualHostStatus` runs
  Then `realmActive: true` and `machineState: "disabled"`; Given the doctor
  report When generated Then the desktop item is the final item and a
  desktop image yields `fail` with `REALM_NOT_ACTIVE`.

## Unit 7 — Behavior tests per unit (SPE-42345, step 7)

One test file per unit, each testing only that unit's behavior through its
frozen interface; no test imports another unit's internals.

- Owned files (new, exclusive): `test/host-context/gate.test.ts`,
  `test/machine/lifecycle.test.ts`, `test/omp/dormant.test.ts`,
  `test/autonogrammer/session.test.ts`, `test/validate/machine-input.test.ts`,
  `test/status/machine-status.test.ts`. Each maps 1:1 to U1–U6 above.
- Interface: the existing test runner and assertion style of
  `test/omp/extension.test.ts:500-507` (entry test, no new tracker, q4).
  Each file covers its unit's acceptance clause: gate default-off (U1),
  FSM transitions and reaping (U2), import-closure dormancy (U3),
  fail-closed diagnostics (U4), traversal/credential/redaction (U5),
  realm-active vs machine-state separation and doctor ordering (U6).
- Acceptance: Given the full test run When it completes Then every unit's
  acceptance clause has at least one automated test naming the unit, and
  deleting any one unit's production file fails only that unit's test file.

## Ownership matrix (file-disjoint, no overlaps)

| Unit | Owned files | Must not edit |
| --- | --- | --- |
| U1 SPE-42339 | `src/host-context/*` | U2–U7 files |
| U2 SPE-42340 | `src/machine/*` | U1, U3–U7 files |
| U3 SPE-42342 | `src/omp/dormant*.ts` | `src/omp/extension.ts`, U1, U2, U4–U7 files |
| U4 SPE-42341 | `src/autonogrammer/*` | U1–U3, U5–U7 files |
| U5 SPE-42344 | `src/validate/*` | U1–U4, U6–U7 files |
| U6 SPE-42343 | `src/status/*` | U1–U5, U7 files |
| U7 SPE-42345 | `test/{host-context,machine,omp,autonogrammer,validate,status}/*` | any `src/` file |

Implementation order: U5 (leaf) and U1 first, then U2, then U4 (needs U1,
U2, U5), U3 (needs only the U1 interface and the import-closure check),
U6 (needs U1/U2 snapshots), U7 last, one test file per unit as each lands.
