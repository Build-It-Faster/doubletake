> Historical managed deployment root. For the current static BYO client, use [bring-your-own/README.md](bring-your-own/README.md). Do not apply this root to provision a personal bucket/issuer.

The managed site is opt-in. Set the `site_enabled` variable to serve the app on the configured custom domain. The workers.dev route and preview URLs are disabled.

# Serverless deployment

OpenTofu owns the Cloudflare bucket, CORS, bucket-scoped object token, TURN key, Worker and Durable Object namespace, and optional custom domain. Build artifacts include the UI, so there is one application deployment and no VPS or media server.

## Bootstrap token

Create a custom Cloudflare API token restricted to your deployment account:

- Account: Workers Scripts — Edit.
- Account: Workers R2 Storage — Edit.
- Account: Calls — Edit (TURN key management).
- Account: Account API Tokens — Edit (creates the narrower runtime object token).
- Zone: Zone — Read, restricted to your deployment zone (discovers account and zone IDs).
- Zone: DNS — Edit, restricted to your deployment zone (Clerk frontend, accounts, and email CNAMEs).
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

To enable Clerk, configure `clerk_publishable_key` for your Clerk instance and supply `TF_VAR_clerk_secret_key` in your environment. Set `clerk_enabled=true` once the instance is ready. This switches hosted studio ownership to Clerk users and disables legacy host-password login.

Use `clerk_dns_records` for the DNS records from your Clerk instance. OpenTofu creates DNS-only records. Verify your domain and sign-in settings before enabling Clerk.

Legacy password/Google auth is retained only under explicit `AUTH_PROVIDER=legacy` for local compatibility and rollback before cutover. It is not an automatic fallback for Clerk failures. Guests retain invitation admission and participant-scoped upload recovery without Clerk. Legacy unowned studios require their original host link or saved host credentials plus a Clerk login to acquire an owner. Other signed-in users cannot see or take ownership of them.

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

## Optional Clerk settings through OpenTofu

Use `clerk-settings/` to configure an existing Clerk application and instance. Supply `application_id` and `instance_id` for your deployment.

Instance settings require both `CLERK_API_KEY` (instance `sk_live_…`) and `CLERK_PLATFORM_API_KEY` (workspace Platform API credential) in the private process environment. Clerk's Platform API is documented as a private beta; CLI OAuth access does not imply a workspace Platform API key is available in the Dashboard. The app's normal API Keys page supplies runtime keys, not this workspace credential. The provider describes `applications:read`/`applications:manage` scopes for application lookup/configuration. Do not grant application deletion for this settings-only resource.

When access is available, pull the current config/schema with the Clerk CLI, choose only the sections to manage, and supply them as sensitive `instance_config`. Keep OAuth secrets out of tracked HCL and console output. Import `clerk_instance_config.capture` with `<application_id>/<instance_id>`, then inspect the plan before applying. The provider uses version-aware PATCH but can reset nested settings when managed keys are removed. Destroying this singleton resource only removes its state; it does not reset Clerk's configuration. This separate state and its plans also contain sensitive configuration and must be protected.

References: [provider v0.7.3](https://github.com/buildwithdeck/terraform-provider-clerk/tree/v0.7.3), [instance config/import](https://github.com/buildwithdeck/terraform-provider-clerk/blob/v0.7.3/docs/resources/instance_config.md), [Clerk Platform API](https://clerk.com/docs/reference/platform-api).

## Bucket login and saved connections

The UI supports memory-only direct R2 sessions and Clerk-managed sessions. Clerk users can keep using hosted storage or explicitly save an encrypted own-bucket connection. The application has no subscription integration. See [the session model](../docs/bucket-sessions.md).

OpenTofu provisions a separate `random_password.credential_vault` and installs it as the Worker secret `CREDENTIAL_VAULT_KEY`. Preserve this value/state across deployments: replacing it makes existing saved connections unreadable. Credentials are AES-GCM encrypted before writing to `doubletake/_state/v1/connections/<hashed-clerk-user>/<connection-id>.json`. The service can decrypt them after authenticating that owner. There is no anonymous credential-storage API. Local vault testing can set `CREDENTIAL_VAULT_KEY` privately in the development runtime; direct bucket connections do not require it.

Hosted bucket CORS permits signed browser requests and conditional writes, exposes ETag and checksum metadata, and remains restricted to configured app origins. External bucket owners configure equivalent CORS themselves. Direct mode currently targets standard R2 account endpoints, with bucket signaling and STUN; hosted mode retains its TURN-backed call path. Direct and hosted catalogs intentionally remain separate, preserving all existing hosted IDs and media.