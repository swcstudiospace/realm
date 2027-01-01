# Realm server policy (Phase 125, FAB-18). Read-only access to the server's own Nomad/Kata
# and daemon credential paths; no write, no token issuance, no other component's paths.

path "realm/data/nomad-kata/*" {
  capabilities = ["read"]
}

path "realm/metadata/nomad-kata/*" {
  capabilities = ["list"]
}

path "realm/data/server/*" {
  capabilities = ["read"]
}

path "realm/metadata/server/*" {
  capabilities = ["list"]
}
