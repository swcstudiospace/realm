# Phase 123 context: Nomad/Kata project runtime

**Goal:** Realm can run a project's sandbox as a Kata guest scheduled by the Nomad cluster instead of rootless Podman/OpenShell: `runtime.backend: nomad-kata` dispatches one job per project folder, the project folder is the guest's only workspace, and the existing controller lifecycle (create, start, stop, destroy, status) is preserved with fail-closed refusals and no silent fallback.

**Depends on:** Phase 119

**Requirements:** FAB-12, FAB-13, FAB-14

The PRD is `123-PRD.md` in this directory (the same text is the issue body on Linear). Context is the owner's commissioning brief of 2026-12-28 and the milestone PRD; no separate discuss round was run before this kickoff.
