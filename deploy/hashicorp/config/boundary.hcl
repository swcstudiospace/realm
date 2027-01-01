# Optional Boundary controller reference configuration (Phase 125, FAB-18).
# Boundary is pinned, private-only and never the only way in: operator SSH remains enabled
# whether or not Boundary or Waypoint are deployed. Its API binds loopback only.

listener "tcp" {
  address       = "127.0.0.1:9200"
  tls_disable   = false
  tls_cert_file = "/etc/boundary/tls/controller.crt"
  tls_key_file  = "/etc/boundary/tls/controller.key"
}

controller {
  name = "realm-boundary"
  database {
    url = "file:///var/lib/boundary/boundary.db"
  }
}

kms "aead" {
  purpose   = "root"
  aead_type = "aes-gcm"
  # Rendered by the owner outside the repository; never commit a root key.
  key       = "@@BOUNDARY_ROOT_KEY@@"
  key_id    = "realm-root"
}
