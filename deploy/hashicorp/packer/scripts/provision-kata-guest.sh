#!/usr/bin/env bash
# Provision the Realm Kata guest image (Phase 125, FAB-18). Runs inside the Packer build VM.
# Idempotent: rerunning against the same base image leaves the same guest state.
set -euo pipefail

KATA_VERSION="${KATA_VERSION:?KATA_VERSION is required}"
REALM_GUEST_VERSION="${REALM_GUEST_VERSION:?REALM_GUEST_VERSION is required}"

export DEBIAN_FRONTEND=noninteractive

sudo apt-get update -y
sudo apt-get install -y --no-install-recommends ca-certificates curl jq

# Realm sandbox user (uid 1001, no host secrets): the guest workload runs as this user.
if ! id -u sandbox >/dev/null 2>&1; then
  sudo useradd --uid 1001 --create-home --home-dir /sandbox --shell /bin/bash sandbox
fi

# Sandbox home and workspace mount point. /workspace is the only host mount a guest receives.
sudo install -d -m 0755 -o sandbox -g sandbox /sandbox
sudo install -d -m 0755 -o sandbox -g sandbox /workspace

# Record the pins for the deployment receipt; no credential is written into the image.
printf 'kata_version=%s\nrealm_guest_version=%s\n' "$KATA_VERSION" "$REALM_GUEST_VERSION" \
  | sudo tee /etc/realm-guest-image >/dev/null
