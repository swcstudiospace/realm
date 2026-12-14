# Phase 95 Plan
1. Diagnose exact serialize points (channel.rs frame loop, client request queue, mcp server read loop, omp plugin two-channel guard) with file:line evidence.
2. Concurrent frame dispatch with per-request reply correlation (existing request ids); bound: existing per-call timeouts; keep capability gate per call.
3. Proof test: barrier — N exec/read/write calls fired concurrently overlap (elapsed << serial sum; same-path writes serialized by lock, disjoint overlap).
4. Gates: build/lint/gates/targeted.
