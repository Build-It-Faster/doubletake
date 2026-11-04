# Serverless deployment

OpenTofu owns the Cloudflare bucket, CORS, bucket-scoped object token, TURN key, Worker and Durable Object namespace, and optional custom domain. Build artifacts include the UI, so there is one application deployment and no VPS or media server.

## Bootstrap token

Create a custom Cloudflare API token restricted to your deployment account:

- Account: Workers Scripts — Edit.
- Account: Workers R2 Storage — Edit.
- Account: Calls — Edit (TURN key management).
- Account: Account API Tokens — Edit (creates the narrower runtime object token).
- Zone: Zone — Read, restricted to your deployment zone (discovers account and zone IDs).

Supply the bootstrap token privately as `CLOUDFLARE_API_TOKEN`; it is used by the provider and never installed into the Worker. Runtime S3 credentials derive from a separate account-owned token limited to object access in this bucket. The R2 secret is the SHA-256 digest of that token's value, as specified in [Cloudflare's R2 authentication docs](https://developers.cloudflare.com/r2/api/tokens/).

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
tofu -chdir=infra plan -var-file=production.tfvars -out=production.tfplan
tofu -chdir=infra apply production.tfplan
```

The plan binds only this private bucket, P2P signaling coordinator, and generated TURN credentials. `workers.dev` is also enabled for the Worker; the configured canonical origin is the custom hostname. Add any additional app origin explicitly to `extra_origins` for browser writes and CORS.

OpenTofu generates a random host password unless `host_password` is supplied. Retrieve it in your own terminal using `tofu -chdir=infra output -raw host_password`. Google sign-in is optional: supply `google_client_id`, `google_client_secret`, and `host_emails` together, and register `https://studio.example.com/api/auth/google/callback` in Google.

Do not run `wrangler deploy` against this production Worker: it would drift the OpenTofu-managed bindings and deployment. Wrangler is for local emulation/types/dry-run checks. After app edits, rebuild and apply the OpenTofu plan. The existing workers_script resource is used for a single, atomic module upload; source and provider schema are pinned by the dependency lock.

## State and recovery

OpenTofu state and saved plans contain sensitive Worker credentials, TURN keys, and the host password. They are ignored by Git; keep state encrypted and privately backed up, or configure an encrypted remote backend before sharing operations. Avoid publishing state/plan JSON or sensitive outputs. Bucket and Worker destruction are guarded. There is no automatic media deletion or paid Stream/VOD product.

Capture metadata and accepted originals live in R2. The coordinator uses in-memory presence/locks and hibernatable socket attachments; it does not write application data to its SQLite storage. An actor restart rehydrates from R2; socket attachments preserve signaling identity across hibernation. Recovered connected peers start unready until fresh device reports arrive.

Workers and Durable Objects have metered requests/compute; R2 has operation/storage charges; TURN has relay usage charges after its shared free allowance. There is no fixed server bill, but this does not promise a zero compute/relay bill. See [current Cloudflare pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) before production use.

Remuxing is local/legacy Bun only. Original download and WAV wrapping remain available in the Worker. Browser originals awaiting upload are still local and must remain in the same profile/origin for recovery. Changing the hosting origin does not transfer old IndexedDB data; finish/export pending local captures before switching.

Audience broadcasting is deferred: peer-assisted live segments, separate from capture and the call; bucket VOD is out of scope.
