# HashiCorp deployment and live proof (Phase 125)

Phase 125 (FAB-18, FAB-19, FAB-20) puts the supported HashiCorp suite around Realm on the
Dedicated Server and proves two agents editing one file through Realm on the `nomad-kata`
backend. This page describes the checked-in deployment assets, the owner-approval gate, the
`realm doctor` suite-health item and the current status of the live proof.

## Supported suite and pins

Checked-in assets live under `deploy/hashicorp/` with the entry points documented in
`deploy/hashicorp/README.md`.

| Component | Role | Exposure |
| --- | --- | --- |
| Nomad 1.9.4 | schedules the private gateway job and one Kata guest job per project folder; TLS and ACLs enabled | loopback/private only |
| Consul 1.20.1 | service registration and health checks for the gateway | loopback/private only |
| Vault 1.18.3 | KV v2 credential paths and least-privilege policies for server, gateway and guest jobs | loopback/private only, TLS |
| Terraform 1.10.5 | Namespace, Nomad gateway job, Vault mount and policies | operator CLI |
| Packer 1.11.2 | builds the Realm Kata guest image with the sandbox user, `/sandbox` and `/workspace` | operator CLI |
| Boundary 0.18.2 | optional remote access controller, pinned | private only, never required |
| Waypoint 0.11.4 | optional, pinned | private only, never required |

Boundary and Waypoint are never the only way in: operator SSH remains enabled, and the live
proof and daily operation do not depend on either. The supported assets never bind a suite
service to a wildcard or public address.

### What the assets cover

- `deploy/hashicorp/versions.env` pins the suite versions.
- `deploy/hashicorp/terraform/` provisions the `realm` Nomad namespace, the private
  `realm-gateway` job, the `realm` Vault KV v2 mount and the `realm-server`,
  `realm-gateway` and `realm-kata-job` policies. Provider addresses are validated loopback or
  private; tokens and Nomad mTLS material come from the operator environment, never from
  tfvars or state.
- `deploy/hashicorp/nomad/realm-gateway.nomad.hcl` runs the gateway on loopback in the `realm`
  namespace with no bridge network and a Consul health check.
  `deploy/hashicorp/nomad/realm-kata-guest.nomad.hcl` matches
  `deploy/nomad/realm-project-guest.nomad.hcl`: the guest job template the `nomad-kata` backend
  renders per project in the `default` namespace, with the project folder as the only mount at
  `/workspace` and network mode `none`.
- `deploy/hashicorp/consul/realm-gateway-service.json` registers the loopback gateway service.
- `deploy/hashicorp/vault/policies/` holds one read-only policy per component, and
  `deploy/hashicorp/vault/credential-paths.json` owns the five Realm credential paths
  (`nomad-kata/nomad`, `nomad-kata/consul`, `gateway/admin`, `gateway/binding-signing-key`,
  `server/daemon-token`). Values are seeded once directly in Vault and never held in the
  repository or Terraform state.
- `deploy/hashicorp/packer/realm-kata.pkr.hcl` and its provisioning script build the Kata guest
  image; `deploy/hashicorp/config/` holds the reference private agent configs.
- `deploy/hashicorp/install.sh` is idempotent: Terraform applies only when a plan reports
  changes, Consul registration is declarative, Vault paths are verified without reading values,
  and a second run changes nothing.

## Owner-approval deploy gate

Live deployment is owner-approved. `deploy/hashicorp/install.sh` with no arguments applies the
assets and refuses unless `REALM_HASHICORP_OWNER_APPROVED=yes` is set for that run. The
read-only `--plan` mode checks prerequisites, private bindings, current listeners and pending
Terraform drift and applies nothing.

The installer fails closed on any unsafe condition: a wildcard/public binding in the checked-in
configs, a non-private Consul service address, a listener on a suite port bound to a wildcard or
public address, a missing pinned suite CLI, a failed plan, or a missing Vault credential path.
No token is printed, passed on argv, written to logs or stored in Terraform state. The public
HTTPS name for the MCP gateway is terminated by the owner-approved reverse proxy outside these
assets; the suite itself never listens publicly.

## Doctor suite-health item (FAB-20)

`realm doctor` carries the `hashicorp-suite` item. It reports Nomad, Consul and Vault
reachability and token validity in one result with a concise detail naming only the services
and their state:

- **pass** only when all three agents answer and all three tokens verify;
- **fail** (closed) when any service is unreachable, any token does not verify, any service
  answers with an unexpected health state, or the probe fails or returns no usable reading.

The check reads connection names only from the environment handed in at the entry edge
(`NOMAD_ADDR` / `NOMAD_TOKEN`, `CONSUL_HTTP_ADDR` / `CONSUL_HTTP_TOKEN` / `CONSUL_TOKEN`,
`VAULT_ADDR` / `VAULT_TOKEN`); it reads no process environment itself. Tokens, addresses, HTTP
statuses, response bodies and probe error text never appear in the detail or the fix. The item
is read-only: doctor installs, repairs and rotates nothing, and its fix points to
`deploy/hashicorp/README.md`.

## Live proof status (FAB-19): not yet run

FAB-19 is **not yet run**. No dated live receipt exists in this repository or outside it. The
live proof requires an owner-approved deployment on the Dedicated Server and cannot be produced
from a host without the suite installed, without the `nomad-kata` backend deployed, or without
the public gateway name resolving. The phase verification record will cite dated receipts kept
outside the repository; none are claimed here.

When the owner approves and runs the deployment, the live proof must record, with dates and
outside the repository:

1. Two agents connected to the same project: one over SSH (`muse-ssh`) and one over the public
   MCP gateway.
2. Both agents editing the same file through Realm on the `nomad-kata` backend, with both
   codeblocks present in the file.
3. The live steering notice observed by the other session.
4. The continuum notice present on the ledger.
5. The gateway receipt verified at the seam.
6. A dated transcript or receipt identifier referenced from the phase verification record and
   from `deploy/hashicorp/README.md` when one exists.

## What is not verified

These assets are hermetic only in this change. The following have not been executed or proven:

- no live `terraform init/plan/apply` against the Dedicated Server, no Nomad job registration
  beyond the checked-in specs, and no Consul service registration;
- no Packer build of the Kata guest image;
- no run of `deploy/hashicorp/install.sh` on the Dedicated Server, owner-approved or otherwise;
- no Vault initialization, unsealing, policy apply or credential-path seeding;
- no DNS record, TLS certificate or reverse-proxy configuration for the public MCP gateway;
- no live Boundary or Waypoint deployment, and no live verification of their optional configs;
- no live `realm doctor` run against a deployed suite; the `hashicorp-suite` item is covered by
  hermetic tests with injected probe readings only;
- no FAB-19 receipt, transcript, steering notice, continuum ledger entry or gateway receipt.
