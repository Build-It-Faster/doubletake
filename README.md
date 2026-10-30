# Doubletake Capture

A private remote recording studio for one host and up to three guests. Each participant records original camera/microphone tracks on their own device. The call and upload transport can fail independently without stopping local capture.

**Stack:** Bun + Hono + SQLite, browser TypeScript + Tailwind CSS, IndexedDB, Cloudflare RealtimeKit or LiveKit, private S3-compatible storage (including Backblaze B2), and FFmpeg. One app process serves the UI and API. Tailwind compiles locally with the app build; no CSS CDN is used. The UI uses semantic theme tokens following shadcn/ui conventions, native dialogs/disclosures, and browser TypeScript. It does not require React or Foldkit. See [the design notes](docs/design.md).

This application ends at verified uploaded originals and an editor handoff manifest. Transcription, audio enhancement, editing, and publishing belong in the future editor application.

## Run locally

```sh
bun install --frozen-lockfile
bun scripts/setup.ts
# Read HOST_PASSWORD from the ignored .env file.
docker compose -f compose.dev.yml up -d
bun run dev
```

Open **http://localhost:3000**, unlock the studio, and create a session. In **Studio**, check your camera/microphone, enter, and copy a guest invite. Guests need no account. Every connected participant must report ready before the host starts a take. The people panel shows device errors, presence, and each participant's reported recording state.

Local development uses LiveKit on loopback. Set `CALL_PROVIDER=none` for solo capture, or configure RealtimeKit below. Failure to connect a call does not disable local recording or uploads. Two people testing on one computer need separate browser profiles/private contexts: a Web Lock permits only one recorder/uploader per profile and origin.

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

The backend creates one Cloudflare meeting per studio, persists that mapping in SQLite, and issues scoped participant tokens. Tokens are reused and refreshed near expiry. The management token never reaches the frontend. The browser publishes cloned local tracks to the call; the recorder keeps ownership of the original stream. LiveKit remains available with `CALL_PROVIDER=livekit` and the `LIVEKIT_*` settings.

