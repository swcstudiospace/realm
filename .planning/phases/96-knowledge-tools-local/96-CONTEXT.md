# Phase 96: Lessons/skills/KB tools (host-local) — Context
Goal: model can call knowledge tools mid-execution like Substrate-backed flows.
HITL 2026-12-14: both_now (local in this phase; Substrate in 97). Tools: skills_list, skills_read (~/.omp/agent/skills + managed-skills + ~/.agents/skills — entry-edge configured dirs), lessons_search, lessons_read (knowledge/lessons under stateDir), kb_search (markdown under bound workspace). Read-only, bounded (size/hit caps), pinned paths (O_NOFOLLOW regular-file), audit lines, capability mapping (read-only hint). Served daemon/dispatcher-side over host paths; never inside sandbox.
Linear: SPE-48445. Req: V15-KNOW.
