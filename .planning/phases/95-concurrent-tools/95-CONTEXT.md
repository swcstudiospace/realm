# Phase 95: Concurrent tool calls — Context
Goal: host-fired parallel tool calls execute concurrently instead of serializing.
HITL 2026-12-14: all_parallel. Today: dispatcher.call is async per call; daemon channel awaits each frame; MCP server awaits per request. Serialize points to remove: daemon frame loop (case "tool" awaits outcome), daemon client single-flight, MCP stdio request handling if sequential. Per-path LockTable remains the only write serialization; audit append must stay atomic/ordered-enough (seq assigned at append).
Linear: SPE-48444. Req: V15-CONC.
