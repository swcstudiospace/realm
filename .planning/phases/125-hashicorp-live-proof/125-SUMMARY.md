# Phase 125: HashiCorp deployment and live multi-agent proof — Summary

## Status

Complete for the requested Dedicated Server live proof on 2027-01-02, with the public DNS/TLS
exposure recorded as an owner deployment action. The checked-in HashiCorp assets and the
fail-closed `hashicorp-suite` doctor item were implemented and tested hermetically in the v19.0
phase PR; the live deployment, the live multi-agent proof (FAB-19) and the live suite-health run
were executed on the Dedicated Server on 2027-01-02. Dated evidence lives outside the repository
in the deployment evidence record (`v19-live-2027-01-02/evidence`).

## Requirements

- **FAB-18** — `deploy/hashicorp/` carries pinned versions and assets for Nomad, Consul, Vault,
  Terraform and Packer (Boundary and Waypoint pinned, private, never the only way in):
  `terraform/` (Nomad namespace/jobs, Vault policies/KV paths), `nomad/realm-gateway.nomad.hcl`
  and `nomad/realm-kata-guest.nomad.hcl`, `packer/` with its provisioning script,
  `consul/realm-gateway-service.json`, `vault/policies/*.hcl`, private reference configs and an
  idempotent `install.sh` that refuses apply without `REALM_HASHICORP_OWNER_APPROVED=yes`,
  rejects wildcard/public listeners and never exposes the suite publicly. The live deployment
  used the checked-in assets and found three fixes now folded in: the Nomad Docker plugin allows
  `kata-runtime` and bind volumes; the guest job uses Docker `network_mode = "none"` with no
  task-group network block (Nomad 1.9.4 network-hook workaround); the gateway job runs the
  release CLI through a root wrapper that drops to the service user.
- **FAB-19** — Live proof ran on the Dedicated Server on 2027-01-02: two agents on one project
  (agent A over SSH `muse-ssh`; agent B through the `realm.swcstudio.space` Nginx HTTPS vhost
  and bot token) edited one file through Realm on the `nomad-kata` backend; both codeblocks
  landed in the reconciled file; the Substrate live steering notice was observed by the other
  session; the continuum ledger carries the `reconcile` notice; the gateway Ed25519 binding
  receipt verified at the receipt seam. Dated evidence is kept outside the repository and
  referenced below.
- **FAB-20** — `hashicorpSuiteCheck` (`src/doctor/hashicorp-suite-check.ts`) reports Nomad,
  Consul and Vault reachability and token validity, fails closed on unreachable/invalid-token/
  unhealthy/probe failure, logs no secrets; registered in `realm doctor` as `hashicorp-suite`.
  The live local doctor run against the deployed suite reported `hashicorp-suite: pass`
  (`Nomad, Consul and Vault are reachable and their tokens verify`) and `isolation: pass`.

## What landed

- `deploy/hashicorp/**` (versions, Terraform, Nomad jobs, Packer, Consul, Vault policies/configs,
  installer, README).
- `src/doctor/hashicorp-suite-check.ts`, `src/doctor/checks.ts` registration.
- `docs/hashicorp-deploy.md`.
- Live-proof follow-up code: `src/runtime/nomad-guest-record.ts` (guest allocation identity
  written on start, removed on stop/destroy, cleared on reap) wired into
  `src/runtime/nomad-kata.ts`; `src/cli/receipt-authority.ts` uses the guest allocation epoch
  as the binding instance for Nomad sessions; `deploy/hashicorp/config/nomad.hcl` Docker plugin
  config; guest job templates.
- Tests: `test/doctor/hashicorp-suite-check.test.ts`, `test/gateway/gateway.test.ts`,
  `test/runtime/nomad-kata.test.ts`, `test/runtime/nomad-guest-record.test.ts`.

## Live proof record (2027-01-02, Dedicated Server)

- **Suite**: pinned Nomad 1.9.4 (dc1, mTLS + ACL), Consul 1.20.1 (ACL bootstrapped) and Vault
  1.18.3 (initialized/unsealed) bound loopback; Terraform 1.10.5 and Packer 1.11.2 present.
  `install.sh --plan` exited 0; owner-approved applies created six Terraform resources,
  registered the Consul service and re-ran idempotently (no Terraform changes); all five Vault
  credential paths were seeded and verified. The `realm-gateway` Nomad job is running on
  loopback and `GET /healthz` returned 200 `{"ok":true}`.
- **Proof sessions** (separate proof Realm state dir and a dedicated rootful Podman API socket so
  the proof daemon cannot reap production containers): proof project worktrees A and B, graph
  `realm-v19-live-proof`; both sessions active on `nomad-kata` with running Kata guest
  containers (`network_mode = none`), allocations recorded and threads registered.
