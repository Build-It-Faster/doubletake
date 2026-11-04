resource "cloudflare_dns_record" "clerk" {
  for_each = var.clerk_dns_records
  zone_id  = var.zone_id
  name     = each.key
  type     = "CNAME"
  content  = each.value
  ttl      = 1
  proxied  = false
}
