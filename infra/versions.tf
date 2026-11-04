terraform {
  required_version = ">= 1.8.0"
  required_providers {
    restful = {
      source  = "magodo/restful"
      version = "~> 0.25"
    }
    restapi = {
      source  = "Mastercard/restapi"
      version = "~> 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

# Supply CLOUDFLARE_API_TOKEN in the environment. Never put bootstrap credentials in HCL.
provider "cloudflare" {}

# REST_API_BEARER uses the same bootstrap token. Preserve the create-only TURN
# secret: the API returns "secret", while cloudflare_calls_turn_app v5 reads "key".
provider "restapi" {
  uri                   = "https://api.cloudflare.com/client/v4"
  create_returns_object = true
}

provider "restful" {
  base_url = "https://api.cloudflare.com/client/v4"
  security = { http = { token = { token = var.billing_api_token } } }
}
