variable "account_id" {
  type        = string
  description = "Cloudflare account ID."
}
variable "site_enabled" {
  type        = bool
  default     = false
  description = "Explicit public launch switch. False serves maintenance and disables workers.dev."
}
variable "clerk_enabled" {
  type    = bool
  default = false
}
variable "clerk_publishable_key" {
  type    = string
  default = ""
}
variable "clerk_secret_key" {
  type      = string
  default   = ""
  sensitive = true
}
variable "clerk_dns_records" {
  type        = map(string)
  default     = {}
  description = "Required Clerk CNAME hostname to target mappings. DNS-only, never proxied."
}
variable "billing_api_token" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Bootstrap token with Billing Write, supplied privately as TF_VAR_billing_api_token when managing spend policies."
}
variable "spend_limits_cents" {
  type        = map(number)
  default     = {}
  description = "Account-wide monthly usage cutoffs, separately for workers and durable_objects. Does not cover R2, TURN, or fixed plan fees."
  validation {
    condition     = alltrue([for product, cents in var.spend_limits_cents : contains(["workers", "durable_objects"], product) && cents > 0 && floor(cents) == cents])
    error_message = "Use positive integer cents for workers and/or durable_objects."
  }
}
variable "app_origin" {
  type        = string
  description = "Exact HTTPS origin, e.g. https://doubletake.YOUR_SUBDOMAIN.workers.dev."
  validation {
    condition     = can(regex("^https://[^/]+$", var.app_origin))
    error_message = "Use an exact HTTPS origin without a path or trailing slash."
  }
}
variable "worker_name" {
  type    = string
  default = "doubletake"
}
variable "initialize_worker" {
  type        = bool
  default     = false
  description = "First deployment only: create the RoomCoordinator class. Leave false for subsequent code updates."
}
variable "bucket_name" {
  type    = string
  default = "doubletake-capture"
}
variable "bucket_location" {
  type    = string
  default = "enam"
}
variable "extra_origins" {
  type    = list(string)
  default = []
}
variable "custom_domain" {
  type        = string
  default     = null
  description = "Optional hostname already inside a Cloudflare zone. Must match app_origin."
}
variable "zone_id" {
  type    = string
  default = null
}
variable "host_password" {
  type        = string
  default     = null
  sensitive   = true
  description = "Optional existing host password. Otherwise OpenTofu generates one."
}
variable "google_client_id" {
  type    = string
  default = ""
}
variable "google_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}
variable "host_emails" {
  type    = list(string)
  default = []
}
