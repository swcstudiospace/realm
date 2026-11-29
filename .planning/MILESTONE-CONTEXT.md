# Milestone v10.0 context: containment program

The v9.0 context is archived at `.planning/milestones/v9.0-MILESTONE-CONTEXT.md`; earlier contexts at `.planning/milestones/v{8,7,6,5,3}.0-MILESTONE-CONTEXT.md`. This file holds v10.0 only.

Scope source: the containment program brief of 2026-11-29 (PROJECT: agent-realm — prove containment, bound the footprint, template the gates; repo on the 0.9.x line at brief time, TypeScript, Omp plugin + standalone CLI/daemon, MCP and ACP surfaces) plus the owner answers recorded in the milestone kickoff (below). Planners and executors read those sources; they do not work from memory.

Trackers (assumption, per standing mapping): Linear team Spectrum Web Co; Notion Agent Task Graph collection `be3418f0`.

## Goal

Prove containment with live receipts (or narrow the claim to match the evidence), bound the persistent footprint with quotas and drills, and export the repo's verification gates as a template for the stack. Every security claim ends the milestone either proven by a versioned Podman-gated live receipt or narrowed on the record — no third outcome.

## Release line

The release line is 0.10.x. `release/milestone.json` is `{"milestone":"v9.0","minor":10}`; the minor bump alone authorizes the start of the milestone (one-number diff). `package.json`/`CHANGELOG.md` version fields belong to the release job. A phase that changes a documented contract incompatibly uses `!` in its commit subjects so the release notes list it.

## Owner decisions (2026-11-29, milestone kickoff HITL)

- **D-v10-1, start milestone v10.0** "containment program", seven phases, numbering continues at Phase 60, release line 0.10.x.
- **D-v10-2, fail-closed kept:** no phase weakens fail-closed defaults or makes advisory easier to select (brief §4). Out-of-workspace `up`/`status` refusal stays correct behavior; `realm doctor` stays informative (exits 0, names problems, is not a gate).
- **D-v10-3, Greptile skip authorized:** standing owner order — PRs merge on green CI with the Greptile gate skipped; the skip is recorded in each PR body.
- **D-v10-4, drills live:** recovery drills run live on the current release line, never mocked; a sabotage variant must prove detection.
- **D-v10-5, root provision:** provisioning the host stack (rootless engine, service account, units, image) is authorized host work outside this repo (TD-02 stays outside the repo).
- **D-v10-6, trackers existing:** Linear team Spectrum Web Co + the Notion Agent Task Graph collection; no new projects or collections.
- **D-v10-7, live-evidence rule:** a containment, latency or recovery claim is done only when a Podman-gated live run produces a versioned receipt in the style of the existing integration receipts (2026-10-31 Realm 0.3.26 on rootless Podman 5.7.1; 2026-11-13 quickstart). Unit tests support a claim; they never substitute for the live receipt. A phase that cannot run live reports "unverified live", never success.
- **D-v10-8, honesty:** no gate lowered (coverage floors, mutation, breaking-change guard all stay); secrets by env var name / path only, never content.

## Scope: seven phases (numbering continues at 60)

