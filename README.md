# Doubletake

Doubletake is a local-first podcast recording studio that uploads original audio and video directly to your R2 bucket. Each participant records on their device, even if the call drops. Host the static site yourself and invite guests without requiring them to create an account.

## Run locally

Try the [GitHub Pages demo](https://build-it-faster.github.io/doubletake-public/). Choose **Record on this device** to record solo audio or video, play it back, and download original files. Browser copies stay on this device. Bucket credentials are only required for the bring-your-own R2 workflow.

```sh
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:3000. Connect a private R2 bucket, or load the private connection JSON exported by the OpenTofu starter. Credentials stay in memory; reconnect after reload. Recordings and pending uploads stay in IndexedDB. Guests enter through scoped invitation links without an account.

## Bring your infrastructure

[OpenTofu starter and setup instructions](infra/bring-your-own/README.md) provision a private bucket, CORS, a bucket-scoped key, and optional Cloudflare TURN credential issuer in **your account**. The website itself can run on GitHub Pages. The issuer is only for expiring relay credentials; studio state and signaling live in the bucket.

Use bucket-scoped S3 credentials in the browser, not an account-wide Cloudflare API token. The long-lived TURN key stays in the optional issuer Worker. Costs are billed by your own infrastructure provider; no account-wide spend cap is configured.

## Build and verify

```sh
bun run build
bun run check
bun run test
bunx playwright install chromium
bun run test:static
bun run build:turn
```

Publish only `dist/` to an HTTPS static host. GitHub Pages project subpaths work without server rewrites. The manual Pages workflow requires an explicit `publish=true`; it needs no application/provider secrets.

[Architecture, hosting, and trust boundaries](docs/static-client.md). [Bucket data/capability format](docs/bucket-sessions.md).

The [legacy managed backend guide](docs/legacy-managed-deployment.md) covers recovery of existing hosted data. Export old browser recordings before switching hosting origins.

Capture ends at original recordings and an editor handoff manifest. Audience streaming, editing, transcription, and publishing remain separate work.

## License

[MIT](LICENSE)
