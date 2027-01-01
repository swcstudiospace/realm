# Reference Nomad agent configuration for the Realm host (Phase 125, FAB-18).
# Every listener binds loopback (or a private management interface in the operator's copy):
# Nomad is never exposed publicly. TLS and ACLs are enabled because the nomad-kata backend
# reads an https address and mTLS material from the state directory (FAB-13).

datacenter = "dc1"
region     = "global"
name       = "realm-dedicated-1"
bind_addr  = "127.0.0.1"
data_dir   = "/var/lib/nomad"

server {
  enabled          = true
  bootstrap_expect = 1
}

client {
  enabled = true
  # Kata guests are scheduled on this node through the Docker task driver's kata-runtime
  # (deploy/nomad/realm-project-guest.nomad.hcl); Realm jobs never use bridge networking.
  options {
    "driver.raw_exec.enable" = "1"
  }
}

tls {
  http = true
  rpc  = true
  ca_file   = "/etc/nomad/tls/ca.pem"
  cert_file = "/etc/nomad/tls/server.pem"
  key_file  = "/etc/nomad/tls/server-key.pem"
  verify_server_hostname = true
  verify_https_client    = true
}

acl {
  enabled        = true
  default_policy = "deny"
  tokens {
    # Rendered by the owner outside the repository; never commit a token value.
    initial_management = "@@NOMAD_MANAGEMENT_TOKEN@@"
  }
}

addresses {
  http = "127.0.0.1"
  rpc  = "127.0.0.1"
  serf = "127.0.0.1"
}

telemetry {
  disable_hostname = true
  prometheus_metrics = true
}
