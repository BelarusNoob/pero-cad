#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 4 )); then
  echo 'Usage: accept-release.sh ROOT PINNED_WEB_IMAGE public|mini OUTPUT' >&2
  exit 2
fi
root="$1"
image="$2"
mode="$3"
output="$4"
browser='mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d'
base_url='https://cad.peromebel.by/'

[[ "$image" =~ ^ghcr\.io/belarusnoob/pero-cad-web@sha256:[a-f0-9]{64}$ ]] || exit 2
[[ "$mode" == public || "$mode" == mini ]] || exit 2
[[ "$output" == "$root/state/acceptance/${output##*/}" && "${output##*/}" =~ ^[a-f0-9]{12}-[a-f0-9]{10}$ && -d "$output" ]] || exit 2
qa_name="pero-cad-release-qa-${output##*/}"
stage="$(mktemp -d -p "$root/state" qa.XXXXXXXX)"
snapshot=''
cleanup() {
  if [[ -n "$snapshot" ]]; then docker rm -v "$snapshot" >/dev/null 2>&1 || true; fi
  docker rm -f "$qa_name" >/dev/null 2>&1 || true
  rm -rf -- "$stage"
}
trap cleanup EXIT

mkdir -p "$stage/scripts/acceptance"
snapshot="$(docker create --pull never "$image")"
docker cp "$snapshot:/app/scripts/web-live-check.mjs" "$stage/scripts/web-live-check.mjs"
docker cp "$snapshot:/app/scripts/acceptance/." "$stage/scripts/acceptance/"
docker rm -v "$snapshot" >/dev/null
snapshot=''
if [[ -n "$(find "$stage" -type l -print -quit)" ]]; then
  echo 'Unexpected symbolic link in the candidate QA package.' >&2
  exit 1
fi

test -s "$root/secrets/acceptance.invite"
test -s "$root/state/reference-suite/manifest.json"
test -s "$stage/scripts/acceptance/browser/package-lock.json"
mkdir -p "$stage/scripts/acceptance/browser/node_modules"
if ! docker image inspect "$browser" >/dev/null 2>&1; then
  docker pull "$browser" >/dev/null
fi
lock_hash="$(sha256sum "$stage/scripts/acceptance/browser/package-lock.json")"
lock_hash="${lock_hash%% *}"
dependencies="pero-cad-qa-js-$lock_hash"
docker volume create "$dependencies" >/dev/null
docker volume create pero-cad-qa-npm >/dev/null
source_mount=(--mount "type=bind,src=$stage,dst=/qa,readonly")
deps_mount="type=volume,src=$dependencies,dst=/qa/scripts/acceptance/browser/node_modules"
if ! docker run --rm --user 0:0 --network none "${source_mount[@]}" --mount "$deps_mount,readonly" \
    -w /qa/scripts/acceptance/browser "$browser" \
    node -e 'if (require("playwright/package.json").version !== "1.58.2") process.exit(1)' >/dev/null 2>&1; then
  docker run --rm --user 0:0 "${source_mount[@]}" --mount "$deps_mount" \
    --mount type=volume,src=pero-cad-qa-npm,dst=/root/.npm \
    -w /qa/scripts/acceptance/browser "$browser" \
    npm ci --ignore-scripts --no-audit --no-fund >"$output/browser-install.log" 2>&1
fi

proof=()
if [[ -s "$root/secrets/probe" ]]; then
  proof+=(--mount "type=bind,src=$root/secrets/probe,dst=/run/qa/probe,readonly"
    --env PERO_ACCEPTANCE_PROBE_FILE=/run/qa/probe)
fi
browser_status=0
docker run --rm --name "$qa_name" --user 0:0 --init --shm-size=1g --cap-drop ALL --security-opt no-new-privileges \
  --read-only --tmpfs /tmp:rw,nosuid --env HOME=/tmp \
  "${source_mount[@]}" --mount "$deps_mount,readonly" \
  --mount "type=bind,src=$root/secrets/acceptance.invite,dst=/run/qa/invite,readonly" \
  --env PERO_ACCEPTANCE_INVITE_FILE=/run/qa/invite \
  --mount "type=bind,src=$output,dst=/acceptance" "${proof[@]}" \
  --mount "type=bind,src=$root/state/reference-suite,dst=/reference-suite,readonly" \
  -w /qa "$browser" node scripts/web-live-check.mjs --base-url "$base_url" --mode "$mode" \
  --digest "${image##*@}" --output /acceptance --reference-dir /reference-suite >"$output/browser.log" 2>&1 || browser_status=$?
if [[ ! -s "$output/acceptance.json" ]]; then exit 1; fi
geometry_status=0
docker run --rm --network none --user 0:0 --read-only --tmpfs /tmp:rw,nosuid --env TSX_DISABLE_CACHE=1 \
  --mount "type=bind,src=$output,dst=/acceptance" \
  --mount "type=bind,src=$root/state/reference-suite,dst=/reference-suite,readonly" \
  "$image" node --import tsx scripts/acceptance/verify-reference-release.mjs /reference-suite /acceptance >>"$output/browser.log" 2>&1 || geometry_status=$?
(( browser_status == 0 && geometry_status == 0 ))
