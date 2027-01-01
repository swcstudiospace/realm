# Phase 123: Nomad/Kata project runtime — Summary

## Status

Implemented in the v19.0 multi-agent Realm fabric phase PR (hermetic against a fake Nomad HTTPS server; live cluster proof is P125, owner-approved).

## Requirements

- **FAB-12** — `runtime.backend` (`podman` default | `nomad-kata`) in the policy schema and `Policy.runtime`; with `nomad-kata`, `NomadKataBackend` (`src/runtime/nomad-kata.ts`) drives the controller `ExecutionService` lifecycle (create/start/probe/stop/destroy) as one Nomad job per project folder on the Kata runtime (`Driver: docker`, `runtime: kata-runtime`), mounting the project folder as the guest's only workspace, `Networks: [{ Mode: "none" }]` (no bridge networking), and CPU/memory/PID limits from the policy budgets or the realm profile. Backend selection is wired in `defaultExec` (`src/daemon/seams.ts`).
- **FAB-13** — Nomad address, CA, client cert/key and ACL token are read only from `<stateDir>/nomad/` (0600 regular files, pinned no-follow reads, TLS key match validated) in `src/runtime/nomad-config.ts`, never from process env; an unavailable or refused backend returns a catalogue-code refusal (`SCHEMA_INVALID`, `OPENSHELL_GATEWAY_LOST`, `OPENSHELL_START_FAILED`, `AGENTOS_STOP_FAILED`) and never falls back to Podman.
- **FAB-14** — destroy removes the job and its allocations; `reapGuests()` removes `realm-*` guest jobs at daemon startup (`src/daemon/daemon.ts`); `realm status` carries `runtime: { backend, guestAllocId }`; `deploy/nomad/realm-project-guest.nomad.hcl` and `deploy/nomad/install.sh` refuse without `nomad` and `kata-runtime`.

## What landed

- `src/runtime/backend.ts`, `src/runtime/nomad-config.ts`, `src/runtime/nomad-kata.ts`.
- `deploy/nomad/realm-project-guest.nomad.hcl`, `deploy/nomad/install.sh`.
- `src/daemon/seams.ts` (backend selection), `src/daemon/daemon.ts` (startup reap, status fragment).
- Tests: `test/runtime/nomad-config.test.ts`, `test/runtime/nomad-kata.test.ts` (real fake HTTPS Nomad server with mTLS + ACL token).

## Verification

- Local targeted run: fake-Nomad tests passed covering create/start/status/stop/destroy/reap, job-spec assertions (only workspace mount, no bridge network, limits), every refusal path, and no-Podman-fallback.

## Known limits

- Tool execution inside the guest still uses the OpenShell/Podman runner path; the Nomad backend swaps the controller lifecycle only.
- Daemon startup still builds the libpod client for its background maintenance paths; a host without Podman needs those maintenance paths gated for `nomad-kata`.
- Live Nomad/Kata cluster proof is P125 (owner approval gate).
