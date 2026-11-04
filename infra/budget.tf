# Spend Policies require version-aware If-Match headers, supported by this provider.
# These are account-wide product policies, not limits scoped to the capture Worker.
resource "restful_resource" "spend_limit" {
  for_each = var.spend_limits_cents
  path     = "/accounts/${var.account_id}/billing/spend-policies"
  body = {
    name            = "${var.worker_name}-${each.key}-usage-cutoff"
    product_id      = each.key
    action          = "usage_block"
    enabled         = true
    threshold_cents = each.value
  }
  create_selector = "result"
  read_selector   = "result"
  read_path       = "$(path)/$(body.id)"
  update_header   = { "If-Match" = "$(body.version)" }
  delete_header   = { "If-Match" = "$(body.version)" }
}
