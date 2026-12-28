# Phase 119 context: Isolation tiers

**Goal:** Realm policy names an isolation tier per session: `workspace` keeps today's pinned-root confinement, `standard` grants the sandbox the whole air-gapped Dedicated Server while the Substrate MCP bridge is its only network door. The tier is validated at load, printed by status and doctor, and every refusal is a catalogue code.

**Depends on:** Nothing (first phase of the fabric milestone)

**Requirements:** FAB-01, FAB-02, FAB-03

The PRD is `119-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
