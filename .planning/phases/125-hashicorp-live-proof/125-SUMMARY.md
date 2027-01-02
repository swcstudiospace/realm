# Phase 125: HashiCorp deployment and live multi-agent proof — Summary

## Status

Partial: the checked-in deployment assets and the doctor suite-health item are implemented and tested hermetically in the v19.0 phase PR; **FAB-19 (dated live multi-agent proof) is not run** — it is the owner-approved deploy gate (HITL card `b8f478b6ccfe7345`, `assets-only`). On this host Consul, Vault, Terraform and Packer are not installed and `realm.swcstudio.space` does not resolve; no live deployment was attempted.

## Requirements

- **FAB-18** — `deploy/hashicorp/` carries pinned versions and assets for Nomad, Consul, Vault, Terraform and Packer (Boundary and Waypoint pinned, private, never the only way in): `terraform/` (Nomad namespace/jobs, Vault policies/KV paths), `nomad/realm-gateway.nomad.hcl` and `nomad/realm-kata-guest.nomad.hcl`, `packer/realm-kata.pkr.hcl` with a provisioning script, `consul/realm-gateway-service.json`, `vault/policies/*.hcl`, private reference configs and an idempotent `install.sh` that refuses apply without `REALM_HASHICORP_OWNER_APPROVED=yes`, rejects wildcard/public listeners and never exposes the suite publicly. `README.md` documents inputs, the owner gate and what is unverified. Follow-up asset fixes (2027-01-02) made the checked-in configs boot under Nomad 1.9.4 / Consul 1.20.1, fixed the Consul service definition and installer private-range checks, rendered the gateway job through Terraform variables to run `realm gateway serve --config`, added `deploy/hashicorp/gateway/realm-gateway.config.example.json`, added unauthenticated `GET /healthz` to the gateway, and gave the doctor probe CA/mTLS file env support.
- **FAB-19** — NOT RUN (owner-gated live deployment; dated receipts would live outside the repository and be referenced from the phase document).
- **FAB-20** — `hashicorpSuiteCheck` (`src/doctor/hashicorp-suite-check.ts`) reports Nomad, Consul and Vault reachability and token validity, fails closed on unreachable/invalid-token/unhealthy/probe failure, logs no secrets; registered in `realm doctor` as `hashicorp-suite` (`src/doctor/checks.ts`). The default probe now trusts configured CA files and presents Nomad mTLS client certificates from env paths without disabling verification. `docs/hashicorp-deploy.md` records assets, gate and the FAB-19 pending status.

## What landed

- `deploy/hashicorp/**` (versions, Terraform, Nomad jobs, Packer, Consul, Vault policies/configs, installer, README).
- `src/doctor/hashicorp-suite-check.ts`, `src/doctor/checks.ts` registration.
- `docs/hashicorp-deploy.md`.
- Tests: `test/doctor/hashicorp-suite-check.test.ts`, `test/gateway/gateway.test.ts`.
- New asset files: `deploy/hashicorp/gateway/realm-gateway.config.example.json`.

## Verification

- Local targeted run: `test/doctor/hashicorp-suite-check.test.js` passed 11/11 (all ok, each service unreachable, each invalid token, malformed probe, no secret leakage, HTTPS CA + Nomad client-certificate test); `test/gateway/gateway.test.js` passed 12/12 including the unauthenticated `GET /healthz` test.
- Isolated loopback suite test 2027-01-02 (pinned Nomad 1.9.4, Consul 1.20.1, Vault 1.18.3, Terraform 1.10.5): `install.sh --plan` exit 0; owner-approved `install.sh` applied 6 Terraform resources and the `realm-gateway` Nomad job became healthy; gateway `/healthz` returned 200 `{"ok":true}`; Consul service registered; Vault paths seeded and verified; second and third `install.sh` runs exited 0 with no Terraform changes; `realm doctor` `hashicorp-suite` passed against mTLS Nomad, Consul and TLS Vault with no `NODE_EXTRA_CA_CERTS`. Evidence is outside the repository under the deployment test record.
- `bash -n` on `deploy/hashicorp/install.sh` and the Packer provisioning script; no host-local absolute paths in committed files (`node scripts/check/host-paths.mjs` ok).
- Final source checks: `npm run build` exit 0; eslint on changed TS files clean; `npm run check:docs`, module-size and export-usage gates pass.

## Owed (owner gate)

- FAB-19 live multi-agent proof on the Dedicated Server on the `nomad-kata` backend, with dated receipts kept outside the repository, requires owner approval of the live deployment (`REALM_HASHICORP_OWNER_APPROVED=yes`) and the suite installed.
