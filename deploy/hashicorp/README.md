# HashiCorp deployment assets (Phase 125, FAB-18)

Checked-in deployment assets for the Realm HashiCorp suite on the Dedicated Server:
Nomad, Consul, Vault, Terraform and Packer. Boundary and Waypoint are pinned, private-only and
optional; they are never the only way in, and operator SSH remains enabled.

Nothing here is exposed publicly. Every checked-in agent config binds loopback or a private
management interface, and `install.sh` refuses a wildcard/public binding and any public listener
on a suite port.

## Owner-approval gate

Live deployment needs the owner's approval. `install.sh` with no arguments applies the assets
and refuses unless the approval variable is set in that run's environment:

```sh
REALM_HASHICORP_OWNER_APPROVED=yes deploy/hashicorp/install.sh
```

`deploy/hashicorp/install.sh --plan` is read-only: it checks prerequisites, private bindings,
current listeners and pending Terraform drift and applies nothing. No token is printed, passed
on argv, written to logs or stored in Terraform state. Tokens are read from the operator shell
environment (`NOMAD_TOKEN`, `VAULT_TOKEN`, `CONSUL_HTTP_TOKEN`) and from `NOMAD_ADDR` /
`CONSUL_HTTP_ADDR` / `VAULT_ADDR` when set.

## Inputs

| Input | Where | Notes |
| --- | --- | --- |
| `REALM_HASHICORP_OWNER_APPROVED=yes` | apply environment | Required by `install.sh` for any apply. |
| `NOMAD_TOKEN`, `NOMAD_ADDR`, `NOMAD_CACERT`, `NOMAD_CLIENT_CERT`, `NOMAD_CLIENT_KEY` | apply environment | Nomad ACL token and mTLS material for the TLS listener; address defaults to `https://127.0.0.1:4646`. |
| `VAULT_TOKEN`, `VAULT_ADDR` | apply environment | Vault token; address defaults to `https://127.0.0.1:8200`. |
| `CONSUL_HTTP_TOKEN`, `CONSUL_HTTP_ADDR` | apply environment | Consul ACL token; address defaults to `http://127.0.0.1:8500`. |
| `nomad_address`, `vault_address` | Terraform (`terraform.tfvars`, ignored) | Loopback or private only; validation refuses a public address. |
| Vault credential values | seeded once by the owner directly in Vault | Paths and fields: `vault/credential-paths.json`. Never committed. |
| `base_image_url`, `base_image_checksum`, `build_ssh_private_key_file` | Packer build | Supplied by the operator; no host-local path is committed. |

## Assets

| Path | Purpose |
| --- | --- |
| `versions.env` | Pinned versions: Nomad 1.9.4, Consul 1.20.1, Vault 1.18.3, Terraform 1.10.5, Packer 1.11.2; Boundary 0.18.2 and Waypoint 0.11.4 optional and private. |
| `install.sh` | Idempotent installer with the owner-approval gate and private-binding checks. |
| `config/{nomad,consul,vault,boundary,waypoint}.hcl` | Reference private agent configs (loopback bindings, ACL default deny, TLS enabled). |
| `terraform/` | Terraform for the `realm` Nomad namespace, the private `realm-gateway` job, the `realm` KV v2 mount and the three Realm Vault policies. |
| `nomad/realm-gateway.nomad.hcl` | Private MCP gateway job in the `realm` namespace: loopback listener, Consul service registration, no bridge network. |
| `nomad/realm-kata-guest.nomad.hcl` | Reference copy of the Kata guest job template (matches `deploy/nomad/realm-project-guest.nomad.hcl`): project folder only at `/workspace`, network mode `none`, Docker driver through `kata-runtime`. The nomad-kata backend registers guest jobs in the cluster's `default` namespace. |
| `consul/realm-gateway-service.json` | Consul service registration for the loopback gateway, applied idempotently by `install.sh`. |
| `vault/policies/realm-{server,gateway,kata-job}.hcl` | Least-privilege read-only policies: each component reads only its own credential paths. |
| `vault/credential-paths.json` | Owned credential paths and field names; values are seeded out-of-band and never in Terraform state. |
| `packer/realm-kata.pkr.hcl` + `packer/scripts/provision-kata-guest.sh` | Packer build of the Kata guest image: sandbox user uid 1001, `/sandbox`, `/workspace`, recorded pins. |

## What `install.sh` does, idempotently

1. Verifies the pinned suite CLIs (`terraform`, `packer`, `nomad`, `consul`, `vault`) are on `PATH`
   at the versions in `versions.env`. Boundary and Waypoint are not required.
2. Refuses a wildcard/public binding in `config/*.hcl` or a non-private Consul service address.
3. Refuses a current listener on any suite port bound to a wildcard/public address (`ss -ltnH`).
4. Runs `terraform init` and `terraform plan -detailed-exitcode`; applies only when the plan
   reports changes (exit code 2). A second run reports no changes.
5. Registers the Consul service from `consul/realm-gateway-service.json` (same service id and
   payload is a no-op).
6. Verifies every path in `vault/credential-paths.json` exists in Vault without reading or
   printing values. A missing path refuses with the exact `vault kv put` step.
7. Re-checks that listeners on suite ports remain loopback/private.

## Seeding Vault credential paths

The Terraform apply creates the `realm` KV v2 mount and the three policies. The owner seeds the
values once directly in Vault, never in this repository or Terraform state, for example:

```sh
vault kv put realm/nomad-kata/nomad address=... token=... ca_pem=... client_cert_pem=... client_key_pem=...
vault kv put realm/nomad-kata/consul address=... token=... ca_pem=... client_cert_pem=... client_key_pem=...
vault kv put realm/gateway/admin token=...
vault kv put realm/gateway/binding-signing-key private_key=... public_key=...
vault kv put realm/server/daemon-token token=...
```

The nomad fields are materialized into the private state directory as the `nomad` files
(`address`, `token`, `ca.pem`, `client.pem`, `client-key.pem`) at mode 0600 that the
`nomad-kata` backend reads.

Rerunning `install.sh` verifies all five paths and changes nothing else.

## What is NOT verified here

- No live deployment has been run from these assets: no `terraform init/plan/apply`, Packer
  build, `install.sh` run, Consul registration or Vault seeding has executed against the
  Dedicated Server from this checkout.
- No DNS record, public reverse proxy, TLS certificate or firewall rule is configured by these
  assets; the public name is terminated outside the suite, only after owner approval.
- Boundary and Waypoint are pinned and private-only but are not deployed by `install.sh`, and
  their optional configs are not live-tested.
- The FAB-19 live proof has not been run (see `docs/hashicorp-deploy.md`).
