# Phase 97: Substrate knowledge bridge — Context
Goal: knowledge tools also return Substrate memory/docs results during execution flow.
HITL 2026-12-14: both_now — reverses recorded no-Substrate-client decision (graph-mapping.ts). Substrate = substrate-mcp MCP over streamable HTTP 127.0.0.1:7410/mcp (agent-substrate README). Bridge at daemon/host layer only; REALM_SUBSTRATE_MCP_URL env at entry edge; unset/down -> refused outcome SCHEMA_INVALID/POLICY_DENIED style catalogue code (fail closed), never local fallback masquerading. Response byte caps + withTimeout.
Linear: SPE-48446. Req: V15-SUB.
