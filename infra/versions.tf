terraform {
  required_version = ">= 1.8.0"
  required_providers {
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
