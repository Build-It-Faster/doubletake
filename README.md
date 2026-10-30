# Doubletake

A minimal, local-first remote recording studio you can run on one VPS.

**Stack:** Bun, Hono, browser TypeScript, SQLite (`bun:sqlite`), LiveKit, IndexedDB (`idb`), S3-compatible storage, and optional FFmpeg. No React, Foldkit, Redis, queue service, or separate frontend server. The UI uses the LiveKit SDK directly; the recorder and uploader are separate modules.

## Run locally

```sh
bun install --frozen-lockfile
bun scripts/setup.ts
# Read HOST_PASSWORD from the ignored .env file to sign in.
docker compose -f compose.dev.yml up -d
bun run dev
```

Open **http://localhost:3000**. Sign in with `HOST_PASSWORD`, create a session, enter your name, and allow camera/microphone access. The host starts/stops each take. Use **Copy guest invite** to invite up to three guests. Each click generates a new invitation and invalidates older unused invitations; participants already joined keep their own credentials.

Two people testing on one computer need separate browser profiles (or a private window). A Web Lock intentionally permits only one active app tab per browser profile so a second tab cannot interfere with local capture/recovery. A same-origin safety-copy uploader works on the home page too. Localhost permissions do not apply to a plain HTTP LAN IP; use HTTPS when accessing from another device.

The local LiveKit Docker configuration uses Linux host networking and loopback addresses. It is for local testing, not internet deployment. If LiveKit is unavailable, you can still test solo local recording and uploads. Use **Reconnect call** after starting LiveKit.

## Storage

Your existing `bucket.json` stays ignored by Git and Docker. It is read only by the server. Backblaze configuration:

```json
{
  "key_id": "YOUR_APPLICATION_KEY_ID",
  "application_key": "YOUR_APPLICATION_KEY",
  "bucket": "YOUR_BUCKET_NAME_OR_ID"
}
```

B2 authorization discovers the S3 endpoint and region, resolves bucket IDs when the key permits it, and respects key prefix restrictions. Other stores can use the `S3_*` variables in `.env.example` instead.

```sh
bun run storage:check
bun run storage:cors
```

The first command creates one tiny uniquely named object under the application's `_checks/` prefix, tests presigned PUT, HEAD size/metadata, and an exact GET round-trip, then attempts to delete that object. It does not enumerate or change existing recordings.

The second command adds a CORS rule for `APP_ORIGIN`, preserving unrelated rules. It requires bucket administration permission. Bucket CORS is configured for `http://localhost:3000` and a real Chromium direct upload has been verified. A bucket administrator can add the production origin using the equivalent rule in `deploy/bucket-cors.json`. Application credentials do not need permission to change CORS. A native B2 CORS rule must cover the S3 API operations (`s3_put`, `s3_get`, `s3_head`), not only native B2 uploads.

**Uploads prefer browser → bucket.** If the browser rejects a direct request because of CORS/network access, the uploader falls back to browser → authenticated Hono relay → bucket for that page's lifetime. The relay checks the actual SHA-256 bytes against the registered chunk. Direct upload confirmation checks the object's size and client-supplied SHA-256 metadata with HEAD; it does not independently recompute the stored object's checksum. HTTPS protects transport. Reload after fixing CORS to try direct uploads again.

Direct browser uploads now work from `http://localhost:3000`. The relay remains a fallback for origins without matching CORS rules or network failures and uses VPS bandwidth. Configure CORS for the exact production origin and verify browser PUTs when deploying. Different ports are different origins; a preview on `http://localhost:51734` is not covered by the localhost:3000 rule.

## What happens during a take

1. The host schedules a take two seconds ahead against server time. Participants estimate clock offset using the lowest-latency of five time requests.
2. Each device captures its own camera and microphone. LiveKit publishes a separate clone at a lower bitrate for the conversation.
3. `MediaRecorder` captures original local A/V at a target video bitrate of 8 Mbps, with roughly two-second blob delivery. Actual resolution/bitrate depend on the camera/browser. The UI shows actual capture dimensions.
4. An AudioWorklet captures a separate mono 16-bit PCM track, requesting 48 kHz and storing the actual AudioContext sample rate. This becomes an uncompressed WAV without decoding a lossy recording.
5. Each chunk is committed to IndexedDB before upload. Large recorder blobs are split into ordered transport chunks of at most 8 MiB without changing the encoded stream.
6. The uploader retries independently of capture. SQLite tracks manifests, expected counts, checksums, and confirmed storage objects. A track becomes complete only after every contiguous chunk is confirmed.
7. A stopped recording can be downloaded as original A/V or WAV. **Finalize MKV** queues one FFmpeg remux at a time, producing a seekable container without re-encoding. FFmpeg must be installed locally for this, or set `FFMPEG_BIN=./scripts/ffmpeg-docker.sh` to use Docker. The production compose explicitly selects its built-in `ffmpeg`, overriding the local adapter.

Microphone capture requests echo cancellation, noise suppression, and automatic gain off. **Use headphones.** This preserves the device/browser's PCM signal, not necessarily bit-perfect samples from the microphone hardware. Mute applies to both call and recording; camera off also affects the recorded track.

## Recovery and limits

