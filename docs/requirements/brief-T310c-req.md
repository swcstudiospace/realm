# Cleaned brief — T310c-req (multi-slice program, agent-realm)

Source: task.assign T310c-req, correlation 310ca0dd-c66a-4d06-83fa-3895cf985b7f.
PII scan: found=[] (no PII). Ambiguity scan: score 0, 13 sentences, 0 flagged, needs_clarification=false.

## Stakeholders
- Repository owner (merge control, quality bar, safety rules).
- Program lead (Linear/Notion programming, HITL decisions).
- Desktop operator (Linux desktop proof image toward live attach/transport).
- Application operator (Omp startup without machine, capability-driven load).

## Constraints (each quotes the brief)
- "Preserve pre-existing uncommitted work (docs/integration/omp-lifecycle-runbook.md, src/daemon/daemon.ts, src/doctor/checks.ts, test/daemon/daemon.test.ts, test/doctor/control-channel.test.ts, Teba9 Omp Policy/AgentOS fix)".
- "carry L4 waiver for QF-001/QF-002 as standing blocker, do not relitigate".
- "Obey AGENTS.md: fail-closed default, OpenShell on host, one container per session, Podman rootless only, no secrets, Linux-only, never gh pr merge".
- "skip Greptile per standing owner order, flag Greptile-5/5 conflict in each PR body, never merge".
- "no scope beyond authorized phase" (slice E); "reproduce failure once before editing" (slice F).
- "HITL for scope/acceptance/credential decisions, never guess".

## Success measures
- Touched-module quality pass with narrow regression tests only.
- Linear parents + sub-issues mirrored in Notion, no duplicates, complete identifiers.
- PRs green and ready for Main merge, none merged by automation.
- Desktop proof image advances strictly within authorized phase; app starts without machine and loads machine only on connect.
