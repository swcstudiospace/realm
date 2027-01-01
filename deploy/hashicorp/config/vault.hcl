# Reference Vault server configuration for the Realm host (Phase 125, FAB-18).
# The API listener is loopback-only and TLS is required. Unseal shares and the root token
# are held by the owner outside the repository.

storage "raft" {
  path    = "/var/lib/vault/data"
  node_id = "realm-dedicated-1"
}

listener "tcp" {
  address       = "127.0.0.1:8200"
  tls_disable   = false
  tls_cert_file = "/etc/vault/tls/server.crt"
  tls_key_file  = "/etc/vault/tls/server.key"
}

api_addr      = "https://127.0.0.1:8200"
cluster_addr  = "https://127.0.0.1:8201"
disable_mlock = true
