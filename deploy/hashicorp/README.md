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
| `NOMAD_TOKEN`, `NOMAD_ADDR`, `NOMAD_CACERT`, `NOMAD_CLIENT_CERT`, `NOMAD_CLIENT_KEY` | apply environment and `realm doctor` | Nomad ACL token and mTLS material; address defaults to `https://127.0.0.1:4646`. The doctor probe presents the client certificate and trusts the CA path. |
| `VAULT_TOKEN`, `VAULT_ADDR`, `VAULT_CACERT`, `VAULT_CLIENT_CERT`, `VAULT_CLIENT_KEY` | apply environment and `realm doctor` | Vault token; address defaults to `https://127.0.0.1:8200`. Optional TLS CA/client paths are also used by the doctor probe. |
| `CONSUL_HTTP_TOKEN`, `CONSUL_HTTP_ADDR`, `CONSUL_CACERT`, `CONSUL_CLIENT_CERT`, `CONSUL_CLIENT_KEY` | apply environment and `realm doctor` | Consul ACL token; address defaults to `http://127.0.0.1:8500`. Optional TLS CA/client paths are also used by the doctor probe when Consul uses HTTPS. |
| `nomad_address`, `vault_address` | Terraform (`terraform.tfvars`, ignored) | Loopback or private only; validation refuses a public address. |
| `gateway_binary_path`, `gateway_config_path` | Terraform (`terraform.tfvars` or `TF_VAR_*`) | Absolute host paths; defaults `/usr/local/bin/realm` and `/etc/realm/gateway.json`. The gateway config is owner-written at mode 0600 before apply. |
| Gateway config file | Owner-written host file at `gateway_config_path` | Start from `deploy/hashicorp/gateway/realm-gateway.config.example.json`; replace the placeholder bot token, workspaces and socket paths. Never commit real values. |
| Vault credential values | seeded once by the owner directly in Vault | Paths and fields: `vault/credential-paths.json`. Never committed. |
| `base_image_url`, `base_image_checksum`, `build_ssh_private_key_file` | Packer build | Supplied by the operator; no host-local path is committed. |

## Assets

| Path | Purpose |
| --- | --- |
| `versions.env` | Pinned versions: Nomad 1.9.4, Consul 1.20.1, Vault 1.18.3, Terraform 1.10.5, Packer 1.11.2; Boundary 0.18.2 and Waypoint 0.11.4 optional and private. |
| `install.sh` | Idempotent installer with the owner-approval gate and private-binding checks. |
| `config/{nomad,consul,vault,boundary,waypoint}.hcl` | Reference private agent configs (loopback bindings, ACL enabled, TLS enabled). `nomad.hcl` enables the Nomad Consul integration with a `@@CONSUL_MANAGEMENT_TOKEN@@` placeholder, advertises loopback explicitly, and disables Docker dangling-container reconciliation on shared hosts; the Nomad ACL management token is bootstrapped once with `nomad acl bootstrap`. `consul.hcl` is a single server with DNS/gRPC listeners disabled. |
| `terraform/` | Terraform for the `realm` Nomad namespace, the private `realm-gateway` job, the `realm` KV v2 mount and the three Realm Vault policies. |
| `nomad/realm-gateway.nomad.hcl` | Terraform-templated private MCP gateway job in the `realm` namespace: runs `<gateway_binary_path> gateway serve --config <gateway_config_path>`, loopback listener, Consul service registration with `/healthz` check, no bridge network. |
| `gateway/realm-gateway.config.example.json` | Example validated gateway config (loopback HTTP behind the owner-approved reverse proxy). Copy it to `gateway_config_path` with mode 0600 and replace the placeholder bot token, workspace and socket paths. |
| `nomad/realm-kata-guest.nomad.hcl` | Reference copy of the Kata guest job template (matches `deploy/nomad/realm-project-guest.nomad.hcl`): project folder only at `/workspace`, Docker `network_mode = "none"`, Docker driver through `kata-runtime`. The nomad-kata backend registers guest jobs in the cluster's `default` namespace. |
| `consul/realm-gateway-service.json` | Consul service registration for the loopback gateway, applied idempotently by `install.sh`. |
| `vault/policies/realm-{server,gateway,kata-job}.hcl` | Least-privilege read-only policies: each component reads only its own credential paths. |
| `vault/credential-paths.json` | Owned credential paths and field names; values are seeded out-of-band and never in Terraform state. |
| `packer/realm-kata.pkr.hcl` + `packer/scripts/provision-kata-guest.sh` | Packer build of the Kata guest image: sandbox user uid 1001, `/sandbox`, `/workspace`, recorded pins. |

## What `install.sh` does, idempotently

