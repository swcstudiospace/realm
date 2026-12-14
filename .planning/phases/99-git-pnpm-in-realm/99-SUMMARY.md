# Phase 99 Summary: Git + pnpm inside Realm (V16-TOOLS, SPE-48914)

## Diagnosis (live, 2026-12-14, two realms)
git/pnpm/curl: command not found in sandbox image. corepack present but HOME=/sandbox nonexistent -> mkdir ENOENT. Registry egress EACCES (no egressAllow). HITL: template egress registry.npmjs.org + github.com; bake all dev commands into image.

## Shipped
- #364 policy/doctor: init template egressAllow += registry.npmjs.org:443 + github.com:443; doctor `dev-tools` check (warn-never-fail, manual-only); runbook git/pnpm section. Verify 22.x+24.x green, Muse 5/5.
- #365 image: runtime stage apt-pins git 2.39.5, curl 7.88.1, jq 1.6, ripgrep 13, openssh-client 9.2, ca-certificates; corepack-prepared pnpm 11.8.0 baked cache (offline); /sandbox created owned 1001; git safe.directory for bound workspace. build:image ok x3; in-image smoke (git/pnpm/curl/jq/rg/ssh versions, offline pnpm) pass; expected-digests unchanged (reproducible).
- #367 follow-up: rendered egress binaries extended beyond node to /usr/bin/git|curl|ssh (else template egress admits only node); HOME=/sandbox retained per review F-1 (ssh/curl home-scoped state stays out of workspace bind). Verify green, Muse 5/5 (ship-merged).

## Accepted limitations
- **Live realm-level proof blocked by pre-existing host gateway fault**: gateway rejects EVERY sandbox create ("input does not match its published schema") — original image digest, stock docker.io/library/node:24, manual CLI creates all fail identically; unrelated to this diff (proven by baseline reproduction). Realm-level git/pnpm re-proof owed once gateway repaired. In-image proof stands.
- Operators must rebuild the image (npm run build:image) and re-pin the digest in config, and adopt egressAllow in existing policies (templates cover new inits; doctor dev-tools warns).
- Host stack note: diagnostic daemon restarts destroyed then-existing session containers (startup reap by design); sessions re-up once gateway creates succeed again. Host config/policy restored to pre-diagnosis originals (backups discarded after restore).
