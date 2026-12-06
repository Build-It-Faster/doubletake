# Static BYO client

Doubletake uses a static client and storage you provision. The legacy managed Worker is documented for data recovery.

**Record on this device** uses the same mic-gain check, capture, and export tools without bucket credentials. Start recording directly or check your microphone levels first. Solo takes are stored in IndexedDB and can be played or downloaded from the same browser. After the site has loaded and its offline cache is ready, recording and export work offline. Use the bucket workflow for invitations and shared studios.

## Architecture

- Any HTTPS static host serves the built HTML/CSS/JavaScript and AudioWorklets. GitHub Pages works at a repository subpath; navigation uses `?studio=<uuid>&view=takes`, and invitations add a private URL fragment. No custom SPA rewrite or 404 fallback is needed.
- Foldkit owns the frontend model, updates and views. A lifecycle-owned driver handles media and bucket IO; only non-secret status summaries cross into UI state. The served files need no server rendering or application endpoint.
- Users connect a private R2 bucket with bucket-scoped S3 credentials. Keys and derived signing material live only in the page's memory. Reload requires reconnecting. An optional session token supports temporary R2 credentials.
- IndexedDB holds recordings, upload progress, participant identifiers, and non-secret workspace locators. Provider credentials, TURN issuer tokens and ICE credentials are never persisted there or in browser storage. Legacy local hosted recordings can still be saved/exported locally, but the static client does not call the old application API to resume their upload.
- The bucket owns studio state, conditional control writes, participant manifests, capture chunks, and disposable signaling mailboxes. Browser-side signing permits direct reads/writes. Guest invitations use separate scoped, expiring R2 credentials for public studio reads and that guest's own writes.
- WebRTC carries the live call. Cloudflare public STUN is the default. For restrictive networks, users can deploy the optional OpenTofu TURN issuer in their own account. This Worker only vends credentials; it holds no studio state or bucket keys. Guests receive only expiring ICE credentials through the bucket, not the issuer token or long-lived TURN secret.
- There is no Clerk login, hosted credential vault, managed storage, application API, Durable Object dependency, or server relay fallback in the browser build. Historical managed backend code remains for data recovery and is not part of the static client.

## Build and host

`bun run build` writes only public static files into `dist/`. Publish that directory, including `.nojekyll`, to GitHub Pages or another HTTPS static host. No build secrets are needed. `bun run dev` serves the same static files on localhost with no application API.

The Pages workflow is **manual only**. Its `publish` input defaults to false. Select GitHub Actions as the Pages source in your repository settings, then explicitly run the workflow with publishing enabled when ready.

Keep the hosting origin stable: browser media is tied to its origin. Changing the hosting origin does not move existing IndexedDB recordings. Export unfinished originals from the original browser/origin before moving. Separate GitHub Pages projects under the same account share a browser origin; a custom domain provides stronger storage/origin separation.

## Trust and limits

The app host supplies code that can access credentials entered in the page. Static hosting removes the application server's access to keys, not the need to trust the served JavaScript. No remote SDK/CDN scripts are loaded by the client; a self-hosted or forked build is supported.

Bucket CORS must allow the actual static-host origin. The browser uses bucket-scoped R2 credentials, never a Cloudflare account-wide management token. Infrastructure bootstrap credentials stay in the user's local OpenTofu process/state. See [the provisioning starter](../infra/bring-your-own/README.md).

V1 flow: clone the repo, apply `infra/bring-your-own` in your Cloudflare account, export its sensitive `browser_connection` output to a private JSON file, and load that file or paste its JSON into the static client. Create a studio, copy a guest invite, check your devices, then enter. The URL fragment carries separate expiring grants for public studio reads and that guest's own profile/signaling/source paths. It is consumed and removed from the address bar. Guests need no account, parent bucket secret or infrastructure management token. Their capture is saved locally first and uploaded directly to R2; the call uses WebRTC independently.

After connection, the setup form disappears and Sessions becomes the workspace. Bucket details/disconnect live in the header. Hosts can copy an invite before joining; guests go directly to device setup. Previous takes can be reviewed without entering the call. Local recovery is available through **Device / On this device** even after reload or an expired invitation. See [the complete interaction flow](design.md).

Builds fingerprint their JS/CSS filenames. A regular online refresh can load new UI through an older active service worker, without clearing IndexedDB or force-activating an update during recording. Existing open tabs keep their running capture until the user chooses to reload or leave.

`bun run test:static` exercises this flow in two isolated browser contexts under `/doubletake/`: scoped credentials enforced by a local R2 fixture, P2P media, offline guest capture and reconnect upload, WAV playback, keyboard tabs, mobile overflow, credential absence from IndexedDB/browser storage, and reconnect after reload. Unit tests cover additional path forgery, conditional writes, expiration/delegation and TURN issuer boundaries. The browser fixture does not provision or contact real R2/TURN infrastructure.

Calls can fail independently of local capture and uploads. Device clocks determine approximate capture alignment. R2 invitation grants expire after 24 hours and cannot be individually revoked by closing a studio; revoke their parent key for provider-level cut-off. Direct cloud playback assembles verified chunks into a Blob; local streaming file export remains available for large captures. Audience broadcast/VOD remains outside this feature.
