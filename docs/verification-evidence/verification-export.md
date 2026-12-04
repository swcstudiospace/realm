# Verification export — how phase evidence leaves the tree (Phase 76)

Status: `DRAFT — owner closes each TBD cell; a TBD cell is not a pass.`
This document is section (b) EXPORT-GATE, paired with section (a)
RUNBOOK-AUTHENTICATOR in `runbook.md`. It records how v11.0 phase evidence is
exported so a reviewer can reproduce each table byte-for-byte shape from the
tree alone, and how the export flows to the archive. Every evidence cell is
marked `TBD — owner closes` and must be filled only by the lane owner who ran
the proof, with the receipt path, run id, or file that produced it
(`docs/verification-evidence/phase-70-76-evidence-template.md`, READ
2026-12-01). An empty or `TBD` cell means the proof has not been run or not
yet recorded.

Scope: milestone v11.0, Phases 70–76 (`.planning/ROADMAP.md` Phase 76, READ
2026-12-01). Phase 76's goal is "Runbook, receipts and a verification export
merged and referenced; sibling review of the template" (same file, READ
2026-12-01). Its two success criteria are (1) runbook plus dated receipts
merged and linked from the README, and (2) sibling review recorded, or
`BLOCKED` with a stated reason per v10 precedent (same file, READ 2026-12-01).
Live evidence is kept outside the repo and cited by date
(`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01): this export cites
receipts and run ids, it never commits them.

Conventions (from the evidence template, READ 2026-12-01):
- `TBD — owner closes` = not yet run or not yet recorded by the owning lane.
  Not filler, not a pass.
- Dates are `YYYY-MM-DD`; hashes are full `sha256:` digests unless the receipt
  format says otherwise (same file, READ 2026-12-01).
- "Run id" means the workflow or harness run identifier that produced the
  proof, not a plan id (same file, READ 2026-12-01).
- No host-local absolute paths in committed text: placeholders
  (`<workspace>`, `<state-dir>`, `<receipt-dir>`) stand for real paths at
  run time (`scripts/check/host-paths.mjs`, READ 2026-12-01).
- No product claims beyond the evidence (Phase 70 rule,
  `.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01).

## 0. v11.0 acceptance citations and tree deploy steps (every row below)

Every exported row states the v11.0 acceptance citation and the tree deploy
steps that produced it, so the reviewer does not need this section open to
read a row. The contract is:

- Acceptance citation: the Roadmap phase success criteria for the phase,
  quoted by number, plus the evidence-template section letter for that phase.
  Roadmap citations are `.planning/ROADMAP.md` (READ 2026-12-01); template
  citations are `docs/verification-evidence/phase-70-76-evidence-template.md`
  (READ 2026-12-01).
- Tree deploy steps: `npm ci`, then `npm run build`, from the checkout root
  (README.md "Prepare the checkout and runtime", READ 2026-12-01), then the
  phase's own script or suite command named in the row, run on the v11.0 tree
  at the recorded commit. The commit under test is `TBD — owner closes` per
  row until the export is closed. Live runs additionally require rootless
  Podman 5.x, the OpenShell gateway, and the provisioned stacks named in the
  runbook preconditions (`runbook.md` section 0; `.planning/MILESTONE-CONTEXT.md`
  Limits, READ 2026-12-01), and the single shared live lock noted there.

This document performs no archive. The export flows to the archive as
follows (reference only; the archive step itself is `TBD — owner closes`):
the lane owner pastes each closed row's value plus provenance into the
evidence template, cites the outside-repo receipt by date in the phase
verification file, and references the merged export from the phase summary.
The release job owns `README.md`, `CHANGELOG.md`, and the version fields
(AGENTS.md "Versioning and release", READ 2026-12-01); this export does not
edit them.

### README wiring text (for the README owner; not applied here)

Phase 76 SC-1 requires the runbook plus dated receipts to be "linked from the
README" (`.planning/ROADMAP.md` Phase 76, READ 2026-12-01). This change does
not edit `README.md`. The exact wiring text for the README owner to apply is:

