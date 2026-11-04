# Bucket sessions

A workspace is an R2 account, bucket, and prefix. Its objects are the durable authority. Provider credentials establish access; an application account is optional.

## Entry points

- **Connect R2:** supply bucket-scoped S3 credentials. They stay in page memory, including derived signing keys. Reload/reopening requires reconnecting. No provider credentials are written to IndexedDB, localStorage, sessionStorage, cookies, or the application server.
- **Clerk:** use Doubletake's hosted storage, or explicitly save an encrypted connection to your own bucket. Both are free today. Managed credential/session convenience may become paid; no payment, subscription, or billing enforcement is enabled now.

Clerk authenticates access to saved connections and hosted storage. It does not grant access to a user's external bucket: R2 validates that connection's credentials. Saved connections load into memory only after authenticated retrieval. Saved credentials use AES-GCM with random IVs and owner/connection AAD, backed by a separate OpenTofu-generated server key. This is encryption at rest, not end-to-end encryption: the service can decrypt saved connections. Removing a saved connection deletes the server copy; it does not revoke the provider key or remove a copy already loaded on another device.

## State and recovery

Direct workspaces use `<prefix>/_studio/v1/rooms/<uuid>/`: `public/control.json`, `public/participants/<uuid>/` for profiles, presence and call mailboxes, and `sources/<participant>/<recording>/` for manifests and chunks. Hosted sessions retain their existing `_state/v1` layout and IDs; this change does not migrate or delete existing recordings. The two catalogs are separate.

All direct object operations and presigning execute in the browser. Conditional writes reject concurrent edits rather than silently overwriting another device. IndexedDB holds media, upload progress, participant IDs, and a non-secret workspace locator. Bucket-session participant tokens are placeholders, not provider credentials; reconnecting the correct workspace is mandatory before resuming upload. The existing hosted invitation capabilities remain in local recovery records as before.

Direct sessions need no application API for studio state, capture, guest admission, uploads, or signaling once the static application is loaded. Each participant owns a signaling mailbox in the bucket. Calls use public Cloudflare STUN; this direct mode currently has no managed TURN relay, so restrictive networks may prevent a call while local capture/upload still work. Hosted calls retain Cloudflare TURN. Signaling polling incurs bucket operations and is not a free replacement for TURN.

Direct captures estimate time using device clocks. Synchronize device clocks before recording; they do not inherit the hosted API's server clock estimate. Direct cloud playback currently assembles verified chunks into a Blob; large originals should be saved from the local capture copy using the existing streaming file picker. Hosted streaming downloads are unchanged.

## Guest capabilities

A host generates separate, 24-hour R2 temporary credentials locally from its parent key. An invitation carries only those scoped credentials in its URL fragment, never the parent secret. Opening the invitation consumes the fragment into memory and removes it from the address bar. It is never stored for automatic reload. A fresh invitation or the original private invitation is required to restore a guest bucket session.

One credential reads only the studio's public control/presence/signaling area. Another reads/writes only that guest's profile/signaling and source prefixes, without delete permission. Guests cannot write host controls or read other participants' source recordings. R2 enforces these paths independently of UI checks. A host using already-temporary credentials cannot issue new invitations; a parent bucket key is required. Issued invitations are independent, expire after 24 hours, and cannot be revoked just by closing the UI or removing a Clerk connection. Revoke the parent provider key for immediate provider-level cut-off. Closing the studio stops admission in the official client; it does not cancel issued provider credentials. Source downloads verify registered hashes; guest write credentials can still alter their own source objects until expiration.

## R2 configuration

Use a private bucket and an Object Read & Write key scoped to that bucket. CORS must allow the app origin with GET, HEAD and PUT, request headers `*`, and exposed response headers `ETag`, `Content-Length`, `x-amz-meta-sha256`. Conditional writes and chunk verification depend on these. No account-wide Cloudflare token is needed in the browser.

References: https://developers.cloudflare.com/r2/api/s3/temporary-credentials/ and https://developers.cloudflare.com/r2/buckets/cors/.
