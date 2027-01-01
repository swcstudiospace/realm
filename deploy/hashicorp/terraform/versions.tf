terraform {
  required_version = ">= 1.10.0"

  required_providers {
    nomad = {
      source  = "hashicorp/nomad"
      version = "2.5.1"
    }
    vault = {
      source  = "hashicorp/vault"
      version = "4.6.0"
    }
  }
}
