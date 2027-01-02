# Reference Consul agent configuration for the Realm host (Phase 125, FAB-18).
# Private binding only, ACL default deny; the HTTP API stays loopback-only.

datacenter  = "dc1"
node_name   = "realm-dedicated-1"
data_dir    = "/var/lib/consul"
bind_addr   = "127.0.0.1"
client_addr = "127.0.0.1"
server      = true
bootstrap_expect = 1

ports {
  http = 8500
  # No public DNS or gRPC listener is opened for the Realm suite.
  dns      = -1
  grpc     = -1
  grpc_tls = -1
}

acl {
  enabled        = true
  default_policy = "deny"
  tokens {
    # Rendered by the owner outside the repository; never commit a token value.
    initial_management = "@@CONSUL_MANAGEMENT_TOKEN@@"
  }
}

telemetry {
  disable_hostname = true
}
