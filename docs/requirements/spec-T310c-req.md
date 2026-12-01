# Requirements spec — T310c-req (multi-slice program, feat/stage-70-desktop-image)

task_id: T310c-req / correlation 310ca0dd-c66a-4d06-83fa-3895cf985b7f.
Branch: feat/stage-70-desktop-image. Milestone v11.0 Linux desktop phases 70-76; Phase 70 proof done, PR #285 open.
INVEST: all 8 stories score 6 of 6 (req_invest_score). Duplicates: 0 pairs (req_story_duplicates).
GWT: 16 criteria, missing_gwt 0 (req_gwt_check). Testability: 16 of 16 automated, ratio 0 (req_criteria_testability).
NFR coverage: 5 of 5 kinds complete (req_nfr_coverage). Traceability: 13 of 13 covered, coverage 1.0 (req_traceability_coverage).
PII: none found. Ambiguity: 0, needs_clarification false.
Criteria live in docs/requirements/acceptance-T310c-req.md (16 numbered items, all automated).

## User stories (user.stories)

### US-137 — Slice A quality pass (estimate 5)
As a repository owner, I want touched modules raised to the production-grade quality bar with narrow regression coverage confined to those modules, so that defects fall without widening blast radius.

### US-138 — Slice B Linear/Notion programming (estimate 5)
As a program lead, I want outstanding milestones programmed as Linear issues with child issues mirrored in Notion after workspace and state resolution with duplicate prevention and complete identifier resolution, so that execution phases stay traceable without rework.

### US-139 — Slice C HITL blocking questions (estimate 2)
As a program lead, I want blocking scope, acceptance, and credential questions raised for human decision before action, so that no guess commits the program to a wrong path.

### US-140 — Slice D PRs green, ready, never merged (estimate 5)
As a repository owner, I want open pull requests brought to green continuous checks ready for owner merge with the standing review-skip conflict noted in each pull request body and no branch ever merged by automation, so that Main retains sole merge control.

### US-141 — Slice E desktop proof toward live attach (estimate 8)
As a desktop operator, I want the Linux desktop proof image advanced toward live attachment and transport strictly within the authorized phase plan, so that live control arrives incrementally without scope creep.

### US-142 — Slice F scoped loading, fail-closed (estimate 5)
As an application operator, I want the application to start cleanly without a desktop machine present and to load the machine only upon desktop connection inside the same realm driven by declared capability, so that startup stays light and failure remains closed.

### US-143 — Preserve Teba9 work, carry waiver (estimate 3)
As a repository owner, I want pre-existing uncommitted Teba9 policy corrections preserved untouched and the standing waiver items carried as blockers without relitigation, so that prior review outcomes remain intact.

### US-144 — AGENTS.md hard rules (estimate 3)
As a repository owner, I want fail-closed defaults with host shell execution, single container per session, rootless container management only, secret-free handling, Linux-only operation, and no automated merge, so that safety rules hold on every change.

## Acceptance criteria (acceptance.criteria, all automated)

See docs/requirements/acceptance-T310c-req.md: items 109 through 124 (16 items).
First pair belongs to US-137 (diff scope; suite within 600 seconds, checklist 100 percent).
Second pair belongs to US-138 (1 parent per phase, 0 duplicates; 0 guessed issues, 1 clarification entry within 24 hours).
Third pair belongs to US-139 (1 human question within 4 hours; 0 guessed defaults).
Fourth pair belongs to US-140 (checks green within 3 retries with conflict flagged; 0 automation merges).
Fifth pair belongs to US-141 (0 out-of-phase files; probe within 30 seconds on 3 attempts).
Sixth pair belongs to US-142 (startup within 60 seconds; 1 write probe, fail-closed on 1 induced failure).
Seventh pair belongs to US-143 (0 unintended changes across 5 files; 2 open waiver blockers).
Eighth pair belongs to US-144 (0 findings, 0 automation merges; 1 logged refusal within 60 seconds).

## NFRs (requirements.spec)

- NFR-P1-310c (perf): Omp startup without machine completes within 60 seconds; touched-module regression completes within 600 seconds; attach probe completes within 30 seconds on 3 consecutive attempts. Verified by A08 load/probe.
- NFR-S1-310c (security): Fail-closed on all failure paths; secret scanner reports 0 findings; no credentials in specs or logs. Verified by A10 scan.
- NFR-A1-310c (a11y): All new operator prompts expose text labels; automated label check reports 100 percent labeled controls. Verified by A08 UI check.
- NFR-I1-310c (i18n): 100 percent of new user-visible strings externalized to locale catalog; scan reports 0 embedded literals. Verified by A08 scan.
- NFR-C1-310c (compliance): 0 automation merges (100 percent human-owner merges); audit trail of merge control and waiver blockers retained 90 days. Verified by A09 review.

## Traceability
US-137 links to the first pair. US-138 links to the second pair. US-139 links to the third pair.
US-140 links to the fourth pair. US-141 links to the fifth pair. US-142 links to the sixth pair.
US-143 links to the seventh pair. US-144 links to the eighth pair.
Each NFR links to its verification check above. Coverage 1.0 per req_traceability_coverage.

## Assumptions / open clarifications
- None blocking: ambiguity 0, automated share 100 percent. Standing HITL items (credentials/mappings, L4 waiver QF-001/QF-002) are specified as criteria, not assumptions.
- Provisional: false. L4 waiver items carried as blockers per contract, not relitigated.
