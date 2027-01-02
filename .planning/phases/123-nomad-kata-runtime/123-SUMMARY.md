# Phase 123: Nomad/Kata project runtime — Summary

## Status

Implemented in the v19.0 multi-agent Realm fabric phase PR and live-verified on the Dedicated Server during the P125 proof (2027-01-02).

## Requirements

- **FAB-12** — `runtime.backend` (`podman` default | `nomad-kata`) in the policy schema and `Policy.runtime`; with `nomad-kata`, `NomadKataBackend` (`src/runtime/nomad-kata.ts`) drives the controller `ExecutionService` lifecycle (create/start/probe/stop/destroy) as one Nomad job per project folder on the Kata runtime (`Driver: docker`, `runtime: kata-runtime`), mounting the project folder as the guest's only workspace, no group network block and Docker `network_mode: "none"` (no bridge networking; Nomad 1.9.4's network hook panics on a task group Networks block with mode `none` under the Docker driver), and CPU/memory/PID limits from the policy budgets or the realm profile. Backend selection is wired in `defaultExec` (`src/daemon/seams.ts`).
- **FAB-13** — Nomad address, CA, client cert/key and ACL token are read only from `<stateDir>/nomad/` (0600 regular files, pinned no-follow reads, TLS key match validated) in `src/runtime/nomad-config.ts`, never from process env; an unavailable or refused backend returns a catalogue-code refusal (`SCHEMA_INVALID`, `OPENSHELL_GATEWAY_LOST`, `OPENSHELL_START_FAILED`, `AGENTOS_STOP_FAILED`) and never falls back to Podman.
- **FAB-14** — destroy removes the job and its allocations; `reapGuests()` removes `realm-*` guest jobs at daemon startup (`src/daemon/daemon.ts`); `realm status` carries `runtime: { backend, guestAllocId }`; `deploy/nomad/realm-project-guest.nomad.hcl` and `deploy/nomad/install.sh` refuse without `nomad` and `kata-runtime`. `src/runtime/nomad-guest-record.ts` records the running guest allocation identity per session (written on start, removed on stop/destroy, cleared by reap); `src/cli/receipt-authority.ts` uses its allocation epoch as the binding instance for Nomad sessions so gateway binding receipts can be issued and verified.

## What landed

- `src/runtime/backend.ts`, `src/runtime/nomad-config.ts`, `src/runtime/nomad-kata.ts`, `src/runtime/nomad-guest-record.ts`; `src/cli/receipt-authority.ts` guest-identity fallback; `deploy/hashicorp/config/nomad.hcl` Docker plugin allows `kata-runtime` and bind volumes.
- `deploy/nomad/realm-project-guest.nomad.hcl`, `deploy/nomad/install.sh`.
- `src/daemon/seams.ts` (backend selection), `src/daemon/daemon.ts` (startup reap, status fragment).
- Tests: `test/runtime/nomad-config.test.ts`, `test/runtime/nomad-kata.test.ts` (real fake HTTPS Nomad server with mTLS + ACL token), `test/runtime/nomad-guest-record.test.ts`.

## Verification

- Local targeted run: fake-Nomad and guest-record tests passed 18/18 covering create/start/status/stop/destroy/reap, job-spec assertions (only workspace mount, Docker network_mode none, limits), every refusal path, no-Podman-fallback, guest identity writes/removals and guest-epoch binding authority.
- Live Dedicated Server run 2027-01-02: two sessions active on the dc1 Nomad 1.9.4 cluster with real Kata guest containers (Docker `network_mode = none`), guest allocation records present, and a gateway-issued Ed25519 binding receipt verified at the seam.

## Known limits

- Tool execution inside the guest still uses the OpenShell/Podman runner path; the Nomad backend swaps the controller lifecycle only.
- Daemon startup still builds the libpod client for its background maintenance paths; a host without Podman needs those maintenance paths gated for `nomad-kata`.
- Live proof ran on the Dedicated Server on 2027-01-02; see `125-SUMMARY.md` for the recorded deployment limits and public DNS/TLS owner action.
