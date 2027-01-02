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
- `deploy/hashicorp/nomad/realm-gateway.nomad.hcl` is rendered by Terraform at apply time:
  `terraform/nomad.tf` substitutes `gateway_binary_path` (default `/usr/local/bin/realm`) and
  `gateway_config_path` (default `/etc/realm/gateway.json`) into the job, which runs
  `<gateway_binary_path> gateway serve --config <gateway_config_path>` on loopback in the
  `realm` namespace with no bridge network and an HTTP `/healthz` health check.
  `deploy/hashicorp/gateway/realm-gateway.config.example.json` is the validated config
  starting point the owner copies to `gateway_config_path` at mode 0600 and fills with real
  bot tokens, workspace roots and daemon socket paths; secrets stay out of the repository.
  `deploy/hashicorp/nomad/realm-kata-guest.nomad.hcl` matches
  `deploy/nomad/realm-project-guest.nomad.hcl`: the guest job template the `nomad-kata` backend
  renders per project in the `default` namespace, with the project folder as the only mount at
  `/workspace` and Docker `network_mode = "none"`.
- `deploy/hashicorp/consul/realm-gateway-service.json` is a valid Consul service-definition
  file (`service` root, lowercase keys) that registers the loopback gateway service with an
  HTTP check to `http://127.0.0.1:8443/healthz`.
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
 Private bindings are loopback, RFC1918, Tailscale CGNAT (`100.64.0.0/10`), IPv6 ULA
 (`fc00::/7`) and link-local (`fe80::/10`) addresses; an interface zone suffix such as
 `%tailscale0` is stripped before the check.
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

The check reads connection names and optional TLS file paths only from the environment handed in
at the entry edge: `NOMAD_ADDR` / `NOMAD_TOKEN` / `NOMAD_CACERT` / `NOMAD_CLIENT_CERT` /
`NOMAD_CLIENT_KEY`, `CONSUL_HTTP_ADDR` / `CONSUL_HTTP_TOKEN` / `CONSUL_TOKEN` / `CONSUL_CACERT`
/ `CONSUL_CLIENT_CERT` / `CONSUL_CLIENT_KEY`, and `VAULT_ADDR` / `VAULT_TOKEN` / `VAULT_CACERT`
/ `VAULT_CLIENT_CERT` / `VAULT_CLIENT_KEY`. It reads no process environment itself. HTTPS
requests keep certificate verification enabled and present the configured CA and client
certificate; a missing/unreadable file makes that service unreachable. Tokens, addresses, HTTP
statuses, response bodies, paths and probe error text never appear in the detail or the fix.
The item is read-only: doctor installs, repairs and rotates nothing, and its fix points to
`deploy/hashicorp/README.md`.

## Live proof status (FAB-19): run 2027-01-02

The Dedicated Server live proof ran on 2027-01-02 and its dated evidence is kept outside the
repository in the deployment evidence record (`v19-live-2027-01-02/evidence`):

- The supported suite was deployed from these assets: pinned Nomad 1.9.4 (dc1, mTLS + ACL),
  Consul 1.20.1 (ACL bootstrapped) and Vault 1.18.3 (initialized/unsealed) on loopback;
  Terraform 1.10.5 and Packer 1.11.2 present. `install.sh --plan` exited 0; the owner-approved
  apply created six Terraform resources, registered the Consul service, and an idempotent rerun
  reported no changes; all five Vault credential paths were seeded and verified. The
  `realm-gateway` Nomad job is running on loopback and `GET /healthz` returned 200.
- Agent A connected over SSH through `realm ssh-session` (host `muse-ssh`) and wrote its fenced
  codeblock to `doc.md` through Realm at 2027-01-02T02:59:11Z. Agent B connected with its bot
  token through the Nginx HTTPS vhost at `https://realm.swcstudio.space/mcp` (tools/list 19
  tools; initialize issued binding receipt digest `bdbb5409…`), and wrote its codeblock at
  2027-01-02T02:59:15Z. Both sessions ran on the `nomad-kata` backend with running Kata guests.
- The continuum ledger recorded one `reconcile` notice at 2027-01-02T02:59:16.230Z with both
  thread ids, and the reconciled file in the second writer's worktree contains both codeblocks.
  The other session observed the Substrate live-steering directive for the reconciliation. The
  gateway binding receipt verified at the receipt seam (accepted, `realm-binding-receipt` 1.1)
  at 2027-01-02T02:59:21Z.
- Deployment fixes discovered live and folded into the checked-in assets: Nomad Docker plugin
  config allows the `kata-runtime` runtime and bind volumes; the guest job uses Docker
  `network_mode = "none"` without a task-group network block; the Nomad/Kata backend records
  each running guest allocation identity so the binding-receipt authority can issue and verify
  receipts for Nomad sessions.

## What remains unverified / owner actions

- **Public DNS and trusted TLS**: `realm.swcstudio.space` had no public DNS record during the
  proof. The Nginx vhost `/etc/nginx/sites-available/realm.swcstudio.space.conf` proxies only
  `/mcp` and `/healthz` to the loopback gateway, and the proof reached it through temporary
  local resolution and a temporary self-signed CA. Adding the public DNS record and issuing a
  trusted certificate (the vhost already has the `/var/www/certbot` ACME location) remain owner
  deployment actions.
- No Packer build of the Kata guest image was run; the proof used a digest-pinned local image.
- No live Boundary or Waypoint deployment; their optional configs remain untested.
- The proof policy used `capabilityTokens.mode=off` (the documented Phase 124 gateway default
  client host-attach limit), a loopback Substrate handle bridge for the Realm-to-Substrate
  session id mapping, and both codeblocks landed in the second writer's worktree (no
  cross-worktree propagation is implemented).
- Vault has no auto-unseal: after a host reboot it must be unsealed with the owner-held key.
- The live local `realm doctor --fix --dry-run` run with the suite connection/token environment
  reported `hashicorp-suite: pass` and `isolation: pass` (no fixes applied). The daemon path of
  `realm doctor` reads the daemon process environment, so the suite env must be present on the
  daemon service for that path.
