# Phase 97 Plan
1. Read substrate MCP surface exactly (memory/docs search tools + auth) in agent-substrate source; record in docs/integration/substrate-bridge.md.
2. src/knowledge/substrate-reader.ts: minimal MCP-over-HTTP JSON-RPC client (initialize/tools/call), typed results capped; wired as optional knowledge source behind Phase 96 tools (source=subtrate results merged/labeled).
3. Tests: fake MCP HTTP server (tools/call results, down -> refused, oversize cap, timeout).
4. Decision record in graph-mapping/docs; gates incl coverage.
