# Milestone v11.0 context: Linux desktop in the sandbox

The v10.0 context is archived at `.planning/milestones/v10.0-MILESTONE-CONTEXT.md`; earlier contexts at `.planning/milestones/v{9,8,7,6,5,3}.0-MILESTONE-CONTEXT.md`. This file holds v11.0 only.

Scope source: the owner decisions of 2026-11-30 recorded in the milestone kickoff (below). Planners and executors read those decisions; they do not work from memory.

Trackers (assumption, per standing mapping): Linear team Spectrum Web Co; Notion Agent Task Graph collection `be3418f0`.

## Goal

Ship an RDP Linux desktop inside the digest-pinned sandbox for two drivers from the start: Autonogrammer-agent programmatic control and a human browser viewer. The interface is agreed here, in this repo; the Autonogrammer consumer implementation itself is out of scope (separate program).

## Release line

The release line is 0.11.x. `release/milestone.json` is `{"milestone":"v10.0","minor":11}`; the minor bump alone authorizes the start of the milestone (one-number diff). `package.json`/`CHANGELOG.md` version fields belong to the release job. A phase that changes a documented contract incompatibly uses `!` in its commit subjects so the release notes list it.

## Owner decisions (2026-11-30, milestone kickoff)

- **D-v11-1, start milestone v11.0** "Linux desktop in the sandbox", seven phases, numbering continues at Phase 70, release line 0.11.x.
- **D-v11-2, RDP stack:** xrdp; heaviest option, chosen.
- **D-v11-3, drivers from the start:** both Autonogrammer-agent programmatic control AND human browser viewer from the start.
- **D-v11-4, Autonogrammer boundary:** Autonogrammer is a separate consumer program (OUT OF SCOPE — work only in this repo, agree the interface here).
- **D-v11-5, mechanics:** new milestone v11 (release line 0.11.x), Linear epic + phase children + Notion mirrors as v10.
- **D-v11-6, standing orders carry over:** Greptile skip authorized, green CI, fail-closed kept, no host secrets, Linux/Podman-only.
- **D-v11-7, distro (HITL 2026-11-30):** Ubuntu LTS as the RDP host (mature session lock/timeout, automation tooling fit); RDP transport settled in the first HITL round.
- **D-v11-8, persistence (HITL 2026-11-30, overrides ephemeral default):** persistent workspace volumes across desktop sessions (not ephemeral); requires orphan cleanup + quota handling, proven in Phase 70/75. Clipboard/file transfer stay denied by default; no GPU/audio.
- **D-v11-9, drive model + tracker mapping (HITL 2026-11-30):** Autonogrammer drives Realm-owned desktop sessions via the Realm session API behind existing capability gating and audit (no Omp passthrough, no queued-only mode). Delivery tracking is this v11 epic + Phase 70–76 children; the Ultrathink planning graph `ut-db33b13dd1-83768935` (nodes n1–n7 + sub-issues) is the planning workflow, a distinct tracker family linked by topic, not by parentage.

## Scope: seven phases (numbering continues at 70)

| Phase | Name | Done when |
|-------|------|-----------|
| 70 | RDP desktop image proof (xrdp+Xorg in sandbox image via digest workflow; headless screenshot proves pixels) | Image builds reproducibly, screenshot receipt, no product claims beyond. |
| 71 | Display transport (RDP channel out of the sandbox through the daemon/control or a declared port; policy, tokens, timeouts) | One live attach with versioned receipt. |
| 72 | Input path (keyboard/mouse injection as capability-gated tools) | Injected input lands in the session, refused without token. |
| 73 | Autonogrammer interface (MCP tools: screenshot, input, app launch; contract agreed; consumer side out of scope) | Contract doc + hermetic join tests. |
| 74 | Human viewer (browser/client access, auth) | Operator opens the desktop with a named credential flow. |
| 75 | Hardening (threat-model desktop rows, audit redaction of screen content, no-clipboard-exfil default) | Rows merged + A10 verdict. |
| 76 | Docs + verification export (runbook, receipts, sibling review of the template) | Merged + referenced. |

## Ordering and dependencies

- Phase 70 first: the reproducible xrdp+Xorg image plus the headless-screenshot receipt is the evidence base every later phase builds on. Phases 71–76 are independent in code but share the live stack; the shared live lock serialises live runs, and only one live run is active at a time.
- Phase 73 agrees the Autonogrammer MCP contract (screenshot, input, app launch); the consumer side stays out of scope per D-v11-4.
- Phase 75's threat-model rows cover the desktop attack surface introduced by Phases 70–74; its A10 verdict gates the milestone's security claim.
- Each phase ships through the ship flow (pull request, green CI, Greptile skipped per D-v11-6, squash merge).

## Constraints for every phase

- The rules of `AGENTS.md` apply: strict TypeScript, `RealmError` with catalogue codes, a timeout on every async boundary, no silent catch, no suppression comments, `process.env` read only at the three entry edges, no new dependency without the justification/licence/maintenance check, no host-local absolute paths in committed files.
- Digest-pinned image workflow: the desktop image builds reproducibly from pinned digests; no floating tags in the build path.
- Fail-closed is kept (D-v11-6). No runtime network by default; the display transport is the gated exception, with policy, tokens and timeouts.
- Unprivileged uid: the desktop session runs unprivileged; no host secrets in the image, env, or committed files (name/path only, never content).
- Tests assert observable behaviour. No source-text tests. Coverage floors, the mutation workflow and the breaking-change guard stay intact.
- `LICENSE`, `NOTICE` and `docs/specs/realm-spec.xml` are not modified. Version fields and `CHANGELOG.md` belong to the release job. Files under `.github/workflows/**`, `release/**` and `scripts/release/**` change only with human review.
- Clean cutover: migrate every caller and remove the obsolete code in the same pull request. No compatibility shims.
- Live evidence is kept outside the repository and cited by date. A failed live step is recorded as failed, never relabelled as a pass.
- Destructive actions via HITL only.
- Linux/Podman-only (D-v11-6).

## Limits

- Live phases depend on this host: rootless Podman 5.7.1, the OpenShell gateway, and the provisioned realm/realmdev stacks. An item that cannot run is reported "unverified live" with a named reason, not claimed.
- Held worktrees (`e57` WIP, `p35b` in-use, under the operator worktree root) are not touched in this program; neither is any other repo's state.
- Non-Linux platforms and non-Podman runtimes stay unverified; installing/upgrading Podman/OpenShell on the host is outside this repo (TD-02).
- Ultrathink FSM internals are consumed, never edited, by Realm phases.

## Out of scope

The Autonogrammer consumer implementation (separate program; this milestone agrees the interface only); weakening fail-closed defaults; touching held worktrees or other repos; Ultrathink FSM internals; anything the brief §4 excludes.

## Open owner questions

None blocking the start. Screenshot dimensions/format, token lifetimes, the named credential flow for the human viewer, and the MCP tool shapes are decided in-phase (GSD discuss) from measured baselines, per the brief.
