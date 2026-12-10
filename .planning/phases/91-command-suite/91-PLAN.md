# Phase 91 Plan — Command suite

**Requirements:** V14-CMD
**Depends on:** nothing (parallel with 90); Phase 92 consumes `rollback` tool + correlationId addressing.

## Tasks (one lane, disjoint from 90)

1. Contract: add 5 tools to `tools.schema.json` + `validate.ts` ToolParams + MCP descriptors/annotations; update pinning tests.
2. Dispatcher/workspace handlers:
   - `checkpoint_create{id}` → `snapshotWorkspace` (requires stopped sandbox? existing constraint from checkpoint.ts: snapshot requires stopped — surface its catalogue error unchanged).
   - `checkpoint_restore{id}` → `restoreWorkspace`.
   - `checkpoint_list{}` → list checkpoint ids+metadata for bound session/workspace.
   - `rollback{seq?|correlationId?, dryRun?}` → `planRollback`/`executeRollback` (resolve correlationId→seq via audit/pre-image store join by correlationId `src/rollback/store.ts:45-47`); dryRun returns plan only.
   - `edit{path, find, replace, ifMatchSha256?}` → read current (capped), single-occurrence anchored replace, then existing `writeWorkspaceFile` (pre-image + audit + sha return preserved).
3. Capability mapping in `admit.ts` for new tools (checkpoint→fs.write-class? name mapping per existing catalogue style; rollback→destructive class). Doctor capability item counts update if enumerating.
4. Omp: add new tools to REALM_TOOL_NAMES except rollback? Decide: checkpoint/rollback are destructive-capable — include with same guard treatment; document.
5. Tests: dispatcher tool tests per new tool (admission/audit/pre-image), schema pin updates, capability profile tests, checkpoint library already covered.
6. Docs: policy-reference/README tool table + hosts snippets unchanged names.

## Acceptance

- MCP tools/list shows 11 tools; each new tool audited admission+result; edit preserves ifMatchSha256 semantics; rollback by correlationId resolves same seq as CLI `--to <seq>`; dryRun mutates nothing.
- Existing 6 tools byte-identical behaviour (regression suites green).
