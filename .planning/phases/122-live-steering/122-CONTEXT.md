# Phase 122 context: Live steering notices

**Goal:** When a reconciliation changed a file another thread is working on, Realm sends that thread's session a live steering notice through Substrate's Live Session Steering (Anda Brain): the agent learns it will see other agents' updates, without its write being refused.

**Depends on:** Phase 121

**Requirements:** FAB-10, FAB-11

The PRD is `122-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
