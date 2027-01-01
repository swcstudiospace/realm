# Phase 125: HashiCorp deployment and live multi-agent proof — Summary

## Status

Partial: the checked-in deployment assets and the doctor suite-health item are implemented and tested hermetically in the v19.0 phase PR; **FAB-19 (dated live multi-agent proof) is not run** — it is the owner-approved deploy gate (HITL card `b8f478b6ccfe7345`, `assets-only`). On this host Consul, Vault, Terraform and Packer are not installed and `realm.swcstudio.space` does not resolve; no live deployment was attempted.

## Requirements

- **FAB-18** — `deploy/hashicorp/` carries pinned versions and assets for Nomad, Consul, Vault, Terraform and Packer (Boundary and Waypoint pinned, private, never the only way in): `terraform/` (Nomad namespace/jobs, Vault policies/KV paths), `nomad/realm-gateway.nomad.hcl` and `nomad/realm-kata-guest.nomad.hcl`, `packer/realm-kata.pkr.hcl` with a provisioning script, `consul/realm-gateway-service.json`, `vault/policies/*.hcl`, private reference configs and an idempotent `install.sh` that refuses apply without `REALM_HASHICORP_OWNER_APPROVED=yes`, rejects wildcard/public listeners and never exposes the suite publicly. `README.md` documents inputs, the owner gate and what is unverified.
- **FAB-19** — NOT RUN (owner-gated live deployment; dated receipts would live outside the repository and be referenced from the phase document).
- **FAB-20** — `hashicorpSuiteCheck` (`src/doctor/hashicorp-suite-check.ts`) reports Nomad, Consul and Vault reachability and token validity, fails closed on unreachable/invalid-token/unhealthy/probe failure, logs no secrets; registered in `realm doctor` as `hashicorp-suite` (`src/doctor/checks.ts`). `docs/hashicorp-deploy.md` records assets, gate and the FAB-19 pending status.

## What landed

- `deploy/hashicorp/**` (versions, Terraform, Nomad jobs, Packer, Consul, Vault policies/configs, installer, README).
- `src/doctor/hashicorp-suite-check.ts`, `src/doctor/checks.ts` registration.
- `docs/hashicorp-deploy.md`.
- Tests: `test/doctor/hashicorp-suite-check.test.ts`.

## Verification

- Local targeted run: `test/doctor/hashicorp-suite-check.test.js` passed (all ok, each service unreachable, each invalid token, malformed probe, no secret leakage).
- `bash -n` on `deploy/hashicorp/install.sh` and the Packer provisioning script; no host-local absolute paths in committed files (`node scripts/check/host-paths.mjs` ok).

## Owed (owner gate)

- FAB-19 live multi-agent proof on the Dedicated Server on the `nomad-kata` backend, with dated receipts kept outside the repository, requires owner approval of the live deployment (`REALM_HASHICORP_OWNER_APPROVED=yes`) and the suite installed.
