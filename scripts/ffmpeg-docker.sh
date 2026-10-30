#!/bin/sh
# Optional local FFmpeg adapter. The production app image includes FFmpeg directly.
set -eu
recording_data_dir=$(realpath "${DATA_DIR:-./data}")
exec docker run --rm \
  --user "$(id -u):$(id -g)" \
  --volume "$recording_data_dir:$recording_data_dir" \
  --entrypoint ffmpeg \
  "${FFMPEG_IMAGE:-jrottenberg/ffmpeg:6.1-alpine}" "$@"
