terraform {
  required_version = ">= 1.8.0"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
    restapi    = { source = "Mastercard/restapi", version = "~> 3.0" }
    random     = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
# Bootstrap tokens stay in local process environment, never in the browser bundle.
provider "cloudflare" {}
provider "restapi" {
  uri                   = "https://api.cloudflare.com/client/v4"
  create_returns_object = true
}
variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9]{32}$", var.account_id))
    error_message = "Use your Cloudflare account ID."
  }
}
variable "app_origin" {
  type        = string
  description = "Browser origin only, e.g. https://your-name.github.io, without a repository path."
  validation {
    condition     = can(regex("^https://[^/]+$", var.app_origin)) || can(regex("^http://(localhost|127\\.0\\.0\\.1)(:[0-9]+)?$", var.app_origin))
    error_message = "Use an exact HTTPS origin, or HTTP localhost for development, with no path or trailing slash."
  }
}
variable "bucket_name" { default = "doubletake-capture" }
variable "studio_prefix" { default = "doubletake" }
variable "enable_turn" { default = false }
variable "issuer_name" { default = "doubletake-turn" }
variable "workers_subdomain" {
  type        = string
  default     = ""
  description = "Your account's workers.dev subdomain, without .workers.dev; required for TURN."
}
resource "cloudflare_r2_bucket" "studio" {
  account_id = var.account_id
  name       = var.bucket_name
  lifecycle { prevent_destroy = true }
}
resource "cloudflare_r2_bucket_cors" "studio" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.studio.name
  rules = [{
    id              = "doubletake-browser"
    allowed         = { origins = [var.app_origin], methods = ["GET", "HEAD", "PUT"], headers = ["*"] }
    expose_headers  = ["ETag", "Content-Length", "x-amz-meta-sha256"]
    max_age_seconds = 600
  }]
}
data "cloudflare_account_api_token_permission_groups_list" "objects" {
  account_id = var.account_id
  name       = "Workers R2 Storage Bucket Item Write"
}
resource "cloudflare_account_token" "studio" {
  account_id = var.account_id
  name       = "${var.bucket_name}-doubletake-objects"
  policies = [{
    effect            = "allow"
    permission_groups = [{ id = one([for group in data.cloudflare_account_api_token_permission_groups_list.objects.result : group.id if group.name == "Workers R2 Storage Bucket Item Write"]) }]
    resources         = jsonencode({ "com.cloudflare.edge.r2.bucket.${var.account_id}_default_${cloudflare_r2_bucket.studio.name}" = "*" })
  }]
}
resource "random_password" "issuer" {
  count   = var.enable_turn ? 1 : 0
  length  = 64
  special = false
}
resource "restapi_object" "turn" {
  count                     = var.enable_turn ? 1 : 0
  path                      = "/accounts/${var.account_id}/calls/turn_keys"
  id_attribute              = "result/uid"
  data                      = jsonencode({ name = var.issuer_name })
  force_new                 = ["name"]
  ignore_all_server_changes = true
}
locals {
  issuer_bundle       = "${path.module}/../../.turn-build/index.js"
  issuer_bundle_ready = fileexists(local.issuer_bundle)
}
resource "cloudflare_workers_script" "issuer" {
  count       = var.enable_turn ? 1 : 0
  account_id  = var.account_id
  script_name = var.issuer_name
  # The provider validates script content before expanding count. The
  # precondition prevents the fallback from ever being deployed.
  content            = local.issuer_bundle_ready ? null : "export default {};"
  content_file       = local.issuer_bundle_ready ? local.issuer_bundle : null
  content_sha256     = local.issuer_bundle_ready ? filesha256(local.issuer_bundle) : null
  main_module        = "issuer.js"
  compatibility_date = "2026-11-03"
  bindings = [
    { name = "APP_ORIGIN", type = "plain_text", text = var.app_origin },
    { name = "ISSUER_TOKEN", type = "secret_text", text = random_password.issuer[0].result },
    { name = "TURN_KEY_ID", type = "plain_text", text = restapi_object.turn[0].id },
    { name = "TURN_KEY_TOKEN", type = "secret_text", text = sensitive(jsondecode(restapi_object.turn[0].create_response).result.secret) }
  ]
  lifecycle {
    precondition {
      condition     = local.issuer_bundle_ready
      error_message = "Run bun run build:turn from the repository root before enabling TURN."
    }
    precondition {
      condition     = can(regex("^[a-z0-9-]+$", var.workers_subdomain))
      error_message = "Set workers_subdomain from Workers & Pages account settings."
    }
  }
}
resource "cloudflare_workers_script_subdomain" "issuer" {
  count            = var.enable_turn ? 1 : 0
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.issuer[0].script_name
  enabled          = true
  previews_enabled = false
}
output "browser_connection" {
  sensitive = true
  value = {
    accountId       = var.account_id
    bucket          = cloudflare_r2_bucket.studio.name
    prefix          = var.studio_prefix
    accessKeyId     = cloudflare_account_token.studio.id
    secretAccessKey = sha256(cloudflare_account_token.studio.value)
    turnIssuer = var.enable_turn ? {
      url   = "https://${var.issuer_name}.${var.workers_subdomain}.workers.dev/ice"
      token = random_password.issuer[0].result
    } : null
  }
}