```markdown
### Verification evidence

- [Runbook](docs/verification-evidence/runbook.md): v11.0 operator runbook (Phase 76).
- [Verification export](docs/verification-evidence/verification-export.md): how phase evidence is exported and reviewed (Phase 76).
- [Phase 70–76 evidence template](docs/verification-evidence/phase-70-76-evidence-template.md): TBD cells closed by each lane owner.
```

Owner closes: `TBD — owner closes` (README edit, committer, and date). The
wiring above is not applied by Phase 76 and claims no link target beyond the
three files named in it.

## 1. How v11 runs prove Omp machine-free vs Autonogrammer on-demand

The export gate must show two opposite facts from the same tree:
Omp's load path is machine-free (no machine work exists on that path), and
Autonogrammer's path is an on-demand machine (the machine loads only when the
Autonogrammer path requests it). The tree proves both with one mechanism each,
both hermetic.

Omp machine-free — import-closure plus literal latency 0. The dormant-load
proof (`src/omp/dormant.ts`, READ 2026-12-01) proves, from the static import
closure of the extension entry (`src/omp/extension.ts`, READ 2026-12-01),
that the Omp load path carries zero machine edges, where a machine edge is
any import matching `src/machine/` or `src/autonogrammer/`, case-insensitive
(`src/omp/dormant.ts`, READ 2026-12-01). The closure must also carry the real
daemon attach edge (`src/host/attach`, the import the extension entry
actually carries as `../host/attach.js`); a closure with no attach edge is
not dormant load at all and refuses. Every other outcome — a machine edge, a
missing attach edge, or a closure that cannot be read as a string list —
fails closed with `POLICY_DENIED` and names the offending imports; the
closure is never silently extended to accommodate them (same file, READ
2026-12-01). The returned proof asserts `machineLatencyMs` as the literal 0
by construction: with no machine edge there is no import and no adapter
invocation whose latency could be measured, so the value is asserted, never
timed (`src/omp/dormant-types.ts`, READ 2026-12-01).

