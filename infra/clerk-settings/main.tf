terraform {
  required_version = ">= 1.8.0"
  required_providers {
    clerk = {
      source  = "registry.terraform.io/buildwithdeck/clerk"
      version = "0.7.3"
    }
  }
}

# Optional, separate state: requires Clerk Platform API access. Never create a
# replacement application to configure an existing application.
# Supply CLERK_API_KEY and CLERK_PLATFORM_API_KEY privately in the environment.
provider "clerk" {}

variable "application_id" {
  type    = string
}
variable "instance_id" {
  type    = string
}
variable "instance_config" {
  type        = any
  sensitive   = true
  description = "Only the explicitly managed Clerk config sections, using the current Clerk config schema. Plan before applying: nested deletions may reset settings."
  validation {
    condition     = can(keys(var.instance_config)) && try(length(keys(var.instance_config)) > 0, false)
    error_message = "Provide a nonempty configuration object. Pull and inspect the current schema before selecting settings."
  }
}
resource "clerk_instance_config" "capture" {
  application_id = var.application_id
  instance_id    = var.instance_id
  config         = jsonencode(var.instance_config)
}
