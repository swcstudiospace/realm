# Realm Nomad/Kata project guest job template (v19.0, FAB-12..14).
#
# One Kata guest per Realm project folder:
#   - the project folder is the guest's ONLY workspace mount (/workspace);
#   - no bridge networking: the Docker task uses network_mode "none" and no ports;
#   - CPU, memory and PID limits mirror the policy's resource limits;
#   - the Docker task driver runs the container through the Kata runtime.
#
# Placeholders are replaced by the operator (or Phase 125 deployment assets):
#   {{JOB_ID}}           realm-<24 hex> project job id
#   {{PROJECT_FOLDER}}   absolute canonical path of the project folder
#   {{GUEST_IMAGE}}      digest-pinned guest image reference
#   {{CPU_MHZ}}          CPU limit in MHz (2 cores = 2000)
#   {{MEMORY_MB}}        memory limit in MiB
#   {{PIDS_LIMIT}}       PID limit
#
# The installer copies this template under the Realm state layout; it starts no listener
# and never configures public Nomad exposure.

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
        # No bridge networking and no port mappings: the Docker guest has no network interfaces.
        network_mode = "none"

        # The project folder is the guest's ONLY workspace mount: no other bind, volume or
        # host socket is mounted into the guest.
        volumes = ["{{PROJECT_FOLDER}}:/workspace"]

        pids_limit = {{PIDS_LIMIT}}
      }

      resources {
        cpu        = {{CPU_MHZ}}
        memory     = {{MEMORY_MB}}
        memory_max = {{MEMORY_MB}}
      }
    }
  }
}
