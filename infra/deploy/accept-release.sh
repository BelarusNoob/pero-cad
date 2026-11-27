#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 4 && $# != 5 )) || [[ $# == 5 && "$5" != --prepare-only ]]; then
  echo 'Usage: accept-release.sh ROOT PINNED_WEB_IMAGE public|mini OUTPUT [--prepare-only]' >&2
  exit 2
fi
root="$1"
image="$2"
mode="$3"
output="$4"
prepare_only="${5:-}"
browser='mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d'
base_url='https://cad.peromebel.by/'

[[ "$image" =~ ^ghcr\.io/belarusnoob/pero-cad-web@sha256:[a-f0-9]{64}$ ||
   "$prepare_only" == --prepare-only && "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 2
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
trap 'exit 130' INT
trap 'exit 143' TERM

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

test -s "$root/state/reference-suite/manifest.json"
test -s "$stage/scripts/acceptance/browser/package-lock.json"
mkdir -p "$stage/node_modules" "$stage/scripts/acceptance/browser/node_modules"
if ! docker image inspect "$browser" >/dev/null 2>&1; then
  docker pull "$browser" >/dev/null
fi
lock_hash="$(sha256sum "$stage/scripts/acceptance/browser/package-lock.json")"
lock_hash="${lock_hash%% *}"
dependencies="pero-cad-qa-js-$lock_hash"
docker volume create "$dependencies" >/dev/null
docker volume create pero-cad-qa-npm >/dev/null
source_mount=(--mount "type=bind,src=$stage,dst=/qa,readonly")
install_deps="type=volume,src=$dependencies,dst=/qa/scripts/acceptance/browser/node_modules,volume-nocopy"
runtime_deps="type=volume,src=$dependencies,dst=/qa/node_modules,readonly,volume-nocopy"
if ! docker run --rm --user 0:0 --network none "${source_mount[@]}" --mount "$install_deps,readonly" \
    -w /qa/scripts/acceptance/browser "$browser" \
    npm ls --all --omit=dev >/dev/null 2>&1; then
  docker run --rm --user 0:0 "${source_mount[@]}" --mount "$install_deps" \
    --mount type=volume,src=pero-cad-qa-npm,dst=/root/.npm \
    -w /qa/scripts/acceptance/browser "$browser" \
    npm ci --ignore-scripts --no-audit --no-fund >"$output/browser-install.log" 2>&1
fi

reference_mount=(--mount "type=bind,src=$root/state/reference-suite,dst=/reference-suite,readonly")
browser_flags=(--user 0:0 --init --shm-size=1g --cap-drop ALL --security-opt no-new-privileges
  --read-only --tmpfs /tmp:rw,nosuid --env HOME=/tmp "${source_mount[@]}" --mount "$runtime_deps" "${reference_mount[@]}" -w /qa)
if ! docker run --rm --pull never --network none "${browser_flags[@]}" "$browser" \
    node scripts/acceptance/browser/package-preflight.mjs /reference-suite >"$output/browser-preflight.log" 2>&1; then
  echo 'Browser QA package preflight failed. See browser-preflight.log.' >&2
  exit 1
fi
if ! docker run --rm -i --pull never --network none --user 0:0 --read-only --tmpfs /tmp:rw,nosuid --env TSX_DISABLE_CACHE=1 \
    "$image" node --import tsx --input-type=module - >>"$output/browser-preflight.log" 2>&1 <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './scripts/acceptance/verify-reference-release.mjs';

const webLock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const browserLock = JSON.parse(readFileSync('scripts/acceptance/browser/package-lock.json', 'utf8'));
for (const name of Object.keys(browserLock.packages[''].dependencies)) {
  const path = 'node_modules/' + name, web = webLock.packages[path], browser = browserLock.packages[path];
  if (web) assert.deepEqual([browser.version, browser.integrity], [web.version, web.integrity],
    'Shared browser and web dependency differs: ' + name);
}
console.log('Native geometry verifier and shared dependency lock checked in the web image.');
NODE
then
  echo 'Web geometry QA package preflight failed. See browser-preflight.log.' >&2
  exit 1
fi
if [[ "$prepare_only" == --prepare-only ]]; then exit 0; fi

test -s "$root/secrets/acceptance.invite"
proof=()
if [[ -s "$root/secrets/probe" ]]; then
  proof+=(--mount "type=bind,src=$root/secrets/probe,dst=/run/qa/probe,readonly"
    --env PERO_ACCEPTANCE_PROBE_FILE=/run/qa/probe)
fi
browser_status=0
docker run --rm --name "$qa_name" "${browser_flags[@]}" \
  --mount "type=bind,src=$root/secrets/acceptance.invite,dst=/run/qa/invite,readonly" \
  --env PERO_ACCEPTANCE_INVITE_FILE=/run/qa/invite \
  --mount "type=bind,src=$output,dst=/acceptance" "${proof[@]}" \
  "$browser" node scripts/web-live-check.mjs --base-url "$base_url" --mode "$mode" \
  --digest "${image##*@}" --output /acceptance --reference-dir /reference-suite >"$output/browser.log" 2>&1 || browser_status=$?
if [[ ! -s "$output/acceptance.json" ]]; then exit 1; fi
geometry_status=0
docker run --rm --network none --user 0:0 --read-only --tmpfs /tmp:rw,nosuid --env TSX_DISABLE_CACHE=1 \
  --mount "type=bind,src=$output,dst=/acceptance" \
  "${reference_mount[@]}" \
  "$image" node --import tsx scripts/acceptance/verify-reference-release.mjs /reference-suite /acceptance >>"$output/browser.log" 2>&1 || geometry_status=$?
(( browser_status == 0 && geometry_status == 0 ))
