# Phase 94 Plan
1. src/doctor/heal.ts: HealReport {attempts, actions, remaining}; repair-action registry keyed by check id; bounded loop; pinned fs helpers reused.
2. Wire: src/cli/main.ts realm heal; dispatcher heal tool (tools.schema + MCP descriptor + capability map); Omp /realm-heal command.
3. Tests: heal loop (missing run dir -> healed; symlink refusal -> reported not improvised; idempotent second run; loop cap). Docs: heal section + AGENTS commands line.
4. Gates: build/lint/gates/targeted/coverage src dirs touched.
