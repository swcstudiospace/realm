# Phase 124 context: Public MCP gateway

**Goal:** A public, authenticated MCP endpoint at https://realm.swcstudio.space/mcp lets bots connect from outside, lists the Realm tools for the projects they may use, and hands each bot a short-lived, workspace-scoped credential (a binding receipt) to connect to those Realms; every refusal is audited and the gateway never logs a credential.

**Depends on:** Phase 120

**Requirements:** FAB-15, FAB-16, FAB-17

The PRD is `124-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
