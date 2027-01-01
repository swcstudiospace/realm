#!/usr/bin/env bash
# Realm Nomad/Kata asset installer (v19.0, FAB-14).
#
# Installs the project guest job template beside the Realm state layout. It refuses unless
# both Nomad and the Kata runtime are installed on this host. It starts no listener, opens
# no port and writes no public exposure: Nomad must stay on loopback or a private mTLS
# endpoint (Realm reads its address, CA, client certificate, client key and ACL token from
# <stateDir>/nomad/ at mode 0600). Re-running it is idempotent.

set -euo pipefail

die() {
  printf 'realm nomad installer: %s\n' "$*" >&2
  exit 1
}

usage() {
  printf 'usage: %s [--target DIR]\n' "$0" >&2
}

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
template="${script_dir}/realm-project-guest.nomad.hcl"
target_dir=""

if [[ ${1:-} == "--target" ]]; then
  [[ $# -eq 2 ]] || { usage; die "--target needs one directory"; }
  target_dir="$2"
elif [[ $# -ne 0 ]]; then
  usage
  die "unexpected argument"
fi

if [[ -z "$target_dir" ]]; then
  if [[ -z ${REALM_NOMAD_DIR:-} && -z ${XDG_DATA_HOME:-} && -z ${HOME:-} ]]; then
    die "no target directory: set HOME, XDG_DATA_HOME or REALM_NOMAD_DIR, or pass --target"
  fi
  target_dir="${REALM_NOMAD_DIR:-${XDG_DATA_HOME:-${HOME:-}/.local/share}/realm/nomad}"
fi

[[ -n "$target_dir" ]] || die "no target directory"
[[ -f "$template" ]] || die "job template is missing beside the installer"
[[ ! -L "$target_dir" ]] || die "refusing symlinked target directory"

command -v nomad >/dev/null 2>&1 || die "Nomad is not installed (nomad not found); refusing"
command -v kata-runtime >/dev/null 2>&1 || die "Kata runtime is not installed (kata-runtime not found); refusing"

nomad_path="$(command -v nomad)"
kata_path="$(command -v kata-runtime)"
[[ -x "$nomad_path" ]] || die "Nomad binary is not executable; refusing"
[[ -x "$kata_path" ]] || die "Kata runtime binary is not executable; refusing"

mkdir -p -- "$target_dir"
chmod 0700 -- "$target_dir"

dest="${target_dir}/realm-project-guest.nomad.hcl"
if [[ -f "$dest" ]] && cmp -s -- "$template" "$dest"; then
  chmod 0600 -- "$dest"
  printf 'unchanged %s\n' "$dest"
  exit 0
fi

tmp="${dest}.tmp.$$"
trap 'rm -f -- "$tmp"' EXIT
cp -- "$template" "$tmp"
chmod 0600 -- "$tmp"
mv -f -- "$tmp" "$dest"
trap - EXIT
printf 'installed %s\n' "$dest"
