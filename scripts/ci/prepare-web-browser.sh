#!/usr/bin/env bash
set -euo pipefail

suite="$1"

pull_web_image() (
  umask 077
  export DOCKER_CONFIG="$RUNNER_TEMP/pero-browser-registry"
  install -d "$DOCKER_CONFIG"
  trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
  printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
  node scripts/ci/registry.mjs pull-web "$GITHUB_SHA" --channel "$CHANNEL" --web-stage "$WEB_STAGE_TAG" --digest "$BUILT_WEB_DIGEST"
)

if [[ "$suite" == 'runtime' ]]; then
  pull_web_image
  exit
fi

pull_web_image &
image_pid=$!
env -u GH_TOKEN bash scripts/ci/setup-web-browser.sh "$suite" &
browser_pid=$!

image_status=0
browser_status=0
wait "$image_pid" || image_status=$?
wait "$browser_pid" || browser_status=$?
if (( image_status != 0 )); then exit "$image_status"; fi
exit "$browser_status"
