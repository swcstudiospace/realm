# UX Spec — T310c multi-slice program operator surfaces (tokens 1.2.0)

**Task:** `T310c-ux` · **Correlation:** `310ca0dd-c66a-4d06-83fa-3895cf985b7f` · **Capability:** `ux.spec`
**Fidelity:** lofi (ASCII wireframes; no Figma available) · **Provisional:** true (no brand guide; system default theme only)
**Tokens:** `docs/ux/tokens.json` (unchanged this task; 31 tokens, 0 new, 0 removed) · **A11y sheet:** `docs/ux/a11y-T310c-ux.md`
**Scope:** four operator surfaces for the T310c program on branch `feat/stage-70-desktop-image`: HITL blocking-question prompt (Slice C), desktop attach/transport status (Slice E), scoped-loading disconnected boot (Slice F), and the program status board (Slices A/B/D + waiver/safety). CLI/text-first surfaces; color never the sole cue (principle: text first, color second). Reuses existing design-system components only — no new components, no brand changes, no token changes (L2).

## SCR-T310cHitlPrompt — blocking-question prompt

**Question answered:** what is blocked, who must decide, and what happens on resume?
**Flows:** raise-question, await-answer, resume-cited.
**AC refs:** AC-112, AC-113, AC-114.

```
┌─ [ds/BlockedNotice] ─────────────────────────┐
│ BLOCKED — owner decision required             │
│ Q-### <one-line question>                     │
│ context: <facts only, no guesses>             │
│ [acknowledge: hitl-acknowledge 44x120]        │
│ answer ref: <id> (hitl-answer-ref-link 24x200)│
└──────────────────────────────────────────────┘
```

- `default`: blocked block with question id, one-line question, facts-only context, acknowledge control. Never rendered green/pass.
- `loading`: `question: recording …` (progress text).
- `error.blocked-unanswered`: work paused, question open, 0 guessed actions taken.
- `error.guess-refused`: guessed action refused, closed, 1 logged refusal.
- `empty.no-questions`: `no open questions` text line (empty is not blank).
- `success`: answer recorded with cited answer id, 0 guessed defaults open, resumption cites id.
- **Components:** `ds/BlockedNotice@1.0`.
- **Focus order:** `question-heading`, `hitl-acknowledge`, `hitl-answer-ref-link`.
- **A11y:** target WCAG-2.2-AA; min_contrast 6.47 (error text `#b91c1c` on `#ffffff`, this run).

## SCR-T310cDesktopAttach — live attach + transport probe

**Question answered:** is the desktop attached and is transport healthy?
**Flows:** attach-request, probe-health, fail-closed-refusal.
**AC refs:** AC-117, AC-118, AC-120.

```
┌─ [ds/StatusReadout] ─────────────────────────┐
│ [ATTACHED]/[DETACHED]  realm-desktop-proof    │
│ transport: probe <n>/3 within 30 s            │
│ write-probe: 1 ok / fail-closed, 0 bypass     │
│ [retry: attach-retry 44x120]                  │
└──────────────────────────────────────────────┘
```

- `default`: label line (`ATTACHED`/`DETACHED` text + `●`/`○` shape cue) + transport line + write-probe line.
- `loading`: `attach: probing transport …` (progress text).
- `error.attach-failed`: `DETACHED` + cause code; never green; 0 out-of-phase files implied by scope note.
- `error.probe-timeout`: round-trip exceeded 30 s; closed refusal, no partial attach.
- `empty.no-machine`: `DETACHED` + `no desktop machine loaded` (empty is not blank).
- `success`: attached + 3/3 probes within 30 s + 1 write probe ok.
- **Components:** `ds/StatusReadout@1.0`, `ds/NoticeBanner@1.0`.
- **Focus order:** `attach-status`, `attach-retry`, `probe-detail`.
- **A11y:** target WCAG-2.2-AA; min_contrast 6.47.

## SCR-T310cBootDisconnected — scoped-loading boot without machine

**Question answered:** did the app start cleanly with no machine, and what is desktop state?
**Flows:** start-clean, report-disconnected, refuse-closed.
**AC refs:** AC-119, AC-124.

```
┌─ [ds/StatusReadout] ─────────────────────────┐
│ STARTED  Omp, no machine (≤60 s)              │
│ desktop: DISCONNECTED ○ (machine loads only   │
│   on Autonogrammer connect, same Realm)       │
│ [connect: boot-retry-connect 44x140]          │
└──────────────────────────────────────────────┘
```

- `default`: started line + `DISCONNECTED` desktop line + lazy-load note.
- `loading`: `boot: starting without machine …` (progress text).
- `error.startup-blocked`: startup refused closed with code; no partial write.
- `error.refusal-logged`: 1 logged refusal within 60 s.
- `empty.no-machine`: `DISCONNECTED` + `machine not loaded` (normal cold state, not failure).
- `success`: startup ≤60 s, desktop reported disconnected, 0 machine dependency.
- **Components:** `ds/StatusReadout@1.0`, `ds/NoticeBanner@1.0`.
- **Focus order:** `boot-status`, `boot-retry-connect`, `desktop-state`.
- **A11y:** target WCAG-2.2-AA; min_contrast 6.47.

## SCR-T310cProgramStatus — quality / Linear / PR / waiver / safety board

**Question answered:** is each program slice green, and what still blocks?
**Flows:** check-slice, confirm-no-merge, carry-blocker.
**AC refs:** AC-109, AC-110, AC-111, AC-115, AC-116, AC-121, AC-122, AC-123.

```
┌─ [ds/StatusReadout] ─────────────────────────┐
│ Slice A quality: PASS (touched modules only)  │
│ Slice B Linear/Notion: 1 parent/phase, 0 dupes │
│ Slice D PRs: green ≤3 retries, 0 auto-merges  │
│ Waiver QF-001/QF-002: 2 open blockers         │
│ Safety AGENTS.md: 0 findings (program-phase-   │
│   link 24x200 per row)                        │
└──────────────────────────────────────────────┘
```

- `default`: one text-labeled row per slice + waiver row + safety row; blocked rows use `ds/BlockedNotice` styling (never green).
- `loading`: `board: collecting slice status …`.
- `error.ci-red`: failing slice named with check + retry count; conflict flag noted.
- `error.merge-attempt`: automation merge refused; control stays with Main.
- `empty.no-phases`: `no programmed phases` text line.
- `success`: all slices green-ready, 0 automation merges, 2 waiver blockers carried open.
- **Components:** `ds/StatusReadout@1.0`, `ds/BlockedNotice@1.0` (waiver rows).
- **Focus order:** `board-heading`, `program-phase-link`, `waiver-row`.
- **A11y:** target WCAG-2.2-AA; min_contrast 6.47.

## Token decision

No token changes: `scripts/ux_tokens.py` PASS 0 findings (all pairs ≥6.47), bun twin ok. Lowest specified pair this run 6.47 ≥ 4.5 floor. `ux_token_name_check` conforming true (31/31). Spacing on-grid, breakpoints valid base-0 ascending, focus ring ≥3 on all three surfaces, targets 24 px compliant, motion ≤200 ms with reduced-motion variants. Verdict input severities: all `info` → pass. New components: none (reuse first). Autonomy: L2 only; no L3 action taken.
