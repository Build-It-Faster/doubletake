# Bucket-backed capture state

Cloudflare R2 holds durable state. The backend has no runtime SQLite database. Browser IndexedDB still holds local bytes until explicit removal; the live call uses P2P WebRTC with Cloudflare STUN/TURN (or optional RealtimeKit/LiveKit) independently of capture and uploads.

## Ownership and object layout

All paths are relative to `S3_PREFIX`:

```text
_state/v1/
  rooms/{room}.json
  participants/{room}/{participant}.json
  recordings/{room}/{recording}.json
  chunk-pages/{room}/{recording}/{page}.json
  meetings/{room}.json
  call-participants/{participant}.json
  admins/{token-hash}.json
  oauth/{state-hash}.json
  downloads/{ticket-hash}.json
  signal-tickets/{one-use-ticket-id}.json
uploads/{room}/{participant}/{recording}/{sequence}-{sha256}.chunk
sessions/{room}/takes/{take}/participants/{participant}/segments/{recording}/chunks/{sequence}-{sha256}.chunk
```

A source recording ID identifies a participant-owned segment and track kind. Recovery starts another segment when appropriate. A finalized source declares expected count, stop time, and interruption state. Each page holds up to 512 ordered chunk receipts, reducing cold reconstruction to one object read per page. Each chunk receipt declares sequence, size, checksum, staging key, accepted key, and upload status. The editor manifest remains API contract v2; internal staging keys and credentials are excluded.

The room record contains invitations, closure, current take, recording control, and take history. A host start or stop changes one object, making take creation and room control atomic. Participant identity and recovery-token hashes are durable. Presence, readiness, and device reports are transient and reset after backend restart.

## Writes and completion

1. Authenticate the participant and check source ownership.
2. Persist the source/chunk declaration before returning an upload grant.
3. Issue a 15-minute signed PUT for exactly one staging object. Its path comes from server-known room, participant, segment, sequence, and checksum. Size, content type, and checksum metadata are signed. There are no browser bucket keys, listing permissions, deletes, or wildcard PUT grants.
4. On confirmation, HEAD the staging object, check size/checksum metadata, and publish it into `sessions/`. Workers stream one native R2 GET snapshot to a conditional create of the accepted object; an existing matching accepted object is reused after a lost receipt. The legacy Bun path uses an ETag-conditioned S3 copy (and version when available) and checks the accepted copy. Persist the uploaded receipt only after publication succeeds.
5. Derive source completion from a finalized expected count plus exactly the contiguous confirmed receipts. Zero chunks means empty, not successful media.

Outstanding grants can overwrite staging until expiry, but cannot overwrite accepted originals or metadata. Confirmation of an already accepted receipt is idempotent and does not recopy staging. Copy and receipt are separate writes: a crash between them can leave an unreferenced accepted object, never a successful receipt for an unpublished object. Retry repairs it. Metadata checks are not independent hashing of uploaded bytes; downstream consumers should hash downloads when required. The relay does hash actual bytes.

Per-recording locks serialize declarations, confirmation, and finish. A late registration cannot exceed the finalized count; conflicting declarations and changed final manifests are rejected. Room locks serialize host control and admission. Recording uploads do not hold the room lock, so slow relays do not delay readiness heartbeats.

Metadata creates use `If-None-Match: *`; replacements use the last observed ETag via `If-Match`. Failed or ambiguous writes discard cached data and ETags. Responses acknowledging mutations follow bucket persistence. A lost response can still leave a committed operation; clients must retry idempotently or reconcile room state. In particular, take control is reconciled by reading room state.

## Runtime boundary

Production runs on Workers with one named Durable Object per studio plus a separate catalog/auth coordinator. R2 remains authoritative; the actor's SQLite storage is not used for capture records. Room/source locks are instance scoped. Hibernating WebSockets carry authenticated P2P offers/answers/ICE, with participant identity and connection generations in socket attachments. A one-minute, single-use signed signaling ticket is consumed in R2 before an upgrade. Long-lived participant credentials never enter the socket URL or peer messages. Origin checks and bounded signal schemas apply.

Each request has an isolated environment through AsyncLocalStorage. Room-owned metadata and receipt pages are cached within their single writer actor; catalog requests get fresh request-local caches, and room authorization reads always bypass the actor cache. This prevents catalog/auth staleness across actors, including after logout. Cold listings paginate and bound concurrent page reads; warm polling reuses room pages instead of rereading each receipt from R2. Accepted media reads stream through the native bucket binding. Download tickets are durable bucket records with five-minute expiry, so requests can land on a different actor/isolate.

A legacy Bun deployment still requires one process per bucket prefix. Its in-process caches are reconstructible; another process or external writer is unsupported. Do not run Bun and the Worker against the same prefix simultaneously. For production, only the Worker deployment may mutate its prefix. Back up or migrate with writers stopped.

R2's strong GET/LIST consistency and conditional writes are required. Other S3 stores must pass `storage:check`. B2 lacks the required conditional writes and is not a metadata target. Keep the bucket private, and scope backend credentials to its application bucket. Only backend code can publish `sessions/` objects or change `_state/` records. Configure browser CORS for the actual app origins.

Download tickets live in the bucket and expire after five minutes. Serverless deployments do not run FFmpeg. Legacy FFmpeg jobs are transient and restart invalidates them; request fresh jobs and regenerate derivatives. Local export files are a regenerable cache. Browser originals not yet uploaded remain recoverable only from that browser's profile/origin.

Staging objects are retained for recovery; no automatic deletion runs. A future lifecycle rule may expire `uploads/` objects only after a suitable recovery window. Do not expire `_state/` or accepted originals. Expired auth/OAuth records are rejected by timestamp even while stored; bucket lifecycle rules can remove old `admins/`, `oauth/`, `downloads/`, and `signal-tickets/` records after their maximum validity windows. Stop the app during backup, restore, or legacy migration; see README.

## celld and RealtimeKit

[celld](https://github.com/denoland/celld) runs Workers-compatible applications with per-cell SQLite, replicated logs, conditional bucket ownership, and recovery. R2 is a qualified backing store. Adopting it would require porting this Bun server and separating its FFmpeg work; this implementation uses direct bucket records behind Cloudflare Workers and a small room coordinator instead of running a celld fleet.

P2P WebRTC with Cloudflare STUN/TURN supplies the default live call; RealtimeKit remains an optional adapter. Its optional cloud recordings capture received meeting media. Local-first capture preserves device originals through connectivity failures and uploads them to the private bucket later. Cloud recording is not enabled by this change.
