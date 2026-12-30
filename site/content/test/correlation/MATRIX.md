---
title: "Phase 64 correlation matrix (U1 baseline, pre-fix)"
---

# Phase 64 correlation matrix (U1 baseline, pre-fix)

One join key (`correlationId`) across the MCP surface, the host forward, the
control channel, the daemon leg, the dispatcher stages, the gate denial, the
audit lines and the `tool.result` log. Baseline recorded before the U2–U6
fixes; every FAIL cell names the gap the owning unit closes. Line cites are
pre-fix.

Conventions: a malformed caller id is minted-over, never refused; an absent
`upId`/`host`/`kid` stays absent, never invented.

| # | Crossing | Direction | Pre-fix | Cite |
|---|----------|-----------|---------|------|
| 1 | MCP accepts a valid `_meta` id into dispatcher context | MCP surface → dispatcher | PASS | `src/mcp/server.ts:278`, `293-297` |
| 2 | MCP mints when absent/malformed, never refuses for it | MCP surface | PASS | `src/mcp/server.ts:293-297` |
| 3 | MCP keeps the id outside the frozen ToolCall map | MCP surface | PASS | `src/mcp/server.ts:273-278` |
| 4 | Host forwards the MCP-minted id (`observedCall` context) | MCP → boot driver | FAIL | `src/cli/stdio-host.ts:231-235` drops the context |
| 5 | Boot driver forwards the id to the daemon client | driver → client | FAIL | `src/host/boot-driver.ts:529-556` (`call` takes only `tool`) |
| 6 | Client sends the id as the channel field; absent stays absent | client → channel | FAIL | `src/daemon/client.ts:296-303` (no `correlationId` member) |
| 7 | Channel accepts the optional id (validated, copied through, never a refusal reason, never minted) | channel validator | FAIL | `src/daemon/channel.ts:199-208` (any extra key refused) |
| 8 | Daemon uses a valid caller id verbatim, else mints once, and passes it to `dispatcher.call` | daemon leg | FAIL | `src/daemon/daemon.ts:658` (always mints), `662-666` |
| 9 | Dispatcher admission + result share one id | dispatcher stages | PASS | `src/tools/dispatch.ts:157-182` (scope), `303-328` (`#audited`) |
| 10 | Execution-failure lines join on the same id | dispatcher stages | PASS | `src/tools/dispatch.ts:317-327` |
| 11 | Gate `POLICY_DENIED` joins on the id with a `tool.result` log | daemon leg | FAIL | `src/daemon/daemon.ts:650-654` (no id, no log) |
| 12 | Pre-admission exec/state denial leaves no silent drop (one rule: structured refusal log with the id; audit stays silent per D-90) | dispatcher stages | FAIL | `src/tools/dispatch.ts:241-253` (refused with no record) |
| 13 | Unreadable-tool schema refusals stay unaudited with no phantom ids | dispatcher stages | PASS (rule, kept) | `src/tools/dispatch.ts:161-164` |
| 14 | `durableCorrelationId` hashing + frozen-`ToolCall` isolation preserved | audit layer | PASS | `src/audit/log.ts:130-141`, `src/mcp/server.ts:273-278` |
| 15 | `upId`/`host`/`kid` only when supplied-and-valid | all layers | PASS | `src/tools/dispatch.ts:170-182`, `src/mcp/server.ts:278` (none sent) |
| 16 | Id-less run: one minted id end to end, no invented labels | full path | FAIL | joins at 6–8; daemon re-mints at `src/daemon/daemon.ts:658` |
| 17 | `upId`-absent stays absent; unlabelled host attaches as no host | host/daemon | PASS (kept) | `src/cli/stdio-host.ts:174-175`, `src/daemon/daemon.ts:659-666` |

`test/correlation/matrix.test.ts` executes the hermetic subset of this matrix
(crossings 1–3, 7, 9–10, 13–15); the socket legs (4–6, 8, 11–12, 16–17) are
executed by the owning units' files (U3 client frame, U4 daemon leg, U5 refusal
log, U6 hermetic run).
