#!/usr/bin/env bash
# Realm HashiCorp suite installer (Phase 125, FAB-18).
#
# Idempotent: Terraform applies only when its plan reports changes; Consul service
# registration is declarative; Vault credential paths are verified, never created or
# rewritten. A second run with the same inputs changes nothing.
#
# Owner approval gate: apply refuses unless REALM_HASHICORP_OWNER_APPROVED=yes is set in the
# environment of the owner-approved run. --plan is read-only: it verifies prerequisites,
# private bindings and pending drift, and applies nothing.
#
# The suite is never exposed publicly: the committed configs must bind loopback or a private
# interface, the Consul registration must advertise a loopback/private address, and after
# apply every listener on a suite port is checked with ss. Secret values are never passed on
# argv, written to logs or stored in Terraform state.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
VERSIONS_FILE="${SCRIPT_DIR}/versions.env"
TERRAFORM_DIR="${SCRIPT_DIR}/terraform"
CONFIG_DIR="${SCRIPT_DIR}/config"
CONSUL_SERVICE_FILE="${SCRIPT_DIR}/consul/realm-gateway-service.json"
CREDENTIAL_PATHS_FILE="${SCRIPT_DIR}/vault/credential-paths.json"

APPROVAL_VAR="REALM_HASHICORP_OWNER_APPROVED"
APPROVAL_VALUE="yes"
SUITE_PORTS=(4646 4647 4648 8500 8501 8300 8301 8302 8200 8201 9200 9201 9202 9701 9702 8443)

log() { printf 'hashicorp-install: %s\n' "$*"; }
die() { printf 'hashicorp-install: refused: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: deploy/hashicorp/install.sh [--plan]

  --plan      Read-only: verify prerequisites, private bindings and pending Terraform drift.
              Applies nothing and needs no approval.
  (no args)   Apply the checked-in assets. Requires REALM_HASHICORP_OWNER_APPROVED=yes after
              the owner approves the live deployment.

The supported suite is Nomad, Consul, Vault, Terraform and Packer. Boundary and Waypoint are
pinned, private-only and optional; operator SSH remains the way in. No suite service is ever
exposed publicly.
EOF
}

MODE="apply"
case "${1:-}" in
  "") ;;
  --plan) MODE="plan" ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; die "unknown argument: ${1:-}" ;;
esac

if [[ "$MODE" == "apply" && "${REALM_HASHICORP_OWNER_APPROVED:-}" != "$APPROVAL_VALUE" ]]; then
  die "owner approval is required: rerun with ${APPROVAL_VAR}=${APPROVAL_VALUE} only after the owner approves the live deployment (see deploy/hashicorp/README.md)"
fi

# The pinned versions are shell assignments owned by this directory.
# shellcheck source=versions.env
. "$VERSIONS_FILE"

