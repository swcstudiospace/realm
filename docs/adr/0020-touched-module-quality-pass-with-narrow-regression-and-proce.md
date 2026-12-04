# ADR-0020. Touched-module quality pass with narrow regression and process lanes

- **Status:** accepted
- **Date:** 2026-11-30
- **Deciders:** A03
- **Task:** T310c-arch

## Context and Problem Statement

T310c slices A-D/G: production-grade bar on touched modules only; Linear/Notion programming with duplicate prevention; HITL before guessed action; PRs green-ready never merged; AGENTS.md hard rules

## Decision Drivers

- TBD

## Considered Options

- Repo-wide quality sweep in one pass
- Guess missing credentials and merge PRs by automation

## Decision Outcome

Chosen option: "Confine slice A diffs to touched modules plus narrow regression tests; run slices B/C/D as process lanes reusing API-GsdLinear with HITL gates, Greptile-5/5 conflict flagged, zero automation merges; carry QF-001/QF-002 and Teba9 files untouched".

### Positive Consequences

- TBD

### Negative Consequences

- TBD

## Consequences

Blast radius stays narrow; program lanes stay traceable; merge control stays with Main; waiver blockers carried without relitigation
