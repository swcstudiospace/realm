# Phase 98: Tool adoption troubleshooting — Context
Goal: diagnose why some projects use Realm tools and others do not; fix root causes.
Hypotheses to test with evidence: workspace not bound/pinned (up never ran in that cwd), daemon not running/stale socket, capability token refusal (enforce default) fallen back to host tools, host guard inactive (plugin not loaded/profile mismatch), policy mode advisory, sandbox not active (connecting/error silently degrades), host config snippet missing per project, worktree/claim collisions, image/digest up failure swallowed by host.
Deliverables: per-cause detector surfaced in realm status/doctor (new adoption check) + fixes for causes found on this host + runbook. Heal (94) consumes findings.
Linear: TBD (create at ship). Req: V15-ADOPT.
