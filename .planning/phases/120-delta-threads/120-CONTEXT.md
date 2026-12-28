# Phase 120 context: Delta threads

**Goal:** One Realm sandbox per project folder serves several concurrent agents, each working in its own git worktree (a delta thread): a thread registry entry binds worktree to graph, session and sandbox; the one-live-sandbox-per-pinned-root refusal is lifted for threads in a shared project; each Realm file write is attributed to the thread that made it.

**Depends on:** Phase 119

**Requirements:** FAB-04, FAB-05, FAB-06

The PRD is `120-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
