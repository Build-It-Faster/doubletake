# Doubletake

Doubletake is a browser-based podcast recorder. It saves original audio and video on each participant’s device, even if the call drops. Record solo and download your files, or bring a private Cloudflare R2 bucket to record with guests.

## Start here

[Open Doubletake](https://build-it-faster.github.io/doubletake/).

| If you want to… | Do this |
| --- | --- |
| Try a solo recording | Choose **Record on this device**, then **Start recording**. Check mic levels first if you like. **Stop recording** saves the take in this browser for playback and download. |
| Host a recording with guests | Connect an [existing R2 bucket](infra/bring-your-own/README.md#use-an-existing-bucket), or [create one with OpenTofu](infra/bring-your-own/README.md#create-a-bucket-with-opentofu). Create a session, copy the guest invite, then enter the studio. |
| Join as a guest | Open the host’s invite, enter your name, and allow the microphone or camera when prompted. The host starts and stops the take. |

Solo recording needs no account or keys. Shared studios upload directly to the host’s bucket. Hosts reconnect their bucket after reloading, and guests reopen their invite. Download any recordings you want to keep before clearing browser data.

## Run locally

```sh
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:3000. Use that origin in your bucket CORS policy if you want to test shared recording locally.

## Build and verify

```sh
bun run build
bun run check
bun run test
bunx playwright install chromium
bun run test:static
```

Publish only `dist/` to an HTTPS static host. GitHub Pages project subpaths work without server rewrites. The manual Pages workflow requires an explicit `publish=true`; it needs no application/provider secrets.

[Architecture and hosting](docs/static-client.md) · [Bucket format](docs/bucket-sessions.md) · [Optional TURN relay](infra/bring-your-own/README.md#optional-turn-relay)

The [legacy managed backend guide](docs/legacy-managed-deployment.md) covers recovery of existing hosted data. Export old browser recordings before switching hosting origins.

Capture ends at original recordings and an editor handoff manifest. Audience streaming, editing, transcription, and publishing remain separate work.

## License

[MIT](LICENSE)
