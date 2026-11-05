resource "cloudflare_r2_bucket" "capture" {
  account_id    = var.account_id
  name          = var.bucket_name
  location      = var.bucket_location
  storage_class = "Standard"
  lifecycle { prevent_destroy = true }
}
resource "cloudflare_r2_bucket_cors" "capture" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.capture.name
  rules = [{
    id = "studio-direct-uploads"
    allowed = {
      origins = concat([var.app_origin], var.extra_origins)
      methods = ["PUT", "GET", "HEAD"]
      headers = ["*"]
    }
    expose_headers  = ["ETag", "Content-Length", "Content-Range", "x-amz-meta-sha256"]
    max_age_seconds = 3600
  }]
}

data "cloudflare_account_api_token_permission_groups_list" "r2_objects" {
  account_id = var.account_id
  name       = "Workers R2 Storage Bucket Item Write"
}
resource "cloudflare_account_token" "capture" {
  account_id = var.account_id
  name       = "${var.worker_name}-bucket-objects"
  policies = [{
    effect = "allow"
    permission_groups = [{
      id = one([for group in data.cloudflare_account_api_token_permission_groups_list.r2_objects.result : group.id if group.name == "Workers R2 Storage Bucket Item Write"])
    }]
    resources = jsonencode({
      "com.cloudflare.edge.r2.bucket.${var.account_id}_default_${cloudflare_r2_bucket.capture.name}" = "*"
    })
  }]
}
resource "restapi_object" "turn" {
  path         = "/accounts/${var.account_id}/calls/turn_keys"
  id_attribute = "result/uid"
  data         = jsonencode({ name = "${var.worker_name}-p2p-fallback" })
  force_new    = ["name"]
  # GET wraps the object in result and omits its create-only secret.
  ignore_all_server_changes = true
}
resource "random_password" "host" {
  length  = 40
  special = false
}

resource "random_password" "credential_vault" {
  length  = 64
  special = false
}
locals {
  variables = {
    SITE_ENABLED          = tostring(var.site_enabled)
    APP_ORIGIN            = var.app_origin
    APP_ALLOWED_ORIGINS   = join(",", var.extra_origins)
    AUTH_PROVIDER         = var.clerk_enabled ? "clerk" : "legacy"
    CLERK_PUBLISHABLE_KEY = var.clerk_publishable_key
    CALL_PROVIDER         = "p2p"
    S3_ENDPOINT           = "https://${var.account_id}.r2.cloudflarestorage.com"
    S3_REGION             = "auto"
    S3_BUCKET             = cloudflare_r2_bucket.capture.name
    S3_PREFIX             = "doubletake/"
    TURN_KEY_ID           = restapi_object.turn.id
    GOOGLE_CLIENT_ID      = var.google_client_id
    HOST_EMAILS           = join(",", var.host_emails)
    CLOUDFLARE_ACCOUNT_ID = var.account_id
  }
  secrets = {
    HOST_PASSWORD        = var.clerk_enabled ? "" : coalesce(var.host_password, random_password.host.result)
    CLERK_SECRET_KEY     = var.clerk_secret_key
    CREDENTIAL_VAULT_KEY = random_password.credential_vault.result
    S3_ACCESS_KEY_ID     = cloudflare_account_token.capture.id
    S3_SECRET_ACCESS_KEY = sha256(cloudflare_account_token.capture.value)
    TURN_KEY_TOKEN       = sensitive(jsondecode(restapi_object.turn.create_response).result.secret)
    GOOGLE_CLIENT_SECRET = var.google_client_secret
  }
}

# Build with bun run build:worker first. UI is embedded, so no second uploader/control plane is needed.
resource "cloudflare_workers_script" "capture" {
  account_id          = var.account_id
  script_name         = var.worker_name
  content_file        = "${path.module}/../.worker-build/index.js"
  content_sha256      = filesha256("${path.module}/../.worker-build/index.js")
  main_module         = "worker.js"
  compatibility_date  = "2026-11-03"
  compatibility_flags = ["nodejs_compat"]
  bindings = concat(
    [
      { name = "CAPTURE_BUCKET", type = "r2_bucket", bucket_name = cloudflare_r2_bucket.capture.name },
      { name = "ROOMS", type = "durable_object_namespace", class_name = "RoomCoordinator" }
    ],
    [for name, value in local.variables : { name = name, type = "plain_text", text = value }],
    [for name, value in local.secrets : { name = name, type = "secret_text", text = value }]
  )
  migrations = var.initialize_worker ? {
    new_tag            = "v1"
    new_sqlite_classes = ["RoomCoordinator"]
  } : null
  observability = {
    enabled            = true
    head_sampling_rate = 0.1
    logs = {
      enabled            = true
      head_sampling_rate = 0.1
      invocation_logs    = true
      persist            = true
    }
    traces = {
      enabled            = false
      head_sampling_rate = 0.1
      persist            = true
    }
  }
  lifecycle {
    # Keep the actor namespace alongside the private bucket unless destruction is deliberate.
    prevent_destroy = true
    precondition {
      condition     = !var.clerk_enabled || (startswith(var.clerk_publishable_key, "pk_live_") && startswith(var.clerk_secret_key, "sk_live_"))
      error_message = "Clerk authentication requires the publishable and secret keys for your instance."
    }
  }
}
resource "cloudflare_workers_script_subdomain" "capture" {
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.capture.script_name
  enabled          = var.site_enabled
  previews_enabled = false
}
resource "cloudflare_workers_custom_domain" "capture" {
  count      = var.custom_domain == null ? 0 : 1
  account_id = var.account_id
  hostname   = var.custom_domain
  zone_id    = var.zone_id
  service    = cloudflare_workers_script.capture.script_name
}
output "app_origin" { value = var.app_origin }
output "host_password" {
  value     = local.secrets.HOST_PASSWORD
  sensitive = true
}
