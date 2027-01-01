# Provider wiring. Addresses default to loopback and are validated in variables.tf. Tokens
# come from the environment of the owner-approved run (NOMAD_TOKEN, VAULT_TOKEN) and are
# never stored in tfvars, state or logs.

provider "nomad" {
  address = var.nomad_address
}

provider "vault" {
  address          = var.vault_address
  skip_child_token = true
}
