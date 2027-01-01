# Packer template for the Realm Kata guest image (Phase 125, FAB-18).
# Builds a qcow2 guest disk image from a pinned base cloud image. No host-local path is
# committed: the operator passes the base image location and an ephemeral build key.
# The image carries the Realm sandbox user (uid 1001), the /sandbox home and the /workspace
# mount point; the host's pinned Kata runtime provides the agent matching KATA_VERSION.

packer {
  required_version = ">= 1.11.0"

  required_plugins {
    qemu = {
      source  = "github.com/hashicorp/qemu"
      version = "~> 1.1"
    }
  }
}

variable "base_image_url" {
  type        = string
  description = "URL or path of the pinned base qcow2 image, supplied by the operator at build time."
}

variable "base_image_checksum" {
  type        = string
  description = "Checksum of the base image in the form sha256:<hex>, or 'none' only for a local operator-verified copy."
}

variable "build_ssh_private_key_file" {
  type        = string
  description = "Path to the ephemeral SSH build key on the build host; supplied by the operator and never committed."
}

variable "build_ssh_username" {
  type        = string
  default     = "ubuntu"
  description = "Login user of the base cloud image."
}

variable "kata_version" {
  type        = string
  default     = "3.17.0"
  description = "Pinned Kata Containers version recorded in and baked into the guest image."
}

variable "guest_version" {
  type        = string
  default     = "1.0.0"
  description = "Version label of the Realm guest image."
}

variable "output_directory" {
  type        = string
  default     = "output-realm-kata"
  description = "Build output directory, relative to the build directory."
}

source "qemu" "realm_kata" {
  iso_url          = var.base_image_url
  iso_checksum     = var.base_image_checksum
  disk_image       = true
  output_directory = var.output_directory
  format           = "qcow2"
  accelerator      = "kvm"
  headless         = true
  ssh_username     = var.build_ssh_username
  ssh_private_key_file = var.build_ssh_private_key_file
  ssh_timeout      = "15m"
  shutdown_command = "sudo -n shutdown -P now"
}

build {
  name    = "realm-kata-guest"
  sources = ["source.qemu.realm_kata"]

  provisioner "shell" {
    scripts = ["scripts/provision-kata-guest.sh"]
    environment_vars = [
      "KATA_VERSION=${var.kata_version}",
      "REALM_GUEST_VERSION=${var.guest_version}",
    ]
  }
}
