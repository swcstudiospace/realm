output "nomad_namespace" {
  value       = nomad_namespace.realm.name
  description = "Namespace that holds the Realm gateway and Kata guest jobs."
}

output "gateway_job" {
  value       = nomad_job.realm_gateway.name
  description = "Registered private MCP gateway job."
}

output "vault_mount" {
  value       = vault_mount.realm.path
  description = "KV v2 mount that holds Realm credential paths."
}

output "vault_policies" {
  value       = sort(keys(vault_policy.realm))
  description = "Vault policies installed from the checked-in files."
}
