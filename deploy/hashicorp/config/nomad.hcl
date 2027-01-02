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

# Consul service discovery for the gateway and Kata guest jobs. Rendered by the owner outside
# the repository; never commit a token value.
consul {
  address = "127.0.0.1:8500"
  token   = "@@CONSUL_MANAGEMENT_TOKEN@@"
}

# Never reap Docker containers this Nomad client did not create (shared Docker hosts).
plugin "docker" {
  config {
    # The nomad-kata backend schedules guests through this Docker runtime (the host maps
    # kata-runtime to its installed Kata shim) and bind-mounts the project folder at /workspace.
    allow_runtimes = ["kata-runtime"]
    volumes {
      enabled = true
    }
    gc {
      dangling_containers {
        enabled = false
      }
    }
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

# Nomad 1.9 bootstrap ACL: the management token is created once with `nomad acl bootstrap`
# (or seeded from the owner's secret store) and never stored in this repository.
acl {
  enabled = true
}

advertise {
  http = "127.0.0.1"
  rpc  = "127.0.0.1"
  serf = "127.0.0.1"
}

telemetry {
  disable_hostname = true
  prometheus_metrics = true
}
