# Phase 70–76 Evidence Template (TEMPLATE — not the final runbook)

**Status:** `TEMPLATE` — scaffolding for Phase 76 evidence capture (SPE-41500). This document is **not** the final runbook and contains **no** live results, no product claims, and no measured metrics. Every evidence cell below is marked `TBD — owner closes` and must be filled only by the lane owner who ran the proof, citing the receipt, run id, or file that produced it. An empty/`TBD` cell means the proof has not been run or not yet recorded — never treat a `TBD` cell as a pass.

**Scope:** Phases 70–76 (v11.0 Linux desktop in the sandbox, release line 0.11.x). Parallel to lane work — no product code is touched by this template, and no living metrics are recorded here.

**How to close a cell:** replace `TBD — owner closes` with the concrete value plus its provenance (receipt path, workflow run id, PR/commit, or audit-line ref). Keep the provenance next to the value; a value without provenance is still `TBD`.

**Conventions:**
- `TBD — owner closes` = not yet run / not yet recorded by the owning lane. Not filler, not a pass.
- Dates are `YYYY-MM-DD`; hashes are full `sha256:` digests unless the receipt format says otherwise.
- "Run id" = the workflow / harness run identifier that produced the proof (not a plan id).

---

## (a) Phase 70 — Image proof

Phase 70 goal: a reproducible Ubuntu LTS + xrdp + Xorg sandbox image built from the digest-pinned workflow, with a headless screenshot proving pixels.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Image digest (pinned, rebuild-verified) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Screenshot hash (`sha256:`) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Screenshot date (`YYYY-MM-DD`) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Volume layout — workspace mount | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Volume layout — realm state dir mount | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Volume layout — scratch / tmpfs | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Volume layout — orphan cleanup approach (stated here, enforced in Phase 75) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Volume layout — quota approach (stated here, enforced in Phase 75) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 70 SC): image rebuild-verified from pinned digests (no floating tags) + screenshot receipt dated with the image digest.

---

## (b) Phase 71 — Attach receipt

Phase 71 goal: the RDP channel leaves the sandbox through the daemon/control path or a declared port, with policy, tokens and timeouts; one live attach produces a versioned receipt.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Attach transport (daemon/control path or declared port) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Receipt version | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Policy decision (allow / deny + reason) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Token id (kid / token identifier, no secret) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Timeout (`ms`) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Denied-attach catalogue code (no/invalid token) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Denied-attach audit ref | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 71 SC): one live attach from the loopback stack completes with a versioned receipt recording policy decision + token + timeout; denied attach refused with a catalogue code and audited.

---

## (c) Phase 72 — Injection trace

Phase 72 goal: keyboard/mouse injection as capability-gated tools; injected input lands in the session, refused without token. Every injection audited with session id.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Capability used (scope / tool name) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Session id | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Audit line ref (injection, valid capability) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Refusal code without token (`POLICY_DENIED`) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Audit line ref (refusal, no token) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 72 SC): hermetic + live tests prove input lands with a valid capability and is refused (`POLICY_DENIED`) without one; every injection audited with session id.

---

## (d) Phase 73 — Tool round-trips

Phase 73 goal: the Autonogrammer MCP contract (screenshot, input, app launch) agreed and documented in-repo; the consumer side stays out of scope. Tools round-trip through the dispatcher with audit lines.

| Tool | Round-trip result | Audit line ref (per call) | Ready / unavailable state | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- | --- | --- |
| `screenshot` | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| `input` | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| `launch` (app launch) | `TBD — owner closes` | `TBD — owner closes` | ready: `TBD — owner closes` / unavailable: `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 73 SC): contract doc merged + hermetic join tests proving the tools round-trip through the dispatcher with audit lines; no Autonogrammer-side code in this repo.

---

## (e) Phase 74 — Viewer flow

Phase 74 goal: an operator opens the desktop through a browser/client with a named credential flow.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Credential name (named credential, no shared secrets in logs) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Viewer flow doc ref | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Lock behaviour outcome (demonstrated) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Timeout behaviour outcome (demonstrated) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 74 SC): viewer flow documented and exercised once against the live stack with a named credential; session lock/timeout behaviour demonstrated.

---

## (f) Phase 75 — Hardening rows merged + redaction proofs + orphan-cleanup/quota run ids

Phase 75 goal: threat-model desktop rows merged, screen content redacted from audit/logs, no-clipboard-exfil default enforced, persistent-volume orphan cleanup + quota proven.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Threat-model desktop row(s) merged (row id + merge ref) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Per-row evidence ref (one per merged row) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Redaction proof — screen pixels/content absent from audit lines | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Redaction proof — screen pixels/content absent from logs | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| No-clipboard-exfil default enforcement ref | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Orphan-cleanup run id | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Quota run id | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| A10 verdict (recorded) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 75 SC): desktop threat-model rows merged with per-row evidence; redaction tests prove screen pixels/content never land in audit lines or logs; orphan cleanup + quota proof runs green; A10 verdict recorded.

---

## (g) Phase 76 — Template adoption notes (incl. sibling-review placeholder)

Phase 76 goal: runbook, receipts and a verification export merged and referenced; sibling review of the template.

| Evidence item | Value | Provenance (receipt / run id) | Owner closes? |
| --- | --- | --- | --- |
| Runbook merged (path + commit/PR ref) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Dated receipts merged (paths + dates) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Verification export merged (path + commit/PR ref) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| README link to runbook/receipts | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Template adoption notes (this template applied to a real gate) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Sibling review — reviewer / program | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Sibling review — outcome (adopted / BLOCKED + reason) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |
| Sibling review — template fixes demanded (with merge refs) | `TBD — owner closes` | `TBD — owner closes` | `TBD — owner closes` |

Close rule (Phase 76 SC): runbook + dated receipts merged and linked from the README; sibling review recorded — or `BLOCKED` with a stated reason, per v10 precedent (see `docs/verification-template/SIBLING-ADOPTION.md`). A sibling-review placeholder that stays `TBD — owner closes` is an open item, not a pass.

---

## Filling checklist (for the lane owner closing this template)

- [ ] (a) Phase 70: every cell replaced from `TBD — owner closes` with a value + provenance.
- [ ] (b) Phase 71: versioned attach receipt recorded (policy decision, token id, timeout ms).
- [ ] (c) Phase 72: capability, session id, and audit line refs recorded for land + refusal.
- [ ] (d) Phase 73: per-tool audit refs with ready + unavailable states recorded.
- [ ] (e) Phase 74: credential name + lock/timeout outcomes recorded.
- [ ] (f) Phase 75: hardening rows, redaction proofs, orphan-cleanup/quota run ids, A10 verdict recorded.
- [ ] (g) Phase 76: runbook/receipts/export merged + README-linked; sibling review recorded or BLOCKED with reason.
- [ ] No cell left as bare filler: every closed cell cites the receipt, run id, or file that proves it.
