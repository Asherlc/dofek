variable "primary_state_email" {
  description = "Unique identity-domain email for the primary Terraform state user."
  type        = string
}

variable "primary_state_public_key_path" {
  description = "Operator-local path to the primary state user's public signing key."
  type        = string
}

locals {
  primary_state_key = "primary/terraform.tfstate"
}

resource "oci_identity_user" "primary_state" {
  name           = "dofek-terraform-primary-state"
  description    = "Object Storage access for the primary Terraform backend."
  compartment_id = var.tenancy_ocid
  email          = var.primary_state_email
}

resource "oci_identity_group" "primary_state" {
  name           = "dofek-terraform-primary-state"
  description    = "Primary Terraform state and lock access."
  compartment_id = var.tenancy_ocid
}

resource "oci_identity_user_group_membership" "primary_state" {
  user_id  = oci_identity_user.primary_state.id
  group_id = oci_identity_group.primary_state.id
}

resource "oci_identity_api_key" "primary_state" {
  user_id   = oci_identity_user.primary_state.id
  key_value = file(var.primary_state_public_key_path)
}

resource "oci_identity_policy" "primary_state" {
  name           = "dofek-terraform-primary-state"
  description    = "Allow workspace listing, primary state updates and lock acquisition and release."
  compartment_id = var.tenancy_ocid

  # The native backend lists workspaces before reading the selected state.
  # Only the lock may be deleted. Conditional creation protects an existing lock.
  statements = [
    "Allow group ${oci_identity_group.primary_state.name} to inspect objects in tenancy where target.bucket.name = '${local.state_bucket_name}'",
    "Allow group ${oci_identity_group.primary_state.name} to manage objects in tenancy where all {target.bucket.name = '${local.state_bucket_name}', target.object.name = '${local.primary_state_key}', any {request.permission = 'OBJECT_READ', request.permission = 'OBJECT_CREATE', request.permission = 'OBJECT_OVERWRITE'}}",
    "Allow group ${oci_identity_group.primary_state.name} to manage objects in tenancy where all {target.bucket.name = '${local.state_bucket_name}', target.object.name = '${local.primary_state_key}.lock', any {request.permission = 'OBJECT_READ', request.permission = 'OBJECT_CREATE', request.permission = 'OBJECT_DELETE'}}",
  ]
}

output "primary_state_user_ocid" {
  description = "OCI user for the primary Terraform backend."
  value       = oci_identity_user.primary_state.id
}

output "primary_state_key_fingerprint" {
  description = "Fingerprint of the primary backend's public signing key."
  value       = oci_identity_api_key.primary_state.fingerprint
}