is_private_bind() {
  local host="${1:-}" second
  # Strip an interface zone suffix (for example 100.93.222.46%tailscale0).
  host="${host%%\%*}"
  case "$host" in
    "127."*|"localhost"|"::1"|"10."*|"192.168."*|"172.1"[6-9]."*"|"172.2"[0-9]."*"|"172.3"[01]."*")
      return 0
      ;;
    "100."*)
      # Tailscale CGNAT range 100.64.0.0/10.
      second="${host#100.}"
      second="${second%%.*}"
      case "$second" in
        ""|*[!0-9]*)
          return 1
          ;;
      esac
      if ((10#$second >= 64 && 10#$second <= 127)); then
        return 0
      fi
      return 1
      ;;
    [Ff][CcDd]*|"fe"[89ab]*|"fe"[89AB]*)
      # IPv6 ULA fc00::/7 and link-local fe80::/10.
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

host_of() {
  local value="${1:-}" host
  host="$value"
  host="${host#http://}"
  host="${host#https://}"
  host="${host%%/*}"
  if [[ "$host" == \[*\]:* ]]; then
    host="${host%]:*}"
    host="${host#[}"
  else
    host="${host%:*}"
  fi
  host="${host%%\%*}"
  printf '%s' "$host"
}

# Refuse any committed config or service registration that names a wildcard or public address.
assert_private_configs() {
  local file line value host
  for file in "${CONFIG_DIR}"/*.hcl; do
    [[ -e "$file" ]] || continue
    while IFS= read -r line; do
      [[ "$line" =~ ^[[:space:]]*# ]] && continue
      if [[ "$line" =~ (bind_addr|client_addr|address|http|rpc|serf)[[:space:]]*=[[:space:]]*\"([^\"]+)\" ]]; then
        value="${BASH_REMATCH[2]}"
        host="$(host_of "$value")"
        if ! is_private_bind "$host"; then
          die "$(basename "$file") names '$value'; Nomad, Consul, Vault, Boundary and Waypoint must bind loopback or a private interface only"
        fi
      fi
    done < "$file"
  done

  local svc_addr
  svc_addr="$(sed -n -E 's/.*"address"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' "$CONSUL_SERVICE_FILE" | head -n 1)"
  if [[ -z "$svc_addr" ]] || ! is_private_bind "$svc_addr"; then
    die "the Consul service registration must advertise a loopback or private address (got '${svc_addr:-none}')"
  fi
  log "private bindings verified in config/ and consul/"
}

# Refuse a listener on any suite port bound to a wildcard or public address.
assert_private_listeners() {
  command -v ss >/dev/null 2>&1 || die "ss is required to verify that no suite port listens publicly"
  local listeners line state recv send local_addr peer port host
  listeners="$(ss -ltnH 2>/dev/null)" || die "cannot read listening sockets with ss"
  if [[ -z "$listeners" ]]; then
    log "no listeners on suite ports"
    return 0
  fi
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    read -r state recv send local_addr peer _rest <<<"$line" || true
    [[ -n "${local_addr:-}" ]] || continue
    port="${local_addr##*:}"
    case " ${SUITE_PORTS[*]} " in
      *" ${port} "*) ;;
      *) continue ;;
    esac
    if [[ "$local_addr" == \[*\]* ]]; then
      host="${local_addr%]:*}"
      host="${host#[}"
    else
      host="${local_addr%:*}"
    fi
    if ! is_private_bind "$host"; then
      die "suite port ${port} listens on '${host}'; Nomad, Consul, Vault, Boundary and Waypoint must bind loopback or a private interface only"
    fi
  done <<<"$listeners"
  log "listeners on suite ports are loopback or private"
}

for tool in terraform packer nomad consul vault; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool '$tool' is not on PATH; install the pinned HashiCorp suite release first"
done

check_tool_version() {
  local tool="$1" want="$2" out
  out="$("$tool" version)" || die "cannot run '$tool version'"
  case "$out" in
    *"$want"*) ;;
    *) die "$tool is not the pinned version $want (see deploy/hashicorp/versions.env)" ;;
  esac
}

check_tool_version terraform "$TERRAFORM_VERSION"
check_tool_version packer "$PACKER_VERSION"
check_tool_version nomad "$NOMAD_VERSION"
check_tool_version consul "$CONSUL_VERSION"
check_tool_version vault "$VAULT_VERSION"

assert_private_configs
assert_private_listeners
log "pinned HashiCorp suite versions present (Boundary ${BOUNDARY_VERSION} and Waypoint ${WAYPOINT_VERSION} are optional, private-only)"

tf_plan_file="$(mktemp)"
trap 'rm -f "${tf_plan_file}"' EXIT

run_terraform() {
  terraform -chdir="$TERRAFORM_DIR" "$@"
}

log "terraform init"
run_terraform init -input=false -no-color

set +e
run_terraform plan -input=false -refresh=true -detailed-exitcode -out="$tf_plan_file" -no-color
plan_rc=$?
set -e

case "$plan_rc" in
  0)
    log "terraform: no changes (idempotent)"
    ;;
  2)
    if [[ "$MODE" == "plan" ]]; then
      log "terraform: changes pending (not applied in --plan)"
    else
      log "terraform apply"
      run_terraform apply -input=false -no-color "$tf_plan_file"
    fi
    ;;
  *)
    die "terraform plan failed with exit code $plan_rc"
    ;;
esac

if [[ "$MODE" == "plan" ]]; then
  log "plan complete: nothing was applied; run without --plan with owner approval to apply"
  exit 0
fi

# Consul registration is declarative: registering the same service id and payload again is a no-op.
# The checked-in file is a Consul service-definition file (service root, lowercase keys).
if ! consul services register "$CONSUL_SERVICE_FILE" >/dev/null; then
  die "Consul service registration failed; ensure the loopback Consul agent is up and CONSUL_HTTP_TOKEN is set in the owner-approved environment"
fi
log "consul service realm-gateway registered (idempotent)"

# Vault credential paths are owned by vault/credential-paths.json. Values are seeded once by
# the owner directly in Vault; this verifies existence without reading or printing a value.
verify_vault_paths() {
  local path count=0
  while IFS= read -r path; do
    [[ -z "$path" ]] && continue
    count=$((count + 1))
    if ! vault kv metadata get -format=json "$path" >/dev/null 2>&1; then
      die "Vault credential path '${path}' is missing; seed it once with 'vault kv put ${path} ...' using values kept outside the repository, then rerun"
    fi
  done < <(sed -n 's/^[[:space:]]*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$CREDENTIAL_PATHS_FILE")
  if [[ "$count" -eq 0 ]]; then
    die "no credential paths were read from vault/credential-paths.json"
  fi
  log "vault credential paths verified (${count})"
}

verify_vault_paths
assert_private_listeners

log "done: suite assets applied privately; Boundary and Waypoint remain optional and private, and operator SSH remains the way in"