- Losing the call or internet does not stop local capture. Host controls need a server connection; an offline guest keeps recording until it reconnects and sees the stop command, or clicks **Stop my recording**.
- Reloading/closing/crashing the page stops capture. On reopening this origin/profile, persisted unfinished recordings are marked interrupted and upload resumes. Rejoining an active take starts a new segment; it does not pretend capture continued during the gap.
- `MediaRecorder` does not guarantee an abruptly terminated container is playable. Persisted chunks reduce data loss but cannot promise Riverside-level crash recovery. Inspect interrupted video; FFmpeg remux may help. Separate PCM/WAV is less dependent on container finalization.
- Browser storage is finite and persistence can be denied. The app checks estimated headroom before joining and stops on local write failure. Uploaded browser copies remain until you remove them. Do not clear site data/private windows before uploading or saving local originals.
- Sync is **approximate**: scheduled start + estimated server-clock mapping. The timing manifest supplies per-take offsets and segment timestamps. It does not perform sample-accurate sync, long-session drift correction, silence insertion, or automatic multi-camera composition. A/V and PCM capture startup can differ slightly.
- Uploads are sequential but do not yet implement adaptive bandwidth throttling; on a slow uplink they can compete with call traffic.
- Four active participants per room. Desktop Chrome/Edge is the supported POC target. Mobile Safari, screen sharing, 4K guarantees, lossless video, transcription, editing, live RTMP, and unattended background capture are outside this implementation.
- WAV uses the classic 4 GiB RIFF limit (roughly 12 hours of 48 kHz mono 16-bit audio). Use shorter takes.
- A browser needs to remain/reopen on this same origin to upload its local data. IndexedDB cannot transfer automatically to a different host/domain.

## Prepare for a VPS

Use LiveKit Cloud or a separately configured public LiveKit server. The checked-in production compose runs the app only and mounts the bucket configuration as a runtime secret. It does not publish anything automatically.

1. Copy the checkout, `.env`, and `bucket.json` to your VPS. Keep secret files out of Git. `chmod 600 .env bucket.json`; Docker Compose's local file-secret bind mounts may require a read-only copy owned/readable by the container's `bun` user (UID 1000). With UID mismatch, set the file group/ACL to allow only that user rather than making it world-readable.
2. Set `APP_ORIGIN=https://studio.yourdomain.com`, a strong `HOST_PASSWORD`, `LIVEKIT_URL=wss://...`, and matching `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`. Keep port 3000. Leave the example development keys behind when configuring a public LiveKit deployment.
3. Configure bucket CORS for that exact HTTPS origin, or use the relay while testing. Bucket access remains private; downloads use short-lived app tickets.
4. `docker compose up -d --build`
5. Configure your existing reverse proxy using `deploy/Caddyfile` as an example. Point DNS at the VPS and terminate HTTPS. The application binds its published port to loopback only. The example assumes Caddy runs on the host; adapt the upstream for a container proxy.
6. Back up the `studio-data` volume **and** your bucket. SQLite holds the relationship between room/participant/take and chunk objects. Bucket files alone are not a replacement for database backups.

For self-hosted LiveKit, `deploy/livekit.yaml.example` documents the basic ports and key configuration. Run it separately with a secure WebSocket endpoint. Configure TURN/TLS for guests behind restrictive networks; the local development compose does not provide that coverage. See [LiveKit deployment documentation](https://docs.livekit.io/transport/self-hosting/deployment/).

The production image includes FFmpeg, runs the app as an unprivileged user, and persists recordings' metadata and export files in `/app/data`. Finalized exports are cached on disk without automatic expiration. Monitor space and add retention before regular production use. Original chunks remain in the bucket; there is no automatic destructive cleanup.

This is a private POC with host-password login, HttpOnly sessions, room-scoped guest capabilities, recording ownership checks, strict upload manifests, bounded request sizes, and login throttling. It has no account system, billing, guest revocation UI, quotas, or horizontal coordination. Keep one app process and one SQLite volume.

## Verification

```sh
bun run check
bun run test
bun run build
bunx playwright install chromium --only-shell
bun run test:e2e
```

Unit/API tests use an isolated SQLite database and mocked storage. They cover host/guest/room authorization, invite rotation, secret file exposure, manifest conflicts, incomplete uploads, relay byte validation, oversized requests, download tickets, and WAV headers.

Browser tests use fake cameras/microphones, a real local LiveKit server, and configured storage. They create test sessions/objects under your application prefix. They cover two-party call/recording, offline guest capture and resumed uploads, streamed downloads, reload recovery, and mobile layout. The script writes downloaded test media under ignored `work/e2e-media/` for independent playback inspection. Test sessions remain available for inspection.

## Layout

- `src/server/`: Hono API, SQLite, storage signing/confirmation, streamed downloads, export queue.
- `src/client/`: UI, LiveKit call, local recorder, IndexedDB persistence, retrying uploader, PCM AudioWorklet.
- `scripts/`: browser build, local setup, storage/CORS checks.
- `deploy/`: HTTPS proxy, optional LiveKit configuration, bucket CORS example.
- `tests/`: API/media tests and browser scenarios.

Useful references: [Hono](https://hono.dev/docs/getting-started/bun), [B2 authorization](https://www.backblaze.com/apidocs/b2-authorize-account), [MediaRecorder](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder), [recording specification](https://www.w3.org/TR/mediastream-recording/).
