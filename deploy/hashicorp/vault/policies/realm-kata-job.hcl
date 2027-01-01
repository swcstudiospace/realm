# Realm Kata guest policy (Phase 125, FAB-18). A guest job may read only its own project
# credential path; no other project, no server path and no write capability.

path "realm/data/nomad-kata/projects/*" {
  capabilities = ["read"]
}

path "realm/metadata/nomad-kata/projects/*" {
  capabilities = ["list"]
}
