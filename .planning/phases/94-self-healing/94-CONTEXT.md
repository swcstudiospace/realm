# Phase 94: Self-healing Realm — Context
Goal: /realm heal reviews a broken Realm and fixes it autonomously within bounds.
HITL 2026-12-14: full_auto + cli_omp_mcp (realm heal CLI, Omp /realm-heal, heal MCP/dispatcher tool).
Today: realm doctor --fix = 0700 subset only (src/doctor/fix.ts). Heal = bounded loop (max 3): runChecks -> map failing check ids to typed repair actions (existing safe subset; provision missing private roots; start driver/gateway unit where configured; daemon restart/reattach) -> re-diagnose. All actions typed, catalogue-coded, audited; never improvised shell repair; refusals report exact manual step. Reverses recorded no-provisioning decision (owner HITL). Heal tool is mutating (destructive capability).
Linear: SPE-48443. Req: V15-HEAL.
