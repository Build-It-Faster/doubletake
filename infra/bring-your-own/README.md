# Your infrastructure for the static client

This independent OpenTofu root runs in **your Cloudflare account**. It does not use the project's disabled managed deployment or its Terraform state.

Always creates a private R2 bucket, browser CORS policy, and a bucket-scoped Object Read & Write token. Optionally creates a TURN key and a small Worker that vends expiring ICE credentials. It creates no studio server, Durable Object, database, identity provider, DNS record, or Cloudflare-hosted website.

## Prepare

1. Enable R2 once in your Cloudflare dashboard. Find your account ID there.
2. Create a bootstrap Cloudflare API token with Account → Workers R2 Storage → Edit and Account → Account API Tokens → Edit, restricted to your account. For TURN, also grant Account → Calls → Edit and Account → Workers Scripts → Edit.
3. For TURN, enable an account workers.dev subdomain in Workers & Pages and note the subdomain (without `.workers.dev`).
4. Host the static client over HTTPS. A GitHub Pages project URL works. For `https://you.github.io/doubletake/`, the CORS origin is **`https://you.github.io`**, with no path. Use a dedicated custom domain if you want browser storage isolated from your other Pages projects. For local development, set `app_origin` to `http://localhost:3000`; changing hosts requires updating this value and reapplying CORS/issuer settings.

From the repository root:

```sh
bun install --frozen-lockfile
bun run build:turn
cp infra/bring-your-own/example.tfvars infra/bring-your-own/local.tfvars
# Edit local.tfvars: your account ID, app origin, bucket name, and optional TURN settings.
# Supply your bootstrap token privately in your shell:
read -rs -p 'Cloudflare bootstrap token: ' CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
export REST_API_BEARER="$CLOUDFLARE_API_TOKEN"
tofu -chdir=infra/bring-your-own init
tofu -chdir=infra/bring-your-own plan -var-file=local.tfvars -out=local.tfplan
tofu -chdir=infra/bring-your-own apply local.tfplan
```

`enable_turn=false` provisions only storage. Set it to true and fill in `workers_subdomain` to provision the optional relay credential issuer. The Worker serves only `/ice`, allows only your configured browser origin, requires a separate randomly generated issuer access token, and returns six-hour credentials. The long-lived Cloudflare TURN key stays in Worker secrets. An origin check is not authentication: the secret issuer token is required even for requests without a browser.

## Connect

Export the sensitive browser connection to a private file:

```sh
(umask 077; tofu -chdir=infra/bring-your-own output -json browser_connection > connection.private.json)
```

In the static app, choose **Load your OpenTofu connection JSON**, or paste the contents into **Paste connection JSON** and select **Connect pasted JSON**. The app reads the file into memory; it does not upload it to the site host or persist its contents. Alternatively enter the account ID, bucket, folder, access key ID and secret key manually, plus optional issuer URL and issuer access token. Do not enter your account-wide bootstrap token in the app.

The host gets short-lived TURN credentials from their issuer and publishes only those expiring credentials in the studio's public control area for invited participants. Guests never receive the issuer access token, Cloudflare TURN key, or host R2 parent secret. Hosts refresh relay credentials while connected; guests can read those updates. When the host is absent and credentials expire, callers may fall back to STUN. Recording and uploads are independent of relay availability.

## Costs and credential lifecycle

R2 storage/operations, Workers requests, and TURN relay traffic are metered by your providers. This module does not create a billing cap. Bucket polling for presence/signaling creates operations even without recording. Anyone holding the issuer token can mint TURN credentials, so treat it as a private capability. Rotate it by replacing `random_password.issuer` and applying. Previously issued TURN credentials remain usable until expiration unless explicitly revoked through Cloudflare.

OpenTofu state, saved plans, and the connection export contain credentials. Keep them private and outside public build artifacts; encrypt/back up state. `connection.private.json` is gitignored. The bucket is protected against accidental destruction. Destroying the issuer does not revoke already-issued R2 guest credentials; revoke the R2 parent token to stop derived R2 access. Never run `destroy` in the old `infra/` root as a way to remove this starter.

Provider install/schema validation and Worker behavior were tested without provisioning a new account. Review your own plan before applying. The starter intentionally requires no credentials from the project's maintainer.

References: [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/), [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/), [temporary R2 credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/), [TURN credential generation/revocation](https://developers.cloudflare.com/realtime/turn/generate-credentials/).
