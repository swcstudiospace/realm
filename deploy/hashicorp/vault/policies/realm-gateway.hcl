# Realm gateway policy (Phase 125, FAB-18). The private MCP gateway reads only its own
# credential paths (admin token, binding-receipt signing key); it cannot read the server's
# Nomad/Kata credentials or any other component's path.

path "realm/data/gateway/*" {
  capabilities = ["read"]
}

path "realm/metadata/gateway/*" {
  capabilities = ["list"]
}
