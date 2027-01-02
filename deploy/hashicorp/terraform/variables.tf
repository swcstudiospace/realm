# Inputs for the Realm HashiCorp deployment (Phase 125, FAB-18). Addresses default to the
# loopback endpoints of the checked-in agent configs and may be moved only to a private
# management interface. Tokens are not variables: export NOMAD_TOKEN and VAULT_TOKEN in the
# owner-approved operator shell, or use a Vault token helper; never commit a token.

variable "nomad_address" {
  type        = string
  default     = "https://127.0.0.1:4646"
  description = "Nomad HTTPS API address on loopback or a private interface; TLS material comes from NOMAD_CACERT, NOMAD_CLIENT_CERT and NOMAD_CLIENT_KEY in the operator environment."

  validation {
    condition     = can(regex("^(https?://)?(127\\.|localhost(:|/|$)|10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.)", var.nomad_address))
    error_message = "The Nomad address must stay on loopback or a private network; Nomad is never exposed publicly."
  }
}

variable "gateway_binary_path" {
  type        = string
  default     = "/usr/local/bin/realm"
  description = "Absolute path to the Realm CLI binary on the Nomad client host."

  validation {
    condition     = can(regex("^/[^\\x00-\\x1f]+$", var.gateway_binary_path)) && !can(regex("(^|/)\\.\\.(/|$)", var.gateway_binary_path))
    error_message = "The gateway binary path must be an absolute host path with no '..' segment."
  }
}

variable "gateway_config_path" {
  type        = string
  default     = "/etc/realm/gateway.json"
  description = "Absolute path the owner writes the validated gateway config to before apply (mode 0600); values are never stored in Terraform state."

  validation {
    condition     = can(regex("^/[^\\x00-\\x1f]+$", var.gateway_config_path)) && !can(regex("(^|/)\\.\\.(/|$)", var.gateway_config_path))
    error_message = "The gateway config path must be an absolute host path with no '..' segment."
  }
}

variable "vault_address" {
  type        = string
  default     = "https://127.0.0.1:8200"
  description = "Vault HTTP API address on loopback or a private interface."

  validation {
    condition     = can(regex("^(https?://)?(127\\.|localhost(:|/|$)|10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.)", var.vault_address))
    error_message = "The Vault address must stay on loopback or a private network; Vault is never exposed publicly."
  }
}
