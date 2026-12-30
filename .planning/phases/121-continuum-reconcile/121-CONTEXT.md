# Phase 121 context: Continuum reconciliation

**Goal:** When two delta threads edit the same file, Realm's Continuum reconciles the edits: disjoint edits all land, overlapping edits combine (each thread's codeblock is added to the source in arrival order), and every reconciliation emits one notice record on the ledger. A concurrent edit is never refused.

**Depends on:** Phase 120

**Requirements:** FAB-07, FAB-08, FAB-09

The PRD is `121-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