Autonogrammer on-demand — request, ready, attach, exec, teardown, exactly
once per call. Every desktop tool call is admitted through one cycle:
`requestMachine` (validate first, gate second), then start, mark-ready,
attach, exec, and teardown exactly once per call, with one audit record per
call (`src/desktop/tools.ts` header, READ 2026-12-01). A field error throws
`SCHEMA_INVALID`; a false gate decision throws `REALM_NOT_ACTIVE`
(retryable); a forged host throws `POLICY_DENIED`; a non-ready machine is
refused at both layers with the same code (same file, READ 2026-12-01). An
unavailable machine therefore never yields a frame, a click, or a launch:
the screenshot tool returns the one diagnostic shape and never a fake frame
(same file, READ 2026-12-01). The consumer side lives outside this repo
(same file, READ 2026-12-01; D-v11-4,
`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01).

The export gate reads the two facts as a pair:

| Export row | Acceptance citation | How to reproduce from the tree | Closed value |
|---|---|---|---|
| Omp import closure carries zero machine edges and the real attach edge | Phase 73 acceptance via `docs/architecture/desktop-detection-contract.md` minimum-viable spec (`.planning/70-VERIFICATION.md` G4, READ 2026-12-01); evidence template section (d) close rule (template, READ 2026-12-01) | `npm ci`, `npm run build`, then run the Omp dormant hermetic suite named in the row's provenance; inspect the returned proof: `machineImports` empty, `attachServed` true | `TBD — owner closes` |
| `machineLatencyMs` literal 0, asserted never timed | Same as above | Same command as above; no timer is present in `proveDormantLoad` (`src/omp/dormant.ts`, READ 2026-12-01) | `TBD — owner closes` |
| Autonogrammer machine loads only on request; one admitted cycle and one audit record per call | Phase 73 close rule: contract doc merged plus hermetic join tests proving the tools round-trip through the dispatcher with audit lines (template section (d), READ 2026-12-01) | `npm ci`, `npm run build`, then run the desktop join tests (`test/desktop/desktop.test.js` compiled, 16 hermetic join tests per `.planning/phases/73-autonogrammer-interface/73-SUMMARY.md`, READ 2026-12-01); each call leaves exactly one `{tool, sessionId, code, ts}` record (`src/desktop/tools.ts`, READ 2026-12-01) | `TBD — owner closes` |
| Unavailable machine never yields a fake frame, click, or launch | Phase 73 close rule (template section (d), READ 2026-12-01) | Same join tests; the unavailable screenshot carries the one diagnostic shape `{code: "REALM_NOT_ACTIVE", reason, retryable}` (`src/desktop/tools.ts`, READ 2026-12-01) | `TBD — owner closes` |
| Omp machine-free confirmed independently of Autonogrammer readiness | Phase 71–73 boundary: Op dormant proof needs no machine or adapter (`.planning/phases/71-display-transport/71-SUMMARY.md`, READ 2026-12-01, as the Phase 71 hermetic slice) | Same dormant suite as row 1; the proof is pure and synchronous with no I/O, no environment access, and no adapter invocation (`src/omp/dormant.ts`, READ 2026-12-01) | `TBD — owner closes` |

CLOSED checklists (never fill them with invented data; paste the receipt
provenance into each cell instead):

```markdown
## Omp machine-free (CLOSED checklist — paste receipts, do not invent)

- [ ] Machine-edge scan: closure matches "src/machine/" or "src/autonogrammer/" -> paste offending imports or "empty" here: TBD — owner closes
- [ ] Attach edge: closure carries "src/host/attach" -> paste proof field here: TBD — owner closes
- [ ] machineLatencyMs: paste returned value (must be the literal 0): TBD — owner closes
- [ ] Suite command + pass count + commit: TBD — owner closes
- [ ] Outside-repo receipt (run id + date): TBD — owner closes
```

```markdown
## Autonogrammer on-demand (CLOSED checklist — paste receipts, do not invent)

- [ ] One admitted cycle per call (request -> teardown): paste audit refs here: TBD — owner closes
- [ ] One audit record per call (admitted, refused, unavailable): paste refs here: TBD — owner closes
- [ ] Unavailable diagnostic shape, no fake frame: paste result here: TBD — owner closes
- [ ] Suite command + pass count + commit: TBD — owner closes
- [ ] Outside-repo receipt (run id + date): TBD — owner closes
```

## 2. Per-phase export tables (copy-paste reproducible shapes)

Each phase table keeps the template's columns and factors each row into:
value, provenance, acceptance citation, and tree deploy steps. Copy the table,
fill the `CLOSED` checklist below it, and cite the outside-repo receipt by
date. The template's per-phase tables are the authoritative shapes
(`docs/verification-evidence/phase-70-76-evidence-template.md`, READ
2026-12-01); this section never invents a value to fill one.

### (a) Phase 70 — Image proof

Acceptance citations: ROADMAP Phase 70 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — image rebuild-verified from pinned digests with no floating
tags, plus screenshot receipt dated with the image digest; template close rule
(section (a), READ 2026-12-01). Hermetic base: the rebuild anchor
(`packagesManifest.sha256` equals the canonical manifest, tampering any
recorded digest fails closed naming the entry; `.planning/70-VERIFICATION.md`,
READ 2026-12-01).

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Image digest (pinned, rebuild-verified) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, `npm run build`, then the desktop image hermetic suite plus two builds byte-compared (`.planning/70-VERIFICATION.md`, READ 2026-12-01) |
| Screenshot hash (`sha256:`) | `TBD — owner closes` | `TBD — owner closes` | Same, plus `node scripts/check/desktop-screenshot.mjs` on the Xvfb capture to an outside-repo receipt (same file, READ 2026-12-01) |
| Screenshot date (`YYYY-MM-DD`) | `TBD — owner closes` | `TBD — owner closes` | Same as above; date is the sidecar UTC day (script header, READ 2026-12-01) |
| Volume layout — workspace mount | `TBD — owner closes` | `TBD — owner closes` | Hermetic volume-block check (`.planning/70-VERIFICATION.md` criterion 3, READ 2026-12-01) |
| Volume layout — realm state dir mount | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Volume layout — scratch / tmpfs | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Volume layout — orphan cleanup approach | `TBD — owner closes` | `TBD — owner closes` | Same as above; reconcile plus delete-on-destroy plus startup reap (same file, READ 2026-12-01) |
| Volume layout — quota approach | `TBD — owner closes` | `TBD — owner closes` | Same as above; `du`-based 5 GiB default cap marked enforced in Phase 75 (same file, READ 2026-12-01) |

CLOSED checklist:

```markdown
## Phase 70 (CLOSED — paste receipts, do not invent)

- [ ] Two builds byte-identical (paste both build digests): TBD — owner closes
- [ ] Screenshot gate verdict pass (paste geometry + PNG bytes + distinct-RGB count): TBD — owner closes
- [ ] Volume declaration block (paste the VOLUME DECLARATION object): TBD — owner closes
- [ ] Outside-repo receipt (window + date): TBD — owner closes
```

### (b) Phase 71 — Attach receipt

Acceptance citations: ROADMAP Phase 71 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — one live attach from the loopback stack completes with a
versioned receipt recording policy decision, token, and timeout; denied
attach refused with a catalogue code and audited; template close rule
(section (b), READ 2026-12-01). Hermetic base: control-socket-only transport,
token binding, versioned receipt (`.planning/phases/71-display-transport/71-SUMMARY.md`,
READ 2026-12-01).

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Attach transport (daemon/control path or declared port) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, `npm run build`, then the desktop-attach suite (`test/runtime/desktop-attach.test.js` compiled, READ via Phase 71 summary 2026-12-01) |
| Receipt version | `TBD — owner closes` | `TBD — owner closes` | Same; receipt schema version is 1 (`scripts/check/desktop-attach-receipt.mjs`, READ 2026-12-01) |
| Policy decision (allow / deny + reason) | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Token id (kid / token identifier, no secret) | `TBD — owner closes` | `TBD — owner closes` | Same as above; only the sha256 hash is ever persisted (script header, READ 2026-12-01) |
| Timeout (`ms`) | `TBD — owner closes` | `TBD — owner closes` | Same as above; probe budget is three 30 s probes via `DESKTOP_ATTACH_TIMEOUT_MS` (Phase 71 summary, READ 2026-12-01) |
| Denied-attach catalogue code (no/invalid token) | `TBD — owner closes` | `TBD — owner closes` | Same as above; refusal pins are hermetic, live denied probe deferred (Phase 71 summary, READ 2026-12-01) |
| Denied-attach audit ref | `TBD — owner closes` | `TBD — owner closes` | Same as above |

CLOSED checklist:

```markdown
## Phase 71 (CLOSED — paste receipts, do not invent)

- [ ] Receipt record (paste --session-id, --correlation-id, --policy-decision, --token-hash, --timeout-ms): TBD — owner closes
- [ ] Sidecar verdict + date (paste here): TBD — owner closes
- [ ] Denied-attach code + audit ref (paste here): TBD — owner closes
- [ ] Live window (run id + date): TBD — owner closes
```

### (c) Phase 72 — Injection trace

Acceptance citations: ROADMAP Phase 72 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — injected input lands in the session, refused without token;
template close rule (section (c), READ 2026-12-01). Hermetic base:
monotonic-seq FIFO queue, cap drop-oldest, gate order `POLICY_DENIED` then
`REALM_NOT_ACTIVE` then `TOOL_TIMEOUT` retryable
(`.planning/phases/72-input-path/72-SUMMARY.md`, READ 2026-12-01).

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Capability used (scope / tool name) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, `npm run build`, then `node --test dist/test/input/input.test.js` (Phase 72 summary, READ 2026-12-01) |
| Session id | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Audit line ref (injection, valid capability) | `TBD — owner closes` | `TBD — owner closes` | Same as above; every injection audited with session id (template close rule, READ 2026-12-01) |
| Refusal code without token (`POLICY_DENIED`) | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Audit line ref (refusal, no token) | `TBD — owner closes` | `TBD — owner closes` | Same as above |

CLOSED checklist:

```markdown
## Phase 72 (CLOSED — paste receipts, do not invent)

- [ ] Land case (paste capability + session id + audit ref): TBD — owner closes
- [ ] Refusal case (paste POLICY_DENIED + audit ref): TBD — owner closes
- [ ] Live session proof (run id + date): TBD — owner closes
```

### (d) Phase 73 — Tool round-trips

Acceptance citations: ROADMAP Phase 73 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — contract doc merged plus hermetic join tests proving the tools
round-trip through the dispatcher with audit lines; no Autonogrammer-side
code in this repo; template close rule (section (d), READ 2026-12-01).
Hermetic base: 16 join tests; unavailable screenshot never a fake frame
(`.planning/phases/73-autonogrammer-interface/73-SUMMARY.md`, READ 2026-12-01).

| Tool | Round-trip result | Audit line ref (per call) | Ready / unavailable state | Provenance | Tree deploy steps |
|---|---|---|---|---|---|
| `screenshot` | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `{code: "REALM_NOT_ACTIVE", reason, retryable}` (`src/desktop/tools.ts`, READ 2026-12-01) | `TBD — owner closes` | `npm ci`, `npm run build`, then the desktop join tests (Phase 73 summary, READ 2026-12-01) |
| `input` | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `TBD — owner closes` | `TBD — owner closes` | Same as above |
| `launch` (app launch) | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `TBD — owner closes` | `TBD — owner closes` | Same as above; unknown app id is `SCHEMA_INVALID` (`src/desktop/tools.ts`, READ 2026-12-01) |

CLOSED checklist:

```markdown
## Phase 73 (CLOSED — paste receipts, do not invent)

- [ ] screenshot ready + unavailable (paste both descriptors): TBD — owner closes
- [ ] input land + refusal (paste both audit refs): TBD — owner closes
- [ ] launch allow + unknown-id refusal (paste both refs): TBD — owner closes
- [ ] Consumer out-of-scope statement (paste contract doc ref): TBD — owner closes
```

### (e) Phase 74 — Viewer flow

Acceptance citations: ROADMAP Phase 74 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — viewer flow documented and exercised once against the live
stack with a named credential; session lock and timeout behaviour
demonstrated; template close rule (section (e), READ 2026-12-01). No Phase 74
summary file exists in the tree; nothing beyond the Roadmap row and the
template is claimed here.

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Credential name (named credential, no shared secrets in logs) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, `npm run build`, then the viewer hermetic suite named in the phase provenance (suite name `TBD — owner closes`) |
| Viewer flow doc ref | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Lock behaviour outcome (demonstrated) | `TBD — owner closes` | `TBD — owner closes` | Same as above; see `runbook.md` section 5 (READ 2026-12-01) |
| Timeout behaviour outcome (demonstrated) | `TBD — owner closes` | `TBD — owner closes` | Same as above |

CLOSED checklist:

```markdown
## Phase 74 (CLOSED — paste receipts, do not invent)

- [ ] Credential name (paste name only, never a secret): TBD — owner closes
- [ ] Lock behaviour (paste outcome + date): TBD — owner closes
- [ ] Timeout behaviour (paste outcome + date): TBD — owner closes
- [ ] Live exercise (run id + date): TBD — owner closes
```

### (f) Phase 75 — Hardening

Acceptance citations: ROADMAP Phase 75 SC (`.planning/ROADMAP.md`, READ
2026-12-01) — desktop threat-model rows merged with per-row evidence;
redaction tests prove screen pixels and content never land in audit lines or
logs; orphan cleanup plus quota proof runs green; A10 verdict recorded;
template close rule (section (f), READ 2026-12-01). Hermetic base: 19 frozen
rows with per-row evidence, screen-audit denial of raw PNG, pcap base64,
data-URI, screen-keyed hash, and long-base64, and clipboard denied-by-default
(commit `9112014` on the feature branch, READ 2026-12-01).

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Threat-model desktop row(s) merged (row id + merge ref) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, `npm run build`, then the harden hermetic suites (`test/harden/` compiled, READ via commit `9112014` 2026-12-01) |
| Per-row evidence ref (one per merged row) | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| Redaction proof — screen pixels/content absent from audit lines | `TBD — owner closes` | `TBD — owner closes` | Same as above; `assertScreenAbsent` surface (harden commit message, READ 2026-12-01) |
| Redaction proof — screen pixels/content absent from logs | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| No-clipboard-exfil default enforcement ref | `TBD — owner closes` | `TBD — owner closes` | Same as above; `clipboardTransfer` denied-by-default (harden commit message, READ 2026-12-01) |
| Orphan-cleanup run id | `TBD — owner closes` | `TBD — owner closes` | Same as above; live run promised by ROADMAP SC 3 (`.planning/ROADMAP.md`, READ 2026-12-01) |
| Quota run id | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| A10 verdict (recorded) | `TBD — owner closes` | `TBD — owner closes` | Same as above; verdict text pasted, never paraphrased |

CLOSED checklist:

```markdown
## Phase 75 (CLOSED — paste receipts, do not invent)

- [ ] Threat rows merged (paste row ids + merge refs): TBD — owner closes
- [ ] Redaction proofs, audit + logs (paste refs): TBD — owner closes
- [ ] Clipboard default (paste ref): TBD — owner closes
- [ ] Orphan-cleanup run id + quota run id: TBD — owner closes
- [ ] A10 verdict (paste verbatim): TBD — owner closes
```

### (g) Phase 76 — This export (template adoption notes)

Acceptance citations: ROADMAP Phase 76 SC 1 and SC 2
(`.planning/ROADMAP.md`, READ 2026-12-01) — runbook plus dated receipts
merged and linked from the README; sibling review recorded, or `BLOCKED`
with a stated reason per v10 precedent; template close rule (section (g),
READ 2026-12-01). This change (runbook plus this export) is the hermetic
half of SC 1; the README link and the dated receipts remain owner actions.

| Evidence item | Value | Provenance | Tree deploy steps |
|---|---|---|---|
| Runbook merged (path + commit/PR ref) | `TBD — owner closes` | `TBD — owner closes` | `npm ci`, then `npm run check:docs` (host-paths, agents-sync, default-mode; `package.json`, READ 2026-12-01) |
| Dated receipts merged (paths + dates) | `TBD — owner closes` | `TBD — owner closes` | Same as above; receipts live outside the repo and are cited by date (`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01) |
| Verification export merged (path + commit/PR ref) | `TBD — owner closes` | `TBD — owner closes` | Same as above |
| README link to runbook/receipts | `TBD — owner closes` (wiring text in section 0; not applied here) | `TBD — owner closes` | README owner applies the section-0 text; release job owns version fields (AGENTS.md, READ 2026-12-01) |
| Template adoption notes (this template applied to a real gate) | `TBD — owner closes` | `TBD — owner closes` | Same as row 1 |
| Sibling review — reviewer / program | `TBD — owner closes` | `TBD — owner closes` | Same as row 1 |
| Sibling review — outcome (adopted / BLOCKED + reason) | `TBD — owner closes` (see section 3 for the BLOCKED precedent and the rule) | `TBD — owner closes` | Same as row 1 |
| Sibling review — template fixes demanded (with merge refs) | `TBD — owner closes` | `TBD — owner closes` | Same as row 1 |

