> Historical managed backend guide. See the [static client architecture](static-client.md) for the current project.

# Doubletake Capture

A private remote recording studio for one host and up to three guests. Each participant records original camera/microphone tracks on their own device. The call and upload transport can fail independently without stopping local capture.

**Two ways in:** connect your own R2 bucket with memory-only credentials, or sign in with Clerk for hosted storage and encrypted saved bucket connections. Both are free today; managed credential/session convenience may become paid later. No billing is enabled. The bucket is the durable workspace; IndexedDB holds local media and upload progress, never provider keys. See [bucket sessions and capability boundaries](bucket-sessions.md).

**Production stack:** Cloudflare Workers + Hono, one Durable Object coordinator per room, private R2 JSON records and originals, browser TypeScript + Tailwind CSS, and IndexedDB. The call uses a small WebRTC P2P mesh with Cloudflare STUN/TURN; RealtimeKit remains optional. OpenTofu manages infrastructure. Durable Objects coordinate requests and hibernating signaling sockets; capture metadata remains in R2. There is no always-on app/media server. Tailwind compiles locally with the app build; no CSS CDN is used. The UI uses semantic theme tokens following shadcn/ui conventions, native dialogs/disclosures, and browser TypeScript. It does not require React or Foldkit. See [the design notes](design.md).

This application ends at verified uploaded originals and an editor handoff manifest. Transcription, audio enhancement, editing, and publishing belong in the future editor application.

## Serverless local development

```sh
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
# Add Clerk development CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY to .dev.vars.
bun run dev:worker
```

Open **http://localhost:8787**. Wrangler emulates R2 and Durable Objects locally. `LOCAL_RELAY_ONLY=true` in the development config uses authenticated local uploads, so local capture tests need no cloud bucket credentials. Production OpenTofu does not enable this flag: participants upload directly using signed R2 PUTs. TURN is optional for same-machine/local testing; production provisions it.

## Legacy Bun development option

```sh
bun install --frozen-lockfile
bun scripts/setup.ts
# Legacy local auth only: set AUTH_PROVIDER=legacy alongside HOST_PASSWORD.
docker compose -f compose.dev.yml up -d
bun run dev
```

Open **http://localhost:3000**, unlock the studio, and create a session. In **Studio**, check your camera/microphone, enter, and copy a guest invite. Guests need no account. Every connected participant must report ready before the host starts a take. The people panel shows device errors, presence, and each participant's reported recording state.

The legacy Bun development path uses LiveKit on loopback. Set `CALL_PROVIDER=none` for solo capture, or configure RealtimeKit below. Failure to connect a call does not disable local recording or uploads. Two people testing on one computer need separate browser profiles/private contexts: a Web Lock permits only one recorder/uploader per profile and origin.

For LAN HTTPS, set `HOST=0.0.0.0`, `TLS_CERT_FILE`, `TLS_KEY_FILE`, and optionally `TLS_PORT` (default 3443). This adds an HTTPS listener alongside HTTP. Add the exact HTTPS origin to `APP_ALLOWED_ORIGINS`. Use a certificate with your LAN IP in its subject alternative names and trust it on each testing device; camera/microphone, Web Locks, and offline caching require a secure context. Keep private keys in ignored `data/tls/`. A new origin has separate browser recordings. The loopback LiveKit development server remains local; LAN calls need a reachable secure call provider.

The host starts/stops takes. A persistent **device status** shows recording state, upload percentage, and bytes still awaiting upload. Expand **Details** for individual local files, retry/pause, save-to-file, and removal. It stays available in Sessions, Studio, and Takes, including offline. Percentages count confirmed bytes against bytes saved so far; the denominator grows while recording. A value of 100% during a take means uploads have caught up with saved chunks, not that capture has ended.

In **Takes**, recordings are grouped by take and participant. **Play Video / WAV / Audio** prefers the stopped local original, including offline before upload, and otherwise streams the completed uploaded original through the backend. **More** exposes explicit local/uploaded source selection, downloads, and optional MKV remuxing. Hosts can open `/studio/:room/takes` directly without joining a call or requesting devices. Switching Studio/Takes preserves an active call and recording; browser back/forward and keyboard tabs are supported. Both use the original encoding; interrupted containers or unsupported codecs may not play, and MediaRecorder video may have limited seeking. Local preview holds Blob references for the selected take, so large originals remain subject to browser resource limits; streamed file saves remain available. Close the player to release its local URL and stop playback. Uploaded previews retain the existing five-minute ticket expiry and support byte-range requests for native playback/seeking.

