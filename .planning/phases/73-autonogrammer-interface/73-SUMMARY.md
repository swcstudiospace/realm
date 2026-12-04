---
phase: 73
plan: ""
status: complete
---

# Phase 73 SUMMARY (Autonogrammer interface, hermetic)

In-repo MCP contract welded to the dispatcher: `src/desktop/tools.ts` (fetchScreenshot ready-descriptor sha256 / unavailable REALM_NOT_ACTIVE never fake frames; injectInput wraps Phase-72 queue/apply through U4 execMachine; launchApp allowlist-validated SCHEMA_INVALID unknown ids, argv-only exec). One admitted cycle exactly per call (request→start/markReady→attach→exec→teardown), one `{tool, sessionId, code, ts}` audit per call. Wire names align with api-desktop-attach.yaml; consumer out of scope by design. 16 hermetic join tests; lint/build green; committed `86959b6`.

Verification: `node --test dist/test/desktop/desktop.test.js` 16/16.
Live proof deferred to merged tree (serialised live lock).