- **Agent A (SSH, `muse-ssh`)**: forced-command `realm ssh-session` session wrote its fenced
  codeblock to `doc.md` through Realm at 2027-01-02T02:59:11.221Z (write sha256
  `1f36aa0223254c1fe43b64725096ba69500fe6f12287a5486e7e4b8fedba25ae`), then observed the
  Substrate steering notice.
- **Agent B (public MCP gateway)**: bot `live-proof-bot` through the Nginx HTTPS vhost
  `https://realm.swcstudio.space/mcp` received `initialize` 200 (session, binding receipt digest
  `bdbb5409780b454b4d0147abdde906f323d88876e9be05b7f156fcaf1ea22656`, host `mcp-gateway`,
  checks `daemon-session-active` + `host-presence-live`), listed 19 tools including `write`, and
  wrote its fenced codeblock at 2027-01-02T02:59:15.326Z (sha256
  `1171f907bd39eccdd64395cdad872a5a897853f0c7a9ba15b1fa70f2ffdf04cc`).
- **Reconciliation and steering**: one continuum `reconcile` notice at
  2027-01-02T02:59:16.230Z with both thread ids; the reconciled `doc.md` contains both
  codeblocks; Substrate live steering directive
  `idem-f3ec002d2be6952d5f267a827a61fc24e1eb015bbf7607ca640b7368c827e49a` was observed by agent
  A via `steering_list` with the notice body naming thread `p0a94d7ddf339`, file `doc.md` and
  both threads.
- **Receipt seam**: `verifyBindingReceipt` accepted the gateway receipt at 2027-01-02T02:59:21Z
  (contract `realm-binding-receipt` 1.1; gateway health, active daemon session and live binding
  all true) using the issuer's own state-dir authority (anchor key, binding instance and
  issuance register).
- **Doctor**: live local `realm doctor --fix --dry-run` with the suite connection/token env
  reported `hashicorp-suite: pass` and `isolation: pass`; no fixes were applied. The daemon
  path of `realm doctor` reads the daemon process environment, so the suite env must be set on
  the daemon service for that path.

## Verification

- Local targeted tests: 18/18 `nomad-kata` + `nomad-guest-record` tests passed; earlier phase
  batches (69 tests) and doctor/gateway suites passed; ESLint clean on changed TS files;
  `npm run build` exit 0.
- Live proof orchestrator exited 0 with `LIVE_PROOF_OK`; all checks above observed in dated
  evidence under `v19-live-2027-01-02/evidence` (`LIVE-PROOF-RESULT.md`, `run-live-proof.out`,
  `ssh-agent-a.log`, `gateway-agent-b.log`, `gateway-receipt.json` + verdict,
  `reconciled-doc.md`, `continuum-ledger.jsonl`, `audit-thread-{a,b}.jsonl`,
  `steering-session.json`, `steering-bridge.log`, `doctor-live-local.json`, install logs).

## Caveats and owner actions

- **Public DNS/TLS**: `realm.swcstudio.space` had no public DNS record during the proof (public
  Cloudflare authoritative NXDOMAIN); no Cloudflare API credential exists on the host. The Nginx
  vhost `/etc/nginx/sites-available/realm.swcstudio.space.conf` (installed outside the repository)
  proxies only `/mcp` and `/healthz` to the loopback gateway; the proof reached it by temporary
  local name resolution with a temporary self-signed CA. Owner action: add the public DNS record
  for `realm.swcstudio.space` pointing at the Dedicated Server and replace the self-signed cert
  with a trusted certificate (the vhost already has the `/var/www/certbot` ACME location).
- **Proof policy**: `capabilityTokens.mode=off` (the documented Phase 124 default gateway client
  host-attach limit); `allowUnrestrictedUnixSockets=true` for Landlock ABI 8. Production Realm
  keeps default fail-closed/enforce policy.
- **Steering handle bridge**: a loopback deployment bridge maps Realm thread session ids to
  Substrate live-session handles (`ls_...`); the real directive is in Substrate and was observed
  by the other session there.
- **Cross-worktree propagation**: both codeblocks are in the reconciled file in the second
  writer's worktree (B); the first writer's worktree keeps its own edit; propagation to all
  worktrees is not implemented.
- **Image build**: no Packer image build ran; the proof used a digest-pinned local Kata guest
  image and the host Docker `kata-runtime` runtime alias.
- **Vault**: no auto-unseal; after a host reboot the owner-held unseal key is required.
