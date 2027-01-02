# Realm private MCP gateway job (Phase 125, FAB-18). Registered by Terraform in the realm
# namespace. This file is a Terraform template: terraform/nomad.tf substitutes
# ${gateway_binary} and ${gateway_config} from its variables. The gateway listens on loopback
# only; the public HTTPS name is terminated by the owner-approved reverse proxy outside this
# job. No bridge networking, no public port.

job "realm-gateway" {
  namespace   = "realm"
  type        = "service"
  datacenters = ["dc1"]
  priority    = 50

  meta {
    realm_component = "mcp-gateway"
    realm_exposure  = "reverse-proxy-only"
  }

  group "gateway" {
    count = 1

    network {
      mode = "host"
      port "gateway" {
        static = 8443
      }
    }

    service {
      name    = "realm-gateway"
      port    = "gateway"
      address = "127.0.0.1"
      tags    = ["realm", "mcp-gateway", "private"]

      check {
        type     = "http"
        path     = "/healthz"
        interval = "15s"
        timeout  = "2s"
      }
    }

    restart {
      attempts = 3
      interval = "5m"
      delay    = "10s"
      mode     = "fail"
    }

    ephemeral_disk {
      size = 256
    }

    task "gateway" {
      driver = "raw_exec"

      config {
        # The real Realm CLI serves the gateway from the validated config file placed by the
        # owner (mode 0600) at gateway_config_path; the gateway reads no environment.
        command = "${gateway_binary}"
        args    = ["gateway", "serve", "--config", "${gateway_config}"]
      }

      resources {
        cpu    = 1000
        memory = 512
      }

      logs {
        max_files     = 3
        max_file_size = 5
      }
    }
  }
}