**Stop my recording** works without a server connection. An offline guest cannot receive the host's stop until reconnecting. Use headphones: microphone capture requests echo cancellation, noise suppression, and automatic gain off. Mute/camera controls affect the call and local recording.

## RealtimeKit

Create an app in the Cloudflare dashboard and a participant preset that allows camera/microphone publishing, subscribing, and joining without a waiting room. The dashboard's `group_call_participant` preset is usually the starting point; configure `REALTIMEKIT_PRESET` to match the actual preset name. Leave automatic recording, streaming, and AI services disabled unless you intentionally want those separate services.

```dotenv
CALL_PROVIDER=realtimekit
CLOUDFLARE_ACCOUNT_ID=your-account-id
REALTIMEKIT_APP_ID=your-app-id
CLOUDFLARE_API_TOKEN=your-realtime-admin-api-token
REALTIMEKIT_PRESET=group_call_participant
```

The backend creates one Cloudflare meeting per studio, persists that mapping in the bucket, and issues scoped participant tokens. Tokens are reused and refreshed near expiry. The management token never reaches the frontend. The browser publishes cloned local tracks to the call; the recorder keeps ownership of the original stream. LiveKit remains available with `CALL_PROVIDER=livekit` and the `LIVEKIT_*` settings.

Pricing and API setup: [RealtimeKit quickstart](https://developers.cloudflare.com/realtime/realtimekit/quickstart/), [pricing](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/). Do not assume the old free-beta calculator describes current billing.

## Clerk host authentication

For hosted storage, hosts sign in with Clerk. Any signed-in user can create studios and manage only studios owned by their Clerk user ID. Guests still enter through an invitation without an account. Server authentication verifies Clerk signatures, expiry, issuer, and authorized frontend origins. Participant source credentials remain independent, so recorded originals can finish uploading after a host session expires.

Configure your Clerk instance with `CLERK_PUBLISHABLE_KEY` and server-only `CLERK_SECRET_KEY`. Clerk's frontend prebuilt controls load from that instance under a narrowly configured script/frame CSP. A Clerk outage cannot indefinitely block participant requests. Profile/sign-in/sign-up controls appear in the existing UI.

At the Clerk cutover, `studio_admin` cookies and the shared password/custom Google endpoints stop authorizing hosts. Existing room/participant/recording IDs and IndexedDB copies are preserved. An unowned pre-migration studio can be claimed only by a signed-in Clerk user presenting its existing room host link or saved host participant credentials. Other users cannot claim it by finding its ID. New studios immediately record their owner. Legacy host capability alone no longer grants host controls or other participants' downloads.

Direct bucket sessions require no Clerk account. Clerk also supports saving encrypted connections to your own buckets and loading them on another device. Explicitly choosing Save connection uploads those credentials to the encrypted service vault; simply connecting a bucket never does.

Configure sign-in settings in your Clerk application. Production social providers need their own credentials; development shared credentials do not carry over. See [deployment and optional Clerk OpenTofu settings](../infra/README.md).

## Legacy Google host authentication (explicit local mode)

The following applies only with `AUTH_PROVIDER=legacy`; it is not a fallback when Clerk is unavailable.

Create a Google OAuth **Web application** client. Add this exact authorized redirect URI, substituting your actual `APP_ORIGIN`:

```text
https://studio.example.com/api/auth/google/callback
```

For local Google testing, also register `http://localhost:3000/api/auth/google/callback`. If your consent screen is in testing, add the intended host accounts as test users.

```dotenv
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
HOST_EMAILS=you@example.com,cohost@example.com
HOST_PASSWORD=
```

All three Google settings are required together. `HOST_EMAILS` is an exact, case-insensitive allowlist of verified Google email addresses. Sign-in uses authorization code flow, PKCE, browser-bound single-use state, nonce verification, and Google's signed identity tokens. A successful login creates a 24-hour HttpOnly session. An empty `HOST_PASSWORD` disables password login; a configured password remains an alternative login method. All allowed hosts share this installation's studios.

Guests join using a room capability in the URL fragment. Copying an invite rotates it; unused invites expire after 24 hours. Existing participant credentials remain valid for recovery. Closing a studio stops new guest admission and call-token issuance and blocks new takes; it preserves upload access. It does not forcibly disconnect an already-connected call. Hosts can reopen it. Treat host links and saved participant credentials as bearer credentials; protect them like invitation secrets.

## Bucket storage

Cloudflare R2 is the primary storage target. Create a private bucket and an **Object Read & Write** API token scoped to that bucket. Configure the backend:

```dotenv
S3_ENDPOINT=https://YOUR_ACCOUNT_ID.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=your-bucket-name
S3_ACCESS_KEY_ID=your-access-key-id
S3_SECRET_ACCESS_KEY=your-secret-access-key
S3_PREFIX=doubletake/
```

`.env` and optional `bucket.json` are ignored by Git and Docker. Credentials stay on the backend. An optional `bucket.json` can contain `endpoint`, `region`, `bucket`, `accessKeyId`, and `secretAccessKey`; environment variables take precedence. The production Compose file mounts this file, so create `{}` when using environment variables alone.

The metadata store requires strongly consistent GET/LIST and enforced conditional PUTs (`If-Match`, `If-None-Match`). R2 supports these; B2 is not supported for application metadata. `storage:check` verifies these capabilities. Use exactly **one coordinated backend deployment per bucket prefix**. Conditional updates detect stale writes; they do not turn this application into a distributed coordinator. Do not modify bucket state outside the stopped app. See [bucket state design](bucket-state.md).

```sh
bun run doctor
bun run storage:check
# Administrator only, if CORS needs configuring:
bun run storage:cors
```

`doctor` checks environment consistency, authentication/call configuration, bucket credential resolution, and state listing. It does not make a real Google/RealtimeKit call. `storage:check` writes uniquely named tiny test objects under `_checks/` and `_state/v1/_checks/`, checks presigned PUT/HEAD/GET, server-side copy, and conditional metadata writes, then attempts to delete the test objects. Neither command enumerates existing recordings.

Uploads go directly browser → bucket staging using 15-minute presigned PUTs. Every grant targets one exact object beneath the authenticated participant/recording prefix, with signed size, content type, and SHA-256 metadata. Confirmation copies the accepted object server-side to a capture prefix that participants cannot write, then commits its receipt. Replaying an outstanding upload grant cannot replace an accepted original. A network/CORS rejection can trigger authenticated browser → Worker → bucket relay for that page's lifetime. The relay hashes actual bytes. Direct confirmation checks size and client SHA-256 metadata via HEAD, publishes a snapshot through the native R2 binding (a streamed conditional create), and commits its receipt; the legacy Bun path uses an ETag-conditioned S3 copy; it does **not** independently rehash the bucket object. Keep the bucket private. An editor requiring independent integrity verification should hash downloaded bytes against the manifest.

For a forwarded app preview on another origin, add its exact URL to `APP_ALLOWED_ORIGINS` (comma separated) and restart the backend. `APP_ORIGIN` remains the canonical app origin and Clerk authorized party. Additional allowed app origins still need their own bucket CORS rule to upload directly; the server relay remains available.

CORS currently allows `http://localhost:3000`. Add the exact production origin using `deploy/bucket-cors.json`; ports define different origins, so `http://localhost:51734` is separate. Runtime keys do not need bucket administration permission.

## Recording and recovery

- Local A/V targets 1080p, 8 Mbps video, and 192 kbps audio via MediaRecorder. Actual dimensions/encoding depend on the device/browser. A separate AudioWorklet saves mono 16-bit PCM, requesting 48 kHz and retaining the actual sample rate. Downloads wrap PCM in WAV.
- Every delivered chunk is saved to IndexedDB before upload. Large blobs split into ordered transport chunks of at most 8 MiB. The backend persists source metadata and chunk manifests as bucket JSON records, checks ownership, publishes accepted bucket objects, and derives completion only after all contiguous chunks have durable receipts. SQLite is used only by the offline legacy importer.
- Uploads retry with backoff. Each recording gets a bounded batch per pass so one long video does not monopolize all recovered uploads. **Pause uploads** can protect a constrained call uplink; the current upload may finish before pausing. Resume before leaving. Automatic bandwidth shaping is not implemented.
- Camera/mic preview includes [bioshazard/mic-gain](https://github.com/bioshazard/mic-gain): sample peaks and RMS measured by an AudioWorklet over roughly 50 ms windows, a 10-second history, recent maximum, near-ceiling count, and guidance targeting loudest peaks between −12 and −6 dBFS. It shares the selected microphone stream and never changes the signal or opens a second microphone capture. Adjust input gain on the microphone/interface/system; software gain, normalization, and AI processing are not applied. The meter stays available under **Inspect mic gain** in the studio. Peak reset clears only the meter history.
- Level checks, storage checks, and screen wake locks help identify device trouble. Capture stops on disk-write failure, critically low free space, excessive write backlog, ended devices, recorder errors, or suspended audio. Wake locks depend on browser/platform support and do not guarantee background capture.
- Losing internet does not stop an active recorder. Reload, tab closure, device sleep, and crashes can stop capture. On reopening, unfinished tracks become interrupted and upload resumes. Rejoining an active take creates a new segment.
- After the service worker has installed, the cached capture shell and local safety copies can reopen offline. A first-ever visit and joining a session still require connectivity. The worker never caches API responses or signed URLs. Updates wait until existing app tabs close.
- Saved local copies remain until you explicitly remove them after upload. Local saves stream to a chosen file when the browser supports the File System Access API; other browsers use a Blob download. Browser storage can be finite, evicted if persistence is denied, or cleared by the user. Private-context storage usually disappears when that context closes. Keep the same origin/profile for recovery.
- Interrupted MediaRecorder video is not guaranteed playable. Separate PCM is less dependent on container finalization. The legacy Bun deployment offers **Prepare MKV**, a serial server-side FFmpeg remux without re-encoding. Serverless deployments expose originals/WAV only; remux locally with FFmpeg after downloading. Empty startup failures are marked empty, never offered as successful downloads.
- Timing uses scheduled starts and estimated server-clock offsets. It is approximate; sample-accurate cross-device alignment, long-session drift correction, and silence insertion are not implemented. The manifest includes takes, participants, segment offsets, PCM sample counts, and ordered object keys for later processing. See [the capture contract](capture-contract.md).

Hosts can download all originals; guests can download their own. Download tickets expire after five minutes. Downloads stream through the app; uploads prefer direct bucket transport. Classic WAV has a 4 GiB limit (about 12 hours at 48 kHz mono 16-bit). Use shorter takes.

Supported target: current desktop Chrome/Edge, four active participants. Mobile capture, screen sharing, 4K guarantees, lossless video, transcription, editing, RTMP, billing, per-account studio ownership, and multi-process coordination are outside this release.

## Deploy serverlessly with OpenTofu

See [infra/README.md](../infra/README.md). The stack provisions a private R2 bucket and CORS, a bucket-scoped object API token, a Cloudflare TURN key, the Worker/room coordinator, and optional custom domain. The UI is embedded in the Worker bundle so OpenTofu owns the complete deployment.

```sh
bun run build:worker
# Supply CLOUDFLARE_API_TOKEN privately in the environment.
tofu -chdir=infra init
tofu -chdir=infra plan -var-file=production.tfvars -out=production.tfplan
tofu -chdir=infra apply production.tfplan
```

OpenTofu switches production to Clerk with `clerk_enabled=true`, publishes only the Clerk publishable key, and installs the Clerk secret key as a Worker secret. The legacy host password binding becomes empty at cutover. State/plan files contain secrets and are ignored; protect and back up the OpenTofu state. The bucket and Worker have destruction guards.

P2P connects the small recording group directly where possible; the backend vends six-hour Cloudflare TURN credentials for restricted networks. Only cloned media tracks enter the call. Disconnecting signaling, the call, or TURN does not stop local capture. A signaling reconnection mints fresh credentials. Long sessions that outlive TURN credential validity may need a call reconnect; local recording remains independent.

Workers, Durable Objects, R2 operations/storage, and TURN traffic are metered services with free allowances; this removes the fixed server, not all possible compute/relay cost. Audience streaming is deferred. No audience stream or bucket VOD service is introduced.

The optional legacy Bun/Docker entrypoint remains for local work and FFmpeg remuxing. Production does not require Docker, a VPS, a local media server, or a persistent server disk.

### Existing SQLite installations

Stop the old app before migrating. If changing from B2 to R2, first copy the entire old application bucket prefix to the new private bucket, preserving keys and SHA-256 object metadata. Keep the old bucket and SQLite backup until verification succeeds. Configure the new backend for R2, then run:

```sh
bun run migrate:state -- /path/to/studio.sqlite
# Container: mount/copy the legacy DB into /app/data first.
docker compose run --rm studio bun scripts/migrate-state.ts /app/data/studio.sqlite
```

The importer preserves studio IDs, invitations, participant recovery credentials, takes, manifests, and call-provider mappings. Accepted old objects are copied to the protected capture prefix. It publishes each studio after its dependent records, supports retrying an unchanged import, and refuses conflicting target records. It leaves SQLite and old objects intact. A detected local legacy database blocks startup until the migration marker is present. Sign in again afterward; legacy download tickets and remux jobs are regenerated. Restart the new app only after the import completes.

### Backups

Back up the private bucket to a separate destination, preserving `_state/v1/` and `sessions/`. Stop the app for a consistent point-in-time metadata copy; also allow in-flight upload grants to expire if snapshotting staging. Pending bytes that exist only in a browser require that browser's local recovery.

For a metadata-only JSONL archive while the app is stopped:

```sh
bun run backup
bun run backup -- /secure/backups/state.jsonl
```

The archive uses mode 0600 and refuses existing destinations. It contains credential hashes and call-provider tokens: protect it as a secret. It does not include media and is not a substitute for a bucket backup. To restore from the bucket backup, stop the app, restore the matching metadata and originals into an empty prefix, configure that prefix, then start the app. Presence/readiness reset; participants must reconnect. Download tickets live in R2 and retain their five-minute expiry. Legacy remux jobs are transient and must be requested again.

## Verification

```sh
bun run check
bun run test
bun run build
bun run check:worker
bun run test:worker
bun run test:worker:browser
bunx playwright install chromium --only-shell
bun run test:e2e
```

API tests use isolated bucket records and mock bucket/Cloudflare responses. Storage tests exercise actual AWS SDK HTTP requests against a local S3 protocol fixture, including conditional writes, paginated reconstruction, publication, and legacy SQLite import. Google tests sign real RS256 JWTs with local keys and exercise state, nonce, PKCE, allowlist, and replay behavior. These are not live third-party acceptance tests.

Browser tests use fake camera/microphone devices, local LiveKit, and the configured real bucket. They create sessions and objects under the application prefix; test data remains for inspection. Scenarios cover two-party recording, offline capture/upload recovery, raw downloads, interrupted reload recovery, responsive layout, audio-only preview, paused uploads, offline shell reload, uploads after studio closure, streamed local saves, local A/V and WAV playback while offline, and uploaded-original video playback. Mic gain math, single-sample peaks, HTTP range boundaries, and preview authorization have regression coverage. Downloaded media lives under ignored `work/e2e-media/`.

A live Google login and a real RealtimeKit call require operator credentials. The optional legacy container build also needs adequate free disk space. See `.env.example` for all configuration names.

The Sessions screen contains creation and a working session list, with recording/upload/review states. Guests enter through their invitation. Device preparation belongs to Studio and collapses on joining. Advanced mic calibration and session/export controls stay inside disclosures. Playback is a shared modal, and local recovery is part of device status rather than a separate destination.

## Source layout

- `src/worker/`: Worker routing, hibernating P2P signaling, and native R2 publication.
- `infra/`: OpenTofu-managed Cloudflare resources and deployment.
- `src/server/`: shared Hono API, Clerk host ownership and explicit legacy auth, call broker, bucket state, upload signing, downloads, FFmpeg remux queue.
- `src/client/`: capture UI, device checks, call adapters, recorder, persistent local buffer/uploader, offline shell.
- `docs/capture-contract.md`: boundary consumed by the future editor/processing app.
- `scripts/`: setup, build, diagnostics, backups, bucket checks.
- `deploy/`: HTTPS proxy, bucket CORS, optional LiveKit configuration.
