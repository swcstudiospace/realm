# Realm private MCP gateway job (Phase 125, FAB-18). Registered by Terraform in the realm
# namespace. The gateway listens on loopback only; the public HTTPS name is terminated by the
# owner-approved reverse proxy outside this job. No bridge networking, no public port.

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
        # Resolved from the Nomad client's PATH; pin the host binary to the reviewed build.
        command = "realm-gateway"
        args    = ["--listen", "127.0.0.1:8443"]
      }

      env {
        # Private loopback endpoints only. Credentials are read from Vault through the
        # realm-gateway policy; no token is set in this job file.
        REALM_VAULT_ADDR  = "https://127.0.0.1:8200"
        REALM_NOMAD_ADDR  = "http://127.0.0.1:4646"
        REALM_CONSUL_ADDR = "http://127.0.0.1:8500"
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
