variable "account_id" {
  type        = string
  description = "Cloudflare account ID."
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
