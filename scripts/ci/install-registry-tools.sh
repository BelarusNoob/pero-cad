#!/usr/bin/env bash
set -euo pipefail

sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends skopeo

if [[ "$#" -eq 0 ]]; then
  exit 0
fi

if [[ "$#" -ne 1 || "$1" != --oras ]]; then
  echo "Usage: $0 [--oras]" >&2
  exit 2
fi

archive="$RUNNER_TEMP/oras_1.3.0_linux_amd64.tar.gz"
directory="$RUNNER_TEMP/pero-registry-bin"
mkdir -p "$directory"
curl --fail --silent --show-error --location --retry 3 \
  https://github.com/oras-project/oras/releases/download/v1.3.0/oras_1.3.0_linux_amd64.tar.gz \
  --output "$archive"
echo "6cdc692f929100feb08aa8de584d02f7bcc30ec7d88bc2adc2054d782db57c64  $archive" | sha256sum --check
tar -xzf "$archive" -C "$directory" oras
echo "$directory" >> "$GITHUB_PATH"