| Phase | Name | Brief section | Done when (from the brief) |
|-------|------|---------------|----------------------------|
| 60 | Containment proof | §Phase 1 | Receipts published; README guarantee paragraph matches them word for word; any unfixed escape is a named residual risk with a Linear issue. Includes the deliberately-misconfigured-policy fixture proving the suite catches a failure. |
| 61 | Cold-attach latency | §Phase 2 | Carried finding closed in the milestone audit with numbers (median + p95, n ≥ 20 cold and warm); SLO in `realm doctor` as a named check; CI/nightly perf regression check armed. |
| 62 | Disk quotas | §Phase 3 | Quotas live on the VPS real realms with measured defaults; a status screenshot/transcript in the PR shows per-project usage; hold rules (never evict the only checkpoint of an unfinished FSM loop, never under an active/bound session, never the most recent snapshot) proven per hold. |
| 63 | Recovery drills | §Phase 4 | Two consecutive scheduled drills pass on the current line; sabotage-run detection on record (routes to quarantine, never silent repair); host-reboot shape covered (all Realm units down, clean re-up of every bound project); failed drill files a Linear issue via the Ultrathink path. |
| 64 | Correlation ID | §Phase 5 | One real sandboxed task's actions greppable by correlation id end to end, transcript in the PR (accept id at up/bind via CLI flag + env + MCP/ACP parameter, stamp exec/watchdog/token/denial records + status; id-less sessions keep working and are marked id-less). Format consumed from claude-ultrathink Phase 4. |
| 65 | Verification template | §Phase 6 | Template merged, linked from the README contributing section, at least one sibling adoption referenced; validated against one sibling's real adoption notes; fixture-repo check (red on coverage drop, green at baseline). |
| 66 | Multi-worktree stress | §Phase 7 | Harness in nightly CI with receipts; SUMMARY states the largest N verified (start N=4, then 8); invariants hold (no double-apply, completed stages a never-re-executed prefix, checksum equality, refusals recorded not dropped); seeded double-apply fault caught. |

## Ordering and dependencies

- Phase 60 first: its transport threat-model rows (1.1) and escape suite (1.2) are the evidence base the README guarantee rewrite (1.3) and every later claim build on. Phases 61–66 are independent in code but share the live stack; the shared live lock serialises live runs, and only one live run is active at a time.
- Phase 64 consumes the correlation-id format from claude-ultrathink Phase 4; if that contract has not landed, Phase 63 compares against the `.planning/STATE.md` the loop maintains and records the dependency (brief §Phase 4).
- Phase 65 is reviewed against claude-ultrathink Phase 7 adoption notes if available; what the first adopter found unclear is fixed in the template.
- Each phase ships through the ship flow (pull request, green CI, Greptile skipped per D-v10-3, squash merge).

## Constraints for every phase

- The rules of `AGENTS.md` apply: strict TypeScript, `RealmError` with catalogue codes, a timeout on every async boundary, no silent catch, no suppression comments, `process.env` read only at the three entry edges, no new dependency without the justification/licence/maintenance check, no host-local absolute paths in committed files.
- Tests assert observable behaviour. No source-text tests. Coverage floors, the mutation workflow and the breaking-change guard stay intact (D-v10-8).
- `LICENSE`, `NOTICE` and `docs/specs/realm-spec.xml` are not modified. Version fields and `CHANGELOG.md` belong to the release job. Files under `.github/workflows/**`, `release/**` and `scripts/release/**` change only with human review.
- Clean cutover: migrate every caller and remove the obsolete code in the same pull request. No compatibility shims.
- Fail-closed is kept (D-v10-2). Live evidence is kept outside the repository and cited by date. A failed live step is recorded as failed, never relabelled as a pass.
- Destructive actions via HITL only.

## Limits

- Live phases depend on this host: rootless Podman 5.7.1, the OpenShell gateway, and the provisioned realm/realmdev stacks. An item that cannot run is reported "unverified live" with a named reason, not claimed.
- Held worktrees (`e57` WIP, `p35b` in-use, under the operator worktree root) are not touched in this program; neither is any other repo's state.
- Non-Linux platforms and non-Podman runtimes stay unverified; installing/upgrading Podman/OpenShell on the host is outside this repo (TD-02).
- Ultrathink FSM internals are consumed, never edited, by Realm phases.

## Out of scope

Weakening fail-closed defaults; touching held worktrees or other repos; Ultrathink FSM internals; anything the brief §4 excludes.

## Open owner questions

None blocking the start. SLO values, quota defaults, drill cadence and the correlation-id format are decided in-phase (GSD discuss) from measured baselines, per the brief.
