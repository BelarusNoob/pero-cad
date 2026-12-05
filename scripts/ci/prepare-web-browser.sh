#!/usr/bin/env bash
set -euo pipefail

suite="$1"
prepare_image=(pull_web_image)
if (( $# > 1 )); then
  if [[ "$#" -ne 4 || "$2" != --archive || "$suite" == runtime ]]; then
    echo "Usage: $0 suite [--archive path sha256]" >&2
    exit 64
  fi
  prepare_image=(load_web_archive "$3" "$4")
fi

pull_web_image() (
  umask 077
  export DOCKER_CONFIG="$RUNNER_TEMP/pero-browser-registry"
  install -d "$DOCKER_CONFIG"
  trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
  printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
  node scripts/ci/registry.mjs pull-web "$GITHUB_SHA" --channel "$CHANNEL" --web-stage "$WEB_STAGE_TAG" --digest "$BUILT_WEB_DIGEST"
)

load_web_archive() (
  unset GH_TOKEN
  local archive="$1" expected_sha256="$2"
  [[ "$expected_sha256" =~ ^[0-9a-f]{64}$ ]]
  printf '%s *%s\n' "$expected_sha256" "$archive" | sha256sum --strict --check
  node scripts/ci/registry.mjs load "$archive" pero-cad-web:ci "$GITHUB_SHA"
)

prepare_postgres_image() (
  unset GH_TOKEN
  local image=postgres:16-alpine started="$SECONDS" image_source=cached
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    docker pull "$image"
    image_source=pulled
  fi
  printf 'PostgreSQL image %s ready in %ss (%s)\n' "$image" "$((SECONDS - started))" "$image_source"
)

if [[ "$suite" == 'runtime' ]]; then
  pull_web_image
  exit
fi

"${prepare_image[@]}" &
image_pid=$!
env -u GH_TOKEN bash scripts/ci/setup-web-browser.sh "$suite" &
browser_pid=$!
prepare_postgres_image &
postgres_pid=$!

image_status=0
browser_status=0
postgres_status=0
wait "$image_pid" || image_status=$?
wait "$browser_pid" || browser_status=$?
wait "$postgres_pid" || postgres_status=$?
if (( image_status != 0 )); then exit "$image_status"; fi
if (( browser_status != 0 )); then exit "$browser_status"; fi
exit "$postgres_status"