CLOSED checklist:

```markdown
## Phase 76 (CLOSED — paste receipts, do not invent)

- [ ] Runbook merged (paste path + commit/PR): TBD — owner closes
- [ ] Dated receipts (paste window + dates): TBD — owner closes
- [ ] This export merged (paste path + commit/PR): TBD — owner closes
- [ ] README link (paste README section + date): TBD — owner closes
- [ ] Sibling review (paste reviewer + outcome, or BLOCKED + reason): TBD — owner closes
```

## 3. Sibling-review outcome (v10 BLOCKED precedent)

The template under review is `docs/verification-template/` (READ 2026-12-01).
Its sibling-adoption page records what counts as an adoption: one record per
sibling program applying the template to a real gate, with `sibling`, `gate`,
`ref` (commit, PR, or workflow run proving the gate ran, not a plan to run
it), `date`, and `deltas demanded` with merge links
(`docs/verification-template/SIBLING-ADOPTION.md`, READ 2026-12-01). A plan,
an open question, or an unrelated hit is not an adoption (same file, READ
2026-12-01).

v10 precedent (verbatim rule, restated): the adoption search as of 2026-11-29
found no sibling program that had applied the template to a real gate —
Agent-substrate referred to the method only as an open planning question, not
an applied gate, and Claude-ultrathink hits were unrelated
(`docs/verification-template/SIBLING-ADOPTION.md`, READ 2026-12-01; mirrored
in `docs/verification-template/README.md` "Wave B verdict", READ 2026-12-01).
Per the honesty rule this was recorded as BLOCKED, not claimed: Phase 65
SC-1 stays open until a real adoption lands (same files, READ 2026-12-01).

