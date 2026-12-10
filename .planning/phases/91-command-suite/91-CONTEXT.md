# Phase 91 Context — Full realm command suite

**Goal:** Model-callable commands beyond the frozen 6 tools, with the same audit/pre-image guarantees as write.

## Evidence (2026-12-10 discovery)

- Frozen 6 tools: `exec/read/write/list/status/retry` (`ToolName` in `src/contract/validate.ts:100-115`, MCP `TOOL_NAMES` `src/mcp/server.ts:39`, schemas pinned together by test). Omp exposes 5 (retry is command-only).
- Already CLI/daemon-only, not tools: `checkpoint create/restore` (library `src/session/checkpoint.ts`, CLI `src/cli/checkpoint.ts`), `rollback --to <seq>` (CLI→daemon `rollback-plan/execute`→`src/rollback/replay.ts`), `anchor`, `audit verify`, `host`, `metrics`.
- Gaps: no checkpoint/rollback MCP tools; rollback addressed by seq only (correlationId printed per step, not addressable); no snapshot list; no anchored edit (write is whole-file replace); no delete/mkdir/move/glob tools (exec in-sandbox is de-facto path); exec side effects unrestorable in rollback replay (classified, walk stops).
- Every new tool needs: schema entry (tools.schema.json + validate.ts + MCP descriptors), dispatcher branch, capability mapping (`src/capability/admit.ts` — fail-closed until mapped), audit admission+result lines, Omp tool list decision, docs. Additive surface; judge breaking marker per PR.

## HITL scope choice (orchestrator, from owner "full suite" + Phase 92 needs)

Phase 91 adds: `checkpoint_create`, `checkpoint_restore`, `checkpoint_list`, `rollback` (seq or correlationId), `edit` (anchored find/replace through the write path: pre-image capture + ifMatchSha256 precondition). Delete/mkdir/move/glob stay exec/host-tool territory (documented) — smallest suite that makes rollback/checkpoint model-callable end-to-end.
