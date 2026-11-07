# Bucket sessions

A workspace is an R2 account, bucket, and prefix. Its objects are the durable authority. Provider credentials establish access; an application account is optional.

## Entry point

Connect your own R2 bucket or load an OpenTofu-exported connection JSON. Keys remain in page memory. Reload requires reconnecting. The public client has no Clerk login, managed vault, or hosted-storage path; the old disabled deployment remains only for data recovery.

The optional TURN issuer URL and access token are also memory-only. They are distinct from a Cloudflare account API token. Long-lived TURN credentials remain in the user's own issuer Worker.

## State and recovery

Direct workspaces use `<prefix>/_studio/v1/rooms/<uuid>/`: `public/control.json`, `public/participants/<uuid>/` for profiles, presence and call mailboxes, and `sources/<participant>/<recording>/` for manifests and chunks. Hosted sessions retain their existing `_state/v1` layout and IDs; this change does not migrate or delete existing recordings. The two catalogs are separate.

All direct object operations and presigning execute in the browser. Conditional writes reject concurrent edits rather than silently overwriting another device. IndexedDB holds media, upload progress, participant IDs, and a non-secret workspace locator. Bucket-session participant tokens are placeholders, not provider credentials; reconnecting the correct workspace is mandatory before resuming upload. The existing hosted invitation capabilities remain in local recovery records as before.

Direct sessions need no application API for studio state, capture, guest admission, uploads, or signaling once the static application is loaded. Each participant owns a signaling mailbox in the bucket. Calls use public Cloudflare STUN, plus optional user-provided TURN via the included issuer. Restrictive networks may prevent a call without TURN while local capture/upload still work. Signaling polling incurs bucket operations and is not a free replacement for TURN.

Direct captures estimate time using device clocks. Synchronize device clocks before recording; they do not inherit the hosted API's server clock estimate. Direct cloud playback currently assembles verified chunks into a Blob; large originals should be saved from the local capture copy using the existing streaming file picker. Hosted streaming downloads are unchanged.

## Guest capabilities

A host generates separate, 24-hour R2 temporary credentials locally from its parent key. An invitation carries only those scoped credentials in its URL fragment, never the parent secret. Opening the invitation consumes the fragment into memory and removes it from the address bar. It is never stored for automatic reload. A fresh invitation or the original private invitation is required to restore a guest bucket session.

One credential reads only the studio's public control/presence/signaling area. Another reads/writes only that guest's profile/signaling and source prefixes, without delete permission. Guests cannot write host controls or read other participants' source recordings. R2 enforces these paths independently of UI checks. A host using already-temporary credentials cannot issue new invitations; a parent bucket key is required. Issued invitations are independent, expire after 24 hours, and cannot be revoked just by closing the UI or removing a Clerk connection. Revoke the parent provider key for immediate provider-level cut-off. Closing the studio stops admission in the official client; it does not cancel issued provider credentials. Source downloads verify registered hashes; guest write credentials can still alter their own source objects until expiration.

## R2 configuration

Use a private bucket and an Object Read & Write key scoped to that bucket. CORS must allow the app origin with GET, HEAD and PUT, request headers `*`, and exposed response headers `ETag`, `Content-Length`, `x-amz-meta-sha256`. Conditional writes and chunk verification depend on these. No account-wide Cloudflare token is needed in the browser.

References: https://developers.cloudflare.com/r2/api/s3/temporary-credentials/ and https://developers.cloudflare.com/r2/buckets/cors/.
