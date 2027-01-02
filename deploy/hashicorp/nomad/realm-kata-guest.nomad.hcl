# Canonical Realm Kata guest job template for Phase 125 (matches deploy/nomad/realm-project-guest.nomad.hcl,
# FAB-12..14, and the Nomad/Kata backend's job shape). One guest per Realm project folder:
#   - the project folder is the guest's ONLY workspace mount (/workspace);
#   - no bridge networking: Docker network_mode "none" and no ports;
#   - the Docker task driver runs the digest-pinned guest image through kata-runtime;
#   - the Nomad/Kata backend registers these jobs in the cluster's default namespace.
#
# Placeholders are replaced by the operator or deployment tooling:
#   {{JOB_ID}}         realm-<24 hex> project job id
#   {{PROJECT_FOLDER}} absolute canonical path of the project folder
#   {{GUEST_IMAGE}}    digest-pinned guest image reference built by packer/realm-kata.pkr.hcl
#   {{CPU_MHZ}}        CPU limit in MHz (2 cores = 2000)
#   {{MEMORY_MB}}      memory limit in MiB
#   {{PIDS_LIMIT}}     PID limit

job "{{JOB_ID}}" {
  datacenters = ["dc1"]
  namespace   = "default"
  type        = "service"

  meta {
    "realm.managed"        = "true"
    "realm.workspace_root" = "{{PROJECT_FOLDER}}"
  }

  group "realm-guest" {
    count = 1

    task "guest" {
      driver = "docker"

      config {
        image        = "{{GUEST_IMAGE}}"
        runtime      = "kata-runtime"
        network_mode = "none"
        volumes      = ["{{PROJECT_FOLDER}}:/workspace"]
        pids_limit   = {{PIDS_LIMIT}}
      }

      resources {
        cpu        = {{CPU_MHZ}}
        memory     = {{MEMORY_MB}}
        memory_max = {{MEMORY_MB}}
      }
    }
  }
}