v11 outcome rule (applied to Phase 76 SC-2): the reviewer fills exactly one
of the two rows below and leaves the other untouched. Either way the row
states its acceptance citation (`ROADMAP.md` Phase 76 SC 2, READ 2026-12-01)
and its tree deploy steps (`npm ci`, `npm run build`, `npm run check:docs`;
`package.json`, READ 2026-12-01).

| Outcome | Record | Acceptance citation | Tree deploy steps |
|---|---|---|---|
| Adopted | Sibling, gate, ref, date, deltas demanded, each linked to a merged commit in `docs/verification-template/` (fix-back rule, `SIBLING-ADOPTION.md`, READ 2026-12-01) | Phase 76 SC 2 first half (`.planning/ROADMAP.md`, READ 2026-12-01) | `npm ci`, `npm run build`, `npm run check:docs`; all READ 2026-12-01 |
| BLOCKED | Verdict `BLOCKED`, the search date `YYYY-MM-DD`, what was searched (repos, issues, adoption notes), and the negative finding stated plainly, with no pass claimed (`SIBLING-ADOPTION.md` negative-baseline pattern, READ 2026-12-01) | Phase 76 SC 2 second half (`.planning/ROADMAP.md`, READ 2026-12-01) | Same as above |

Current v11 cell: `TBD — owner closes`. A sibling-review placeholder that
stays `TBD — owner closes` is an open item, not a pass (evidence template
section (g) close rule, READ 2026-12-01). The fix-back rule binds any
adopted outcome: the template fix lands in `docs/verification-template/`
first, the delta is recorded in the adoption record, and the worked failure
examples stay truthful to the scripts and workflows they document
(`SIBLING-ADOPTION.md`, READ 2026-12-01).

