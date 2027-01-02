# The Realm Nomad namespace and the private MCP gateway job. Apply is idempotent: the
# namespace and job converge to the checked-in specs, and the realm-kata-guest template under
# ../nomad/ is rendered per project by the Nomad/Kata backend (Phase 123), not registered as
# a standing job.

resource "nomad_namespace" "realm" {
  name        = "realm"
  description = "Realm projects, Kata guest jobs and the private MCP gateway (Phase 125)."
}

locals {
  realm_gateway_jobspec = templatefile("${path.module}/../nomad/realm-gateway.nomad.hcl", {
    gateway_binary = var.gateway_binary_path
    gateway_config = var.gateway_config_path
  })
}

resource "nomad_job" "realm_gateway" {
  jobspec                 = local.realm_gateway_jobspec
  deregister_on_destroy   = true
  deregister_on_id_change = true
  detach                  = false
}
