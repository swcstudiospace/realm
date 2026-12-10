# Phase 87 Plan — P2 carried live proof

**Requirements:** V13-P2 (SPE-47103, SPE-47112…47115)

## Tasks (ordered; stop rules explicit)

1. SPE-47115 (code-now): doctor multi-stack isolation guard — detect multiple Realm stacks (root/realmdev/realmlive, scratch gateway) and report with fix text; hermetic tests over injected fakes; no process signalling, no retirement of stacks.
2. Live receipts where this host qualifies (rootless Podman 5.x stack + shared live lock free): production live suite scenarios for register entries; each receipt dated, entries flip `closed-by-receipt` only.
3. Everything not receipted: confirm/extend signed waivers in `scripts/check/live-evidence-waivers.json` (expiring, owner-named) via Phase 86 gate; FS-02/UI-01 stay HITL items — record owner call or carry.
4. R4 dispatcher wiring: design note first (supplier of machine/graph state in session controller); code only after design accepted in-phase.

## Acceptance

- Register + waivers agree byte-for-byte with gate output (`npm run check:gates` green).
- No live claim without receipt; RT-01 stays open or waived, never rootful-claimed.