## 4. Export gate (how a reviewer closes this document)

1. Re-run `npm run check:docs` from the checkout root, then the per-phase
   suite command named in the row being closed. The check scans the
   published docs for host-local absolute paths, runs the AGENTS.md and
   CLAUDE.md sync check, and scans for stale statements about the default
   policy mode (`package.json` `check:docs`, READ 2026-12-01). On failure,
   fix the offending line; do not widen the scanner.
2. Paste the value and its provenance into the template cell (evidence
   template, READ 2026-12-01), then paste the same provenance into the
   CLOSED checklist. A value without provenance is still `TBD` (template
   rule, READ 2026-12-01).
3. Keep receipts outside the repo and cite them by date in the phase
   verification file (`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01).
   Never commit a receipt path with a host-local absolute prefix.
4. Record the sibling-review outcome (section 3) or `BLOCKED` with its
   reason. Never claim an outcome that the search did not produce.
5. Leave `README.md`, `CHANGELOG.md`, and the version fields untouched:
   the release job owns them (AGENTS.md "Versioning and release", READ
   2026-12-01). This export references the archive flow (section 0) and
   does not perform it.

Fail-closed rule for this document: if a check or proof cannot run, the
bundle is reported as failed with a finding naming the check, rather than
published. A `TBD` cell is never promoted to a pass by prose.

## 5. Live debt

Deferred live proofs (Phases 71/72/73) are tracked in the generated
live-debt register, [`docs/verification-evidence/live-debt.md`](live-debt.md):
a generated register (never hand-kept), updated from receipts only, where a
proven receipt flips an entry to closed-by-receipt without deleting it,
and unlisted debt blocks audit-close (Phase 78, D78-5). Refresh it with
the generator, never by editing totals by hand:

```sh
node scripts/check/live-debt.mjs --format markdown
```

This section claims no live-proof outcome beyond the generator entries;
receipts live outside the repo and are cited by date/run-id (Section 4).
