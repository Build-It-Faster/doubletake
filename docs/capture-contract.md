# Capture → editor contract (v2)

Capture is responsible for participants, takes, source segments, local buffering, ordered uploads, and recovery. It does not run transcription or enhancement. Private bucket metadata and accepted capture objects are authoritative for uploaded sources; browser IndexedDB is authoritative for bytes awaiting upload.

`GET /api/rooms/:room/manifest` returns JSON to an authenticated host or participant. Hosts receive all source tracks; guests receive only their own. The result contains no management keys or participant secrets. Object keys are private bucket locators, not public URLs.

## Manifest

- `version`: `2`.
- `room`: ID, display name, closed state.
- `participants`: stable capture participant ID, display name, host flag. A participant can have multiple capture segments across reloads. Display names are not unique identities.
- `takes`: per-room take number, scheduled start epoch, optional host stop epoch.
- `timing`: milliseconds, approximate estimated server epoch, no drift correction.
- `recordings`: one entry per source segment and kind (`av` or `pcm`). IDs are stable UUIDs chosen before network registration.

A recording includes its room/participant/take, MIME type, estimated start/stop, offset from its take's scheduled start, status, interrupted flag, expected chunk count, and duration estimate. PCM additionally includes actual sample rate, mono `pcm_s16le` encoding, and sample count from registered bytes. Stop time can include flush latency; derive PCM duration from sample count/sample rate. Multiple segments may share a participant/take/kind after recovery. Do not concatenate them without applying offsets and accounting for gaps.

Each chunk includes `seq`, byte `size`, lowercase SHA-256 `checksum`, `object_key`, and `uploaded`. Concatenate exact bytes in sequence order. A MediaRecorder transport chunk is not necessarily an independently decodable clip. PCM object bytes have no WAV header; the download endpoint adds it.

`complete` means the expected contiguous set of chunks has been confirmed in storage. Direct confirmation uses object size/client checksum metadata and a server-side copy into a protected capture prefix; processors needing independent byte integrity must hash actual downloads. `uploading` means the stopped source still lacks confirmations. `recording` means no final manifest has arrived; stale/disconnected clients can leave it in that state until recovery. `empty` is a finalized zero-chunk attempt, not usable media. An interrupted source may be complete in storage yet have a damaged video container.

The manifest is a snapshot. Consume complete sources or poll until pending sources finish. A host ending a take does not guarantee every offline participant has stopped or uploaded. Preserve original source IDs and bytes through every downstream stage.

## Fetching media

`POST /api/rooms/:room/recordings/:recording/download` with `{}` and host session/participant authorization returns a five-minute URL for a streamed original (`av`) or WAV (`pcm`). Pass `{ "preview": true }` to request an inline original playback URL instead. Playback and downloads support a single HTTP byte range, including ranges spanning generated WAV headers and object boundaries. Byte ranges are fetched from the matching bucket objects rather than loading the entire take into memory. The response to `{ "finalized": true }` for A/V returns a remux job. Poll `/api/rooms/:room/exports/:job` for a download URL. FFmpeg remux preserves encoded media but gives it a different container; keep the original as the immutable source of record.

A worker with bucket credentials can instead read object keys from the manifest, verify hashes, and assemble bytes itself. Do not persist signed URLs as asset identifiers. The app currently has no machine-to-machine editor API token: a separate editor's authentication integration is a future task. There is no anonymous manifest or bucket listing route.

## Suggested processing boundary

A future editor can track jobs by source recording ID, processor/version, parameter digest, and input digest. Transcripts should retain participant identity and source-relative word times plus the source's take offset. Audio enhancement must write a derivative and either preserve timing/sample count or provide a time mapping. Keep originals, machine outputs, and human corrections separate so jobs can retry without changing capture data.
