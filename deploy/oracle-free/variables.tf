# --- OCI authentication (from `oci setup keys` + the Console) ---

variable "tenancy_ocid" {
  description = "OCID of your tenancy (Console -> Profile -> Tenancy)"
  type        = string
}

variable "user_ocid" {
  description = "OCID of the user whose API key signs requests (Console -> Profile -> My profile)"
  type        = string
}

variable "fingerprint" {
  description = "Fingerprint of the API signing key registered on the user"
  type        = string
}

variable "private_key_path" {
  description = "Local path to the API signing private key (PEM)"
  type        = string
}

variable "region" {
  description = "OCI region identifier, e.g. eu-frankfurt-1 (this is your locked home region)"
  type        = string
}

variable "compartment_ocid" {
  description = "OCID of the compartment to provision into (root tenancy OCID is fine for a personal setup)"
  type        = string
}

# --- Access ---

variable "ssh_public_key" {
  description = "SSH public key contents for instance access (ubuntu user)"
  type        = string
}

variable "ssh_source_cidr" {
  description = "CIDR allowed to reach SSH (port 22). Required — set to your admin IP/CIDR. Use 0.0.0.0/0 only as a deliberate, explicit choice."
  type        = string

  validation {
    condition     = can(cidrhost(var.ssh_source_cidr, 0))
    error_message = "ssh_source_cidr must be a valid CIDR (e.g. 203.0.113.4/32)."
  }
}

# --- Instance sizing ---

variable "instance_display_name" {
  description = "Display name for the compute instance"
  type        = string
  default     = "dofek"
}

variable "availability_domain_index" {
  description = "Index into the region's availability domains. Bump this (0,1,2) to retry a different AD on 'Out of host capacity'."
  type        = number
  default     = 0
}

variable "instance_ocpus" {
  description = "Ampere A1 OCPUs requested by this deployment; verify tenancy limits and cost before applying"
  type        = number
  default     = 4
}

variable "instance_memory_gb" {
  description = "Ampere A1 memory requested by this deployment; verify tenancy limits and cost before applying"
  type        = number
  default     = 24
}

# --- Storage (defaults total 200 GB across boot and data volumes) ---

variable "boot_volume_size_gb" {
  description = "Boot volume size in GB"
  type        = number
  default     = 50
}

variable "data_volume_size_gb" {
  description = "Dedicated data volume size in GB at /mnt/dofek-data. Production requires this volume."
  type        = number
  default     = 150
}

variable "data_filesystem_uuid" {
  description = "UUID of the preformatted ext4 filesystem on the data volume. Cloud-init waits for a device with this UUID and refuses to format blank or mismatched devices."
  type        = string
  default     = "450afc84-97ef-4dfe-9b31-cd6d639a5ba2"

  validation {
    condition     = var.data_volume_size_gb == 0 || can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.data_filesystem_uuid))
    error_message = "data_filesystem_uuid must be a valid UUID when data_volume_size_gb > 0."
  }
}