Pricing and API setup: [RealtimeKit quickstart](https://developers.cloudflare.com/realtime/realtimekit/quickstart/), [pricing](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/). Do not assume the old free-beta calculator describes current billing.

## Google host authentication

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

`bucket.json` and `.env` are ignored by Git and Docker. Bucket credentials are read only by the backend. B2 configuration:

```json
{
  "key_id": "YOUR_APPLICATION_KEY_ID",
  "application_key": "YOUR_APPLICATION_KEY",
  "bucket": "YOUR_BUCKET_NAME_OR_ID"
}
```

B2 authorization discovers the S3 endpoint/region, resolves permitted bucket IDs, and respects key prefix restrictions. Generic S3 settings are in `.env.example`.

```sh
bun run doctor
bun run storage:check
# Administrator only, if CORS needs configuring:
bun run storage:cors
```

`doctor` checks environment consistency, SQLite integrity, authentication/call configuration, and bucket credential resolution. It does not make a real Google/RealtimeKit call. `storage:check` writes one uniquely named tiny object under the app's `_checks/` prefix, checks presigned PUT/HEAD/GET, and attempts to delete that test object. Neither command enumerates existing recordings.

Uploads go directly browser → bucket using short-lived presigned PUTs. A network/CORS rejection can trigger authenticated browser → Hono → bucket relay for that page's lifetime. The relay hashes actual bytes. Direct confirmation checks size and client SHA-256 metadata via HEAD; it does **not** independently rehash the bucket object. Keep the bucket private. An editor requiring independent integrity verification should hash downloaded bytes against the manifest.

For a forwarded app preview on another origin, add its exact URL to `APP_ALLOWED_ORIGINS` (comma separated) and restart the backend. `APP_ORIGIN` remains the canonical Google callback origin. Additional allowed app origins still need their own bucket CORS rule to upload directly; the server relay remains available.

CORS currently allows `http://localhost:3000`. Add the exact production origin using `deploy/bucket-cors.json`; ports define different origins, so `http://localhost:51734` is separate. Native B2 CORS must cover S3 operations (`s3_put`, `s3_get`, `s3_head`). Runtime keys do not need bucket administration permission.

## Recording and recovery

- Local A/V targets 1080p, 8 Mbps video, and 192 kbps audio via MediaRecorder. Actual dimensions/encoding depend on the device/browser. A separate AudioWorklet saves mono 16-bit PCM, requesting 48 kHz and retaining the actual sample rate. Downloads wrap PCM in WAV.
- Every delivered chunk is saved to IndexedDB before upload. Large blobs split into ordered transport chunks of at most 8 MiB. The backend registers immutable source/chunk manifests, checks ownership, confirms bucket objects, and marks complete only after all contiguous chunks are confirmed.
- Uploads retry with backoff. Each recording gets a bounded batch per pass so one long video does not monopolize all recovered uploads. **Pause uploads** can protect a constrained call uplink; the current upload may finish before pausing. Resume before leaving. Automatic bandwidth shaping is not implemented.
- Camera/mic preview includes [bioshazard/mic-gain](https://github.com/bioshazard/mic-gain): sample peaks and RMS measured by an AudioWorklet over roughly 50 ms windows, a 10-second history, recent maximum, near-ceiling count, and guidance targeting loudest peaks between −12 and −6 dBFS. It shares the selected microphone stream and never changes the signal or opens a second microphone capture. Adjust input gain on the microphone/interface/system; software gain, normalization, and AI processing are not applied. The meter stays available under **Inspect mic gain** in the studio. Peak reset clears only the meter history.
- Level checks, storage checks, and screen wake locks help identify device trouble. Capture stops on disk-write failure, critically low free space, excessive write backlog, ended devices, recorder errors, or suspended audio. Wake locks depend on browser/platform support and do not guarantee background capture.
- Losing internet does not stop an active recorder. Reload, tab closure, device sleep, and crashes can stop capture. On reopening, unfinished tracks become interrupted and upload resumes. Rejoining an active take creates a new segment.
- After the service worker has installed, the cached capture shell and local safety copies can reopen offline. A first-ever visit and joining a session still require connectivity. The worker never caches API responses or signed URLs. Updates wait until existing app tabs close.
- Saved local copies remain until you explicitly remove them after upload. Local saves stream to a chosen file when the browser supports the File System Access API; other browsers use a Blob download. Browser storage can be finite, evicted if persistence is denied, or cleared by the user. Private-context storage usually disappears when that context closes. Keep the same origin/profile for recovery.
- Interrupted MediaRecorder video is not guaranteed playable. Separate PCM is less dependent on container finalization. Optional **Prepare MKV** performs a serial server-side FFmpeg remux without re-encoding. Empty startup failures are marked empty, never offered as successful downloads.
- Timing uses scheduled starts and estimated server-clock offsets. It is approximate; sample-accurate cross-device alignment, long-session drift correction, and silence insertion are not implemented. The manifest includes takes, participants, segment offsets, PCM sample counts, and ordered object keys for later processing. See [the capture contract](docs/capture-contract.md).

Hosts can download all originals; guests can download their own. Download tickets expire after five minutes. Downloads stream through the app; uploads prefer direct bucket transport. Classic WAV has a 4 GiB limit (about 12 hours at 48 kHz mono 16-bit). Use shorter takes.

Supported target: current desktop Chrome/Edge, four active participants. Mobile capture, screen sharing, 4K guarantees, lossless video, transcription, editing, RTMP, billing, per-account studio ownership, and multi-process coordination are outside this release.

## Deploy to your VPS

1. Copy the checkout, your ignored `.env`, and `bucket.json` to the VPS. Start from `.env.example`; set `APP_ORIGIN=https://studio.yourdomain.com`, Google credentials/allowlist, and RealtimeKit credentials. For Google-only login, explicitly set `HOST_PASSWORD=`. Keep port 3000.
2. Keep secrets out of Git. Use `chmod 600 .env bucket.json`. Compose mounts `bucket.json` read-only; the container runs as `bun` (UID 1000), so grant only that UID appropriate read access if host ownership differs. Compose file-secret mode alone may not override host bind-mount permissions.
3. Add production bucket CORS. Point DNS at your VPS and configure HTTPS using the host Caddy example in `deploy/Caddyfile`. Adapt the upstream if your proxy runs in a container. Only the app's loopback port is published; RealtimeKit needs no local media server or UDP port range.
4. Run `docker compose up -d --build`, then `docker compose exec studio bun scripts/doctor.ts`. Visit the HTTPS origin, sign in with an allowlisted Google account, invite a guest on another device, and check recording/recovery/downloads before regular use.
5. Back up SQLite **and** the bucket. Keep one app process and one persistent SQLite volume. A small metadata database will not benefit from Turso just to move these media uploads; media travels directly to storage.

The image includes FFmpeg and runs without root/capabilities. The database and export cache persist in `studio-data` at `/app/data`. Local use without FFmpeg can set `FFMPEG_BIN=./scripts/ffmpeg-docker.sh` to use Docker; production compose overrides that to its built-in executable. Finalized exports have no automatic expiration; monitor server disk usage. No automatic destructive media cleanup runs.

For self-hosted LiveKit instead, use `deploy/livekit.yaml.example` as a starting point, configure TLS and TURN, and open the required media ports separately. The development compose is loopback-only and insufficient for remote guests.

### Backups

```sh
# Consistent live SQLite snapshot, including committed WAL data:
bun run backup
# Optional explicit path (must be a new/empty file):
bun run backup -- /secure/backups/studio.sqlite
# Container snapshot, then copy out to an off-server backup:
docker compose exec studio bun scripts/backup.ts /app/data/backup.sqlite
docker compose cp studio:/app/data/backup.sqlite ./studio-backup.sqlite
```

Backups contain bearer credentials and metadata: protect them as secrets. The command uses SQLite `VACUUM INTO`, checks integrity, and creates the snapshot with mode 0600. It will not overwrite a non-empty file. Restore with the app stopped, replace `studio.sqlite` from the backup, and remove stale `studio.sqlite-wal`/`studio.sqlite-shm` files before restarting. Keep the matching bucket data. Browser originals that have not uploaded cannot be recovered from a server backup.

## Verification

```sh
bun run check
bun run test
bun run build
bunx playwright install chromium --only-shell
bun run test:e2e
```

API tests isolate SQLite and mock bucket/Cloudflare responses. Google tests sign real RS256 JWTs with local keys and exercise state, nonce, PKCE, allowlist, and replay behavior. These are not live third-party acceptance tests.

Browser tests use fake camera/microphone devices, local LiveKit, and the configured real bucket. They create sessions and objects under the application prefix; test data remains for inspection. Scenarios cover two-party recording, offline capture/upload recovery, raw downloads, interrupted reload recovery, responsive layout, audio-only preview, paused uploads, offline shell reload, uploads after studio closure, streamed local saves, local A/V and WAV playback while offline, and uploaded-original video playback. Mic gain math, single-sample peaks, HTTP range boundaries, and preview authorization have regression coverage. Downloaded media lives under ignored `work/e2e-media/`.

A live Google login and a real RealtimeKit call require operator credentials. The production container build also needs adequate free disk space. See `.env.example` for all configuration names.

The Sessions screen contains creation and a working session list, with recording/upload/review states. Guests enter through their invitation. Device preparation belongs to Studio and collapses on joining. Advanced mic calibration and session/export controls stay inside disclosures. Playback is a shared modal, and local recovery is part of device status rather than a separate destination.

## Source layout

- `src/server/`: Hono API, Google auth, call broker, SQLite, bucket signing, downloads, FFmpeg remux queue.
- `src/client/`: capture UI, device checks, call adapters, recorder, persistent local buffer/uploader, offline shell.
- `docs/capture-contract.md`: boundary consumed by the future editor/processing app.
- `scripts/`: setup, build, diagnostics, backups, bucket checks.
- `deploy/`: HTTPS proxy, bucket CORS, optional LiveKit configuration.