1. Verifies the pinned suite CLIs (`terraform`, `packer`, `nomad`, `consul`, `vault`) are on `PATH`
   at the versions in `versions.env`. Boundary and Waypoint are not required.
2. Refuses a wildcard/public binding in `config/*.hcl` or a non-private Consul service address.
   Loopback, RFC1918, Tailscale CGNAT (`100.64.0.0/10`), IPv6 ULA (`fc00::/7`) and link-local
   (`fe80::/10`) addresses are private; an interface zone suffix such as `%tailscale0` is
   stripped before the check.
3. Refuses a current listener on any suite port bound to a wildcard/public address (`ss -ltnH`).
4. Runs `terraform init` and `terraform plan -detailed-exitcode`; applies only when the plan
   reports changes (exit code 2). A second run reports no changes.
5. Registers the Consul service from `consul/realm-gateway-service.json` (a valid
   `consul services register` service-definition file; the same service id and payload is a
   no-op; its loopback check is `http://127.0.0.1:8443/healthz`).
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

The first owner-approved apply creates the `realm` mount and then refuses at step 6 while the
five paths are still absent; seed them once, then rerun. The next run changes nothing and
verifies all five paths.

## Configuring the gateway

The gateway CLI (`realm gateway serve --config <absolute path>`) reads only its strict JSON
config file; it reads no environment. Before an owner-approved apply, copy
`gateway/realm-gateway.config.example.json` to the configured `gateway_config_path` (default
`/etc/realm/gateway.json`), replace the placeholder bot token, workspace and daemon socket paths,
and restrict the file to mode 0600. The checked-in example runs the gateway on loopback HTTP
behind the owner-approved reverse proxy; the optional `tls` block and certificate paths may be
added in the real config. The gateway serves an unauthenticated `GET /healthz` liveness endpoint
for the Nomad and Consul checks.

## What remains unverified

- The FAB-19 live proof ran on the Dedicated Server on 2027-01-02 from these assets: checked-in
  `install.sh --plan` and owner-approved applies (idempotent rerun), the `realm-gateway` Nomad
  job and Consul service, five seeded Vault paths, and the two-agent `muse-ssh` + gateway proof
  on the `nomad-kata` backend (both codeblocks, steering notice, continuum notice, verified
  gateway receipt). After the owner added the public DNS record and trusted Let's Encrypt
  certificate, the public MCP gateway E2E passed 18/18 checks through the Cloudflare edge and
  origin (evidence under `v19-live-2027-01-02/evidence/public-e2e-20270102/SUMMARY.md`). Dated
  evidence lives outside the repository in the deployment evidence record; see
  `docs/hashicorp-deploy.md` and `.planning/phases/125-hashicorp-live-proof/125-SUMMARY.md`.
- Packer image build was not run as part of that proof: the proof used a digest-pinned local
  Kata guest image and the host's Docker `kata-runtime` runtime alias. The reference Nomad config
  now enables the `kata-runtime` Docker runtime and bind volumes, and the guest job uses Docker
  `network_mode = "none"` with no task-group network block (Nomad 1.9.4 network-hook workaround).
- These assets configure no DNS record, TLS certificate or firewall rule. On the Dedicated
  Server the public endpoint is owner-managed outside these assets: Cloudflare
  `realm.swcstudio.space A 69.30.247.163`, a trusted Let's Encrypt certificate installed in the
  Nginx vhost, and the vhost proxies only `/mcp` and `/healthz` to the loopback gateway. Public
  DNS/TLS and the public gateway E2E were verified on 2027-01-02 (18/18 checks through the
  Cloudflare edge and origin).
- Local DNS on the Dedicated Server was fixed host-local on 2027-01-02: Tailscale advertised
  `swcstudio.space` as a search/routing domain on `tailscale0` with no global nameserver,
  causing a systemd-resolved SERVFAIL loop. The host strips it with a 5s systemd oneshot/timer
  (`realm-local-dns-fix.service`/`.timer`), preserving MagicDNS. Verified: local `getent`/`dig`
  resolve `realm.swcstudio.space` to `69.30.247.163`, local `curl /healthz` returns 200 with
  system TLS verification, port 80 redirects to HTTPS, unauthenticated `/mcp` returns 401, and
  MagicDNS names resolve; an emulated Tailscale re-add was removed within 8s (evidence under
  `v19-live-2027-01-02/evidence/local-dns-fix-20270102/`). Permanent cleanup is to remove
  `swcstudio.space` from Tailscale admin Search Domains or configure a global nameserver; this
  is host remediation outside these assets.
- Boundary and Waypoint are pinned and private-only but are not deployed by `install.sh`, and
  their optional configs are not live-tested.
