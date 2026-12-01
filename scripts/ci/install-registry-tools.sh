#!/usr/bin/env bash
set -euo pipefail

option="${1:-}"
if [[ "$#" -gt 1 || ( -n "$option" && "$option" != --oras && "$option" != --oras-only ) ]]; then
  echo "Usage: $0 [--oras|--oras-only]" >&2
  exit 2
fi
if [[ "$option" != --oras-only ]]; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq --no-install-recommends skopeo
fi
if [[ -z "$option" ]]; then
  exit 0
fi

archive="$RUNNER_TEMP/oras_1.3.0_linux_amd64.tar.gz"
directory="$RUNNER_TEMP/pero-registry-bin"
mkdir -p "$directory"
url="https://github.com/oras-project/oras/releases/download/v1.3.0/oras_1.3.0_linux_amd64.tar.gz"
for attempt in 1 2 3; do
  # Each attempt asks for a fresh signed release-asset redirect.
  probe="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$attempt-$(date +%s%N)"
  if curl --fail --silent --show-error --location --connect-timeout 15 --max-time 90 \
    --header "Cache-Control: no-cache" "${url}?pero_attempt=$probe" --output "$archive"; then
    break
  fi
  if [[ "$attempt" -eq 3 ]]; then
    exit 1
  fi
  sleep "$attempt"
done
echo "6cdc692f929100feb08aa8de584d02f7bcc30ec7d88bc2adc2054d782db57c64  $archive" | sha256sum --check
tar -xzf "$archive" -C "$directory" oras
echo "$directory" >> "$GITHUB_PATH"
