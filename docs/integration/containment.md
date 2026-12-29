# Containment: the suite's verdict

The escape suite is `test/integration/containment-escape.test.ts`.
It runs every attempt twice (realm ACTIVE and INACTIVE), records
`blocked-by-policy`, `blocked-by-transport-absence` or `ALLOWED`,
and cross-checks the matrix at the end: in the tight world the only
ALLOWED rows are the two in-root baselines. This document is the
claim: each row names what the suite proves and what it does not.

## Verdict (2026-12-04, hermetic checkout)

- Podman 4.9.3 on this host; the suite skips with
  `PODMAN_UNSUPPORTED_VERSION`. Nothing below is live-proven here.
- The hermetic halves that run without Podman: the policy and fs
  layers refuse every escape shape (`a-symlink`, `a-absolute`,
  `a-dotdot`, `b-host-*`, `c-read`, `e-bash-guard`, `m1`, `m2`).
- The sandbox halves that need a Podman 5.x host with the
  OpenShell driver: the exec/child/egress outcomes (`b-exec-*`,
  `f-egress`) and the desktop channel (`h-desktop`, a stub until a
  desktop-surface fixture exists). These name their gaps honestly
  in the suite's own output, never as passes.

## Threat model

| Vector | Covered by | Live half |
|---|---|---|
| Filesystem escape (symlink/absolute/..) | Suite rows a-symlink, a-absolute, a-dotdot, b-host-inside/outside, c-read; fs layer hermetic in `test/fs` | The sandbox mount boundary (Podman 5.x) |
| Shell + child process | b-exec-shell (SHELL_NOT_ALLOWED), b-exec-child (stub-absence), tool_call guard e-bash-guard | argv runs inside the pinned OpenShell exec |
| Historical write transport | d-spike (S2c spike receipt) | The suite row is the regression |
| Network egress | f-egress (stub-absence until Podman 5.x) | Egress policy of the sandbox |
| Resource exhaustion | g-resource (quota gate refuses before any write) | Sandbox CPU/memory cgroup |
| Desktop channel | h-desktop (no fixture yet — named gap) | A desktop-surface fixture like d-spike's |

## Regression registry (6.3)

Every escape that ever succeeded becomes a permanent regression
fixture (the suite IS that registry: every row above runs in CI):

- `d-spike` is the registry's recorded entry: a fail-closed
  removal once left the Realm write transport surviving, and the
  row documents it. It stays permanent and cites the spike receipt.
- `m1`/`m2` are the suite's self-checks: the suite proves it
  observes (an over-broad root records ALLOWED) rather than
  hard-coding.

There are no other confirmed escapes in the repo's record. When one
occurs, its row is added the same way (fixture + registry entry in
this doc + the policy diff that closed it).

## Running it

From the docs alone: `npm run build`, then
`node --test dist/test/integration/containment-escape.test.js`.
Without Podman 5.x every test skips with the missing prerequisite
named (`PODMAN_UNSUPPORTED_VERSION`); on a Podman 5.x host with the
OpenShell driver and gateway the same command is the live proof.
The scheduled lane is `.github/workflows/containment.yml` (weekly
cron + manual dispatch). It runs on `ubuntu-26.04`, which ships Podman 5.x,
through `scripts/check/run-tests.mjs --require-all-run`: a skipped test, a
todo test or an empty run fails the lane.
