# Vault KV v2 mount and Realm policies. Credential values are seeded once by the owner
# directly in Vault (paths listed in ../vault/credential-paths.json) and are never held in
# Terraform state, tfvars or the repository.

resource "vault_mount" "realm" {
  path        = "realm"
  type        = "kv-v2"
  description = "Realm deployment credentials (nomad-kata runtime, MCP gateway, server); values are seeded out-of-band."
}

locals {
  realm_policies = {
    "realm-server"   = "${path.module}/../vault/policies/realm-server.hcl"
    "realm-gateway"  = "${path.module}/../vault/policies/realm-gateway.hcl"
    "realm-kata-job" = "${path.module}/../vault/policies/realm-kata-job.hcl"
  }
}

resource "vault_policy" "realm" {
  for_each = local.realm_policies

  name   = each.key
  policy = file(each.value)
}
