# Phase 125: HashiCorp deployment and live multi-agent proof — Summary

## Status

Complete for the requested Dedicated Server live proof on 2027-01-02. The checked-in HashiCorp
assets and the fail-closed `hashicorp-suite` doctor item were implemented and tested hermetically
in the v19.0 phase PR; the live deployment, the live multi-agent proof (FAB-19) and the live
suite-health run were executed on the Dedicated Server on 2027-01-02. After the owner added the
public DNS record, a trusted Let's Encrypt certificate was installed and the public MCP gateway
E2E passed 18/18 checks through the Cloudflare edge and origin. Dated evidence lives outside the
repository in the deployment evidence record (`v19-live-2027-01-02/evidence`).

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

## Public DNS/TLS and public gateway E2E (2027-01-02, after owner added DNS)

- The original 02:59Z FAB-19 proof reached the Nginx vhost through temporary local resolution and
  a temporary self-signed CA. The owner then added the public DNS record and the trusted cert was
  issued before the public E2E run below.
- DNS: Cloudflare authoritative nameservers `kanye.ns.cloudflare.com` and
  `laila.ns.cloudflare.com` return `realm.swcstudio.space A 69.30.247.163`; `1.1.1.1` and
  `8.8.8.8` resolve the same record. At initial test time `9.9.9.9` and the host's local
  split-DNS stub still served the earlier negative cache; the local resolver loop was fixed and
  verified later that day (next bullet).
- Local DNS (fixed 2027-01-02 14:42Z): Tailscale's admin search domain `swcstudio.space`, with
  no Tailscale global nameserver, appeared as a `tailscale0` routing/search domain in
  systemd-resolved and looped local queries through `100.100.100.100`, returning SERVFAIL. The
  host removed `swcstudio.space` from the `tailscale0` routing domains (preserving
  `hedgehog-mooneye.ts.net` and Tailscale reverse/`~ts.net` routes) and enabled a host-local
  systemd oneshot/timer (`realm-local-dns-fix.service`/`.timer`, every 5s) to reapply the
  removal. Verified: timer enabled/active and oneshot exit 0; local `getent`/`dig @127.0.0.53`
  resolve `realm.swcstudio.space` to `69.30.247.163`; local `curl` (no `--resolve`/DoH) returns
  `/healthz` HTTP 200 `ssl_verify=0` `remote_ip=69.30.247.163`, port 80 HTTP 301 and
  unauthenticated `/mcp` 401 `POLICY_DENIED`; MagicDNS FQDNs/short names still resolve; an
  emulated Tailscale re-add was removed within 8s. Evidence:
  `v19-live-2027-01-02/evidence/local-dns-fix-20270102/verify-now.txt`, appended to
  `LIVE-PROOF-RESULT.md`. Permanent upstream cleanup: remove `swcstudio.space` from Tailscale
  admin Search Domains or set a global nameserver.
- TLS: `certbot certonly --webroot` issued Let's Encrypt `CN=realm.swcstudio.space` (issuer
  `Let's Encrypt YE1`, expires `2027-04-02`, SAN `DNS:realm.swcstudio.space`); the Nginx vhost
  uses `/etc/letsencrypt/live/realm.swcstudio.space/{fullchain,privkey}.pem`. Origin chain
  verification passes, the Cloudflare edge serves its universal `*.swcstudio.space` certificate,
  and `GET /healthz` returns 200 `{"ok":true}` through origin `69.30.247.163` and Cloudflare edge
  IPs `104.21.58.224` / `172.67.209.85`.
- Public MCP gateway E2E passed 18/18 checks: missing/invalid bearer -> 401 `POLICY_DENIED`
  (`Unauthorized`) with no tool leak; unknown session -> 404; public `initialize` over the
  Cloudflare edge returned protocol `2025-11-25`, serverInfo `agent-realm 0.18.76`, and binding
  receipt digest `8459ad392487bcb642fe5162130615873f1442a858c4b1afb40c40556cb7e73c`
  (`mcp-gateway`) accepted at the receipt seam (`realm-binding-receipt` 1.1); `tools/list`
  returned 19 tools; `tools/call` status/write/read succeeded with
  `public-e2e-20270102-1798860898.md` sha256
  `f20efc686e61051ad185f7fe3171dec030606d0c64577754d19d3e33ef5b0a3f`; workspace scoping refusals
  returned `POLICY_DENIED` with no forbidden daemon audit change; a 160-request concurrent burst
  produced `{"200":122,"429":38}` with `gateway.rate.refuse` audit lines and 2 req/s refill;
  required gateway audit events were present without token, `Bearer`, receipt signature/digest or
  `checksDigest` leakage.
- Evidence: `v19-live-2027-01-02/evidence/public-e2e-20270102/SUMMARY.md`, `result.json` and raw
  response files, appended to `LIVE-PROOF-RESULT.md`; script `public-e2e.py`.

## Verification

- Local targeted tests: 18/18 `nomad-kata` + `nomad-guest-record` tests passed; earlier phase
  batches (69 tests) and doctor/gateway suites passed; ESLint clean on changed TS files;
  `npm run build` exit 0.
- Live proof orchestrator exited 0 with `LIVE_PROOF_OK`; all checks above observed in dated
  evidence under `v19-live-2027-01-02/evidence` (`LIVE-PROOF-RESULT.md`, `run-live-proof.out`,
  `ssh-agent-a.log`, `gateway-agent-b.log`, `gateway-receipt.json` + verdict,
  `reconciled-doc.md`, `continuum-ledger.jsonl`, `audit-thread-{a,b}.jsonl`,
  `steering-session.json`, `steering-bridge.log`, `doctor-live-local.json`, install logs).
- Public DNS/TLS/gateway E2E: 18/18 checks passed over the Cloudflare edge and origin; evidence
  `v19-live-2027-01-02/evidence/public-e2e-20270102/SUMMARY.md` and `result.json`.
- Local DNS fix verification: timer enabled/active, oneshot `Result=success`/exit 0;
  `tailscale0` has zero `swcstudio.space` entries; local getent/dig/curl checks succeed
  (health 200 `ssl_verify=0`, HTTP 301, unauth MCP 401), MagicDNS resolves and emulated re-add
  removed in 8s; evidence `v19-live-2027-01-02/evidence/local-dns-fix-20270102/verify-now.txt`.

## Caveats and remaining limits

- **Public DNS/TLS and gateway**: configured and verified 2027-01-02 as recorded above. The
  Cloudflare DNS record, Let's Encrypt certificate, Nginx vhost and firewall are owner-managed
  outside the checked-in assets; the vhost proxies only `/mcp` and `/healthz` to the loopback
  gateway. The host-local DNS guard timer and script are also outside the checked-in
  assets; permanent cleanup is the Tailscale admin change recorded above.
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
