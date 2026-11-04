# Serverless deployment

OpenTofu owns the Cloudflare bucket, CORS, bucket-scoped object token, TURN key, Worker and Durable Object namespace, and optional custom domain. Build artifacts include the UI, so there is one application deployment and no VPS or media server.

## Bootstrap token

Create a custom Cloudflare API token restricted to your deployment account:

- Account: Workers Scripts — Edit.
- Account: Workers R2 Storage — Edit.
- Account: Calls — Edit (TURN key management).
- Account: Account API Tokens — Edit (creates the narrower runtime object token).
- Zone: Zone — Read, restricted to your deployment zone (discovers account and zone IDs).
- Account: Billing — Write, only when managing account-wide spend policies.

Supply the bootstrap token privately as both `CLOUDFLARE_API_TOKEN` and `REST_API_BEARER`; it is used by the providers and never installed into the Worker. Runtime S3 credentials derive from a separate account-owned token limited to object access in this bucket. The R2 secret is the SHA-256 digest of that token's value, as specified in [Cloudflare's R2 authentication docs](https://developers.cloudflare.com/r2/api/tokens/).

TURN uses the REST provider because the current API returns its create-only bearer value as `secret`, while Cloudflare provider v5 expects `key`. The REST resource retains the original creation response across refreshes. Treat its state and console output as sensitive.

The account must have R2 enabled and allow creating account-owned API tokens. The custom hostname must belong to its existing Cloudflare zone. Worker custom-domain setup handles its DNS/certificate; no zone-wide DNS editing token is requested.

## Deploy

```sh
bun install --frozen-lockfile
bun run check
bun run check:worker
bun run test
bun run test:worker
bun run build:worker
cp infra/example.tfvars infra/production.tfvars
# Set account_id, app_origin=https://studio.example.com, custom_domain=studio.example.com, and zone_id.
tofu -chdir=infra init
# First deployment only: add -var=initialize_worker=true to the plan command.
tofu -chdir=infra plan -var-file=production.tfvars -out=production.tfplan
tofu -chdir=infra apply production.tfplan
```

The plan binds only this private bucket, P2P signaling coordinator, and generated TURN credentials. `workers.dev` is also enabled for the Worker; the configured canonical origin is the custom hostname. Add any additional app origin explicitly to `extra_origins` for browser writes and CORS.

Use `initialize_worker=true` only for the first deployment. Subsequent uploads omit migrations so they retain the existing actor class. If custom-domain creation reports a transient read-after-write 404, wait for the domain to appear in the account's Worker domains list and import it with `tofu -chdir=infra import -var-file=production.tfvars 'cloudflare_workers_custom_domain.capture[0]' ACCOUNT_ID/DOMAIN_ID` before replanning.

OpenTofu generates a random host password unless `host_password` is supplied. Retrieve it in your own terminal using `tofu -chdir=infra output -raw host_password`. Google sign-in is optional: supply `google_client_id`, `google_client_secret`, and `host_emails` together, and register `https://studio.example.com/api/auth/google/callback` in Google.

Do not run `wrangler deploy` against this production Worker: it would drift the OpenTofu-managed bindings and deployment. Wrangler is for local emulation/types/dry-run checks. After app edits, rebuild and apply the OpenTofu plan. The existing workers_script resource is used for a single, atomic module upload; source and provider schema are pinned by the dependency lock.

## State and recovery

OpenTofu state and saved plans contain sensitive Worker credentials, TURN keys, and the host password. They are ignored by Git; keep state encrypted and privately backed up, or configure an encrypted remote backend before sharing operations. Avoid publishing state/plan JSON or sensitive outputs. Bucket and Worker destruction are guarded. There is no automatic media deletion or paid Stream/VOD product.

Capture metadata and accepted originals live in R2. The coordinator uses in-memory presence/locks and hibernatable socket attachments; it does not write application data to its SQLite storage. An actor restart rehydrates from R2; socket attachments preserve signaling identity across hibernation. Recovered connected peers start unready until fresh device reports arrive.

Workers and Durable Objects have metered requests/compute; R2 has operation/storage charges; TURN has relay usage charges after its shared free allowance. There is no fixed server bill, but this does not promise a zero compute/relay bill. See [current Cloudflare pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) before production use.

## Spend cutoffs

`budget.tf` manages the documented [Spend Policies API](https://developers.cloudflare.com/api/resources/billing/subresources/spend_policies/methods/create/), including version-aware updates and deletion. Supply the billing token privately through `TF_VAR_billing_api_token` and configure `spend_limits_cents = { workers = 500, durable_objects = 500 }` for separate $5 account-wide product cutoffs. This affects other Workers in the same account too. Billing balances and enforcement are asynchronous; it is not an exact $10 maximum invoice. R2 and TURN are outside the supported product scope. Usage blocks do not cancel fixed subscription fees; the documented balance calculation does not specify their inclusion.

Spend Policies API access depends on beta eligibility. Verify access and enforcement before relying on spend limits.

Budget email alerts are available under **Manage Account → Billing → Billable Usage → Create budget alert**, but do not stop usage. An application watchdog could stop new upload/TURN grants and disable ingress; it would also need to address issued credentials, and retained R2 objects would continue accruing storage charges.

Remuxing is local/legacy Bun only. Original download and WAV wrapping remain available in the Worker. Browser originals awaiting upload are still local and must remain in the same profile/origin for recovery. Changing the hosting origin does not transfer old IndexedDB data; finish/export pending local captures before switching.

Audience broadcasting is deferred: peer-assisted live segments, separate from capture and the call; bucket VOD is out of scope.
