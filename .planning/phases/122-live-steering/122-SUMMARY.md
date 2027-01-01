# Phase 122: Live steering notices — Summary

## Status

Implemented in the v19.0 multi-agent Realm fabric phase PR (hermetic; the operator enables the bridge later, P125).

## Requirements

- **FAB-10** — on a reconciliation, `notifyReconciliation` (`src/steering/notices.ts`) derives the other active threads/sessions on the project graph and posts one live steering notice per affected session through the existing Substrate client shape (`resolveSubstrateConfig` / `callSubstrateTool`, loopback URL + bearer + explicit acknowledgement, the v15 knowledge-bridge precedent). No new outbound client; an unconfigured daemon makes zero network calls (it returns before any registry read or call).
- **FAB-11** — the notice names the file, the editing thread and a one-line summary of what landed; delivery failure is caught, audited with its failure code and logged, never throwing into the write path; every notice is audited with tool `thread.reconcile.notice`; per-(session, editKey) dedupe under `<stateDir>/steering/notified/` means the same edit is never announced twice to one session.

## What landed

- `src/steering/notices.ts` (daemon-side, injected transport seam via the existing Substrate client).
- Trigger from `src/continuum/thread-write.ts` (fire-and-forget, never awaited by the write).
- Tests: `test/steering/notices.test.ts` against a fake Substrate loopback endpoint.

## Verification

- Local targeted run: two-session test shows the other session receives one notice naming the file and editing thread; unconfigured makes no call; duplicate edit is not re-announced; delivery failure is degraded and audited.

## Known limits

- `steering_queue` call shape follows the existing Substrate client the v15 knowledge bridge uses; a deployed Substrate endpoint accepting that action is required for live delivery (P125 operator enablement).
