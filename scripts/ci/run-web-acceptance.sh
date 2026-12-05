#!/usr/bin/env bash
set -euo pipefail

image="$1"
digest="$2"
output="$3"
suite="${4:-all}"
postgres_pull=missing
case "${5:-}" in
  --postgres-preloaded) postgres_pull=never ;;
  '') ;;
  *) echo "Unknown PostgreSQL preparation option $5" >&2; exit 64 ;;
esac
case "$suite" in
  ai-planner) active_suites=(reference-images mobile-planner) ;;
  skp-scenes) active_suites=(skp-scenes-2017 skp-scenes-2026) ;;
  skp-projective-usdz) active_suites=(skp-projective skp-usdz) ;;
  measurements-labels) active_suites=(measurements labels) ;;
  assembly-and-documents) active_suites=(assembly assembly-documents) ;;
  production) active_suites=(production-core labels) ;;
  all|reference-images|mobile-planner|b3d-import|b3d-details|skp-import|\
  skp-scenes-2017|skp-scenes-2026|skp-projective|skp-usdz|\
  storage|viewer|measurements|production-core|assembly|assembly-documents|assembly-offline)
    active_suites=("$suite") ;;
  *) echo 'Unknown web acceptance suite.' >&2; exit 64 ;;
esac

run_suite() {
  [[ "$suite" == all ]] && return 0
  local group
  for group in "${active_suites[@]}"; do
    [[ "$group" == "$1" ]] && return 0
  done
  return 1
}

time_case() {
  local name="$1" started="$SECONDS" status=0
  shift
  printf 'Browser case %s started\n' "$name" >&2
  "$@" || status=$?
  printf 'Browser case %s finished in %ss (exit %d)\n' "$name" "$((SECONDS - started))" "$status" >&2
  return "$status"
}

browser_case() {
  local group="$1" report="$2" script="$3"
  shift 3
  if run_suite "$group"; then
    time_case "$report" env PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" \
      node "scripts/acceptance/browser/$script.mjs" --base-url "$base_url" "$@" > "$output/$report.json"
  fi
}

port="${PERO_CI_HTTP_PORT:-8787}"
tmp="$(mktemp -d)"
skp_corpus="$tmp/skp-corpus"
prefix="pero-acceptance-$RANDOM-$BASHPID"
network="$prefix-network"
ingress="$prefix-ingress"
postgres="$prefix-postgres"
provider="$prefix-fake-provider"
web="$prefix-web"
proxy="$prefix-proxy"
object_volume="$prefix-cadobjects"
object_root=/var/lib/pero-cad/objects

mkdir -p "$output"
cleanup() {
  local status=$?
  if [[ -v storage_started ]]; then
    printf 'Browser case cad-objects-recreate finished in %ss (exit %d)\n' "$((SECONDS - storage_started))" "$status" >&2
  fi
  if (( status != 0 )); then
    for component in "$postgres" "$provider" "$web" "$proxy"; do
      docker logs --tail 120 "$component" 2>&1 | head -c 65536 > "$output/${component##*-}.log" || true
    done
  fi
  docker rm -fv "$proxy" "$web" "$provider" "$postgres" >/dev/null 2>&1 || true
  docker volume rm "$object_volume" >/dev/null 2>&1 || true
  docker network rm "$network" "$ingress" >/dev/null 2>&1 || true
  for directory in "$skp_corpus"/2017 "$skp_corpus"/2026; do
    if [[ -d "$directory" ]]; then
      rm -f -- "$directory/pin-one.skp" "$directory/pin-fixed-distort.skp"
      rmdir -- "$directory"
    fi
  done
  if [[ -d "$skp_corpus" ]]; then rmdir -- "$skp_corpus"; fi
  rm -f -- "$tmp"/*
  rmdir -- "$tmp"
}
trap cleanup EXIT

wait_for() {
  local label="$1"
  shift
  for attempt in {1..60}; do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "$label did not become healthy" >&2
  return 1
}

invite="$(openssl rand -hex 24)"
mail_key="local-registration-$prefix"
read -r push_public push_private < <(node -e '
  const keys = require("node:crypto").createECDH("prime256v1");
  keys.generateKeys();
  const rawPrivate = keys.getPrivateKey();
  const privateKey = Buffer.concat([Buffer.alloc(32 - rawPrivate.length), rawPrivate]);
  console.log(keys.getPublicKey().toString("base64url"), privateKey.toString("base64url"));
')
chmod 700 "$tmp"
printf '%s\n' "$invite" > "$tmp/invite"
docker network create --internal "$network" >/dev/null
docker network create "$ingress" >/dev/null
docker run -d --pull "$postgres_pull" --name "$postgres" --network "$network" --network-alias postgres \
  -e POSTGRES_DB=pero_ci -e POSTGRES_USER=pero_ci -e POSTGRES_PASSWORD=isolated-ci \
  postgres:16-alpine >/dev/null
wait_for postgres docker exec "$postgres" pg_isready -h 127.0.0.1 -U pero_ci -d pero_ci

docker run -d --pull never --no-healthcheck --name "$provider" --network "$network" --network-alias fake-provider \
  "$image" node scripts/acceptance/fake-provider.mjs --host 0.0.0.0 --port 8909 >/dev/null
wait_for fake-provider docker exec "$provider" node -e \
  "fetch('http://127.0.0.1:8909/healthz').then(r=>r.json()).then(data=>{if(data.ok!==true||data.protocol!==2)process.exit(1)})"

base_url="http://127.0.0.1:$port"
start_web() {
  docker run -d --pull never --name "$web" --network "$network" --network-alias web \
    --mount "type=volume,source=$object_volume,target=$object_root" -e BAZIS_CAD_OBJECT_ROOT="$object_root" \
    -e POSTGRES_HOST=postgres -e POSTGRES_PORT=5432 -e POSTGRES_USER=pero_ci \
    -e POSTGRES_DB=pero_ci -e POSTGRES_PASSWORD=isolated-ci \
    -e API_HOST=0.0.0.0 -e API_PORT=8787 -e PUBLIC_API_URL="$base_url" \
    -e BAZIS_WEB_SESSION_SECURE=0 -e BAZIS_WEB_INVITES="ci:$invite" -e WEB_DEMO_ENABLED=0 \
    -e BAZIS_WEB_SYSADMIN_HANDLES=ci \
    -e BAZIS_WEB_MAIL_FROM='PERO CAD <cad@example.test>' -e BAZIS_WEB_MAIL_API_KEY="$mail_key" \
    -e BAZIS_WEB_MAIL_ENDPOINT=http://127.0.0.1:5539/emails \
    -e BAZIS_WEB_PUSH_VAPID_SUBJECT=https://cad.example.test \
    -e BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY="$push_public" -e BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY="$push_private" \
    -e PERO_OPENCODE_PROTOCOL=2 -e PERO_OPENCODE_URL=http://fake-provider:8909 "$image" >/dev/null
  wait_for web docker exec "$web" node -e \
    "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)})"
}
docker volume create "$object_volume" >/dev/null
start_web
docker exec -d -e PERO_ACCEPTANCE_MAIL_KEY="$mail_key" "$web" node scripts/acceptance/fake-registration-mail.mjs
wait_for registration-mail docker exec "$web" node -e \
  "fetch('http://127.0.0.1:5539/status').then(r=>{if(!r.ok)process.exit(1)})"

# Docker will not publish a port from a container attached only to an internal network.
# This one-way listener exposes the isolated test site over the host loopback.
docker run -d --pull never --no-healthcheck --name "$proxy" --network "$ingress" -p "127.0.0.1:$port:8787" "$image" node -e '
  const { createServer, connect } = require("node:net");
  createServer(browser => {
    const web = connect({ host: "web", port: 8787 });
    browser.pipe(web).pipe(browser);
    browser.on("error", () => web.destroy());
    web.on("error", () => browser.destroy());
  }).listen(8787, "0.0.0.0");
' >/dev/null
docker network connect "$network" "$proxy"
wait_for web curl --fail --silent --max-time 2 "$base_url/healthz"
wait_for frontend curl --fail --silent --max-time 2 "$base_url/"
node --input-type=module - "$base_url" <<'NODE'
try {
  const response = await fetch(new URL('/api/web/session', process.argv[2]), { redirect: 'error', signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw Error();
  const { authenticated, demoAvailable, demoSession } = await response.json();
  if (authenticated !== false || demoAvailable !== false || demoSession !== false) throw Error();
} catch {
  console.error('CI_EMPLOYEE_ENTRY_UNAVAILABLE');
  process.exitCode = 1;
}
NODE

if run_suite reference-images; then
  time_case reference-images env PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" node scripts/web-live-check.mjs \
    --base-url "$base_url" --mode ci --digest "$digest" --output "$output"
fi

if run_suite storage || run_suite viewer || run_suite production-core || run_suite assembly ||
  run_suite mobile-planner || run_suite assembly-offline; then
  docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid "$image" sh -ec '
    pero-b3d-export /tmp/reference-tumba.b3d < crates/b3d-export/fixtures/reference-tumba.json
    cat /tmp/reference-tumba.b3d
  ' > "$tmp/reference-tumba.b3d"
fi

browser_case storage cad-mobile-import cad-import --file "$tmp/reference-tumba.b3d" --parts 80 --width 430 --height 440
if run_suite b3d-import; then
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/expanded-tree.b3d" --expanded-tree
  browser_case b3d-import cad-b3d-expanded-tree cad-import \
    --file "$tmp/expanded-tree.b3d" --parts 1 --width 80 --height 140 --depth 18 \
    --b3d-group-chain b3d-200,b3d-201,b3d-202,b3d-203
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/native-mesh.b3d" --native-mesh
  browser_case b3d-import cad-b3d-native-mesh cad-import \
    --file "$tmp/native-mesh.b3d" --parts 1 --width 20 --height 100 --depth 60 \
    --b3d-preview-mesh --b3d-group-chain b3d-700
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/catalog-mesh.b3d" --catalog-mesh
  browser_case b3d-import cad-b3d-catalog-mesh cad-import \
    --file "$tmp/catalog-mesh.b3d" --parts 2 --width 220 --height 60 --depth 20 --b3d-catalog-mesh
fi

if run_suite b3d-details; then
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/edge-treatment.b3d" --edge-treatment
  browser_case b3d-details cad-b3d-edge-treatment cad-import \
    --file "$tmp/edge-treatment.b3d" --parts 1 --width 500 --height 300 --depth 18 --b3d-edge-treatment
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/signed-extrusion.b3d" --signed-extrusion
  browser_case b3d-details cad-b3d-extrusion cad-import \
    --file "$tmp/signed-extrusion.b3d" --parts 2 --width 60 --height 20 --depth 50 --b3d-extrusion
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/bend-reference.b3d" --bend-reference
  browser_case b3d-details cad-b3d-bend-reference cad-import \
    --file "$tmp/bend-reference.b3d" --parts 1 --width 100 --height 80 --depth 50 --b3d-bend-reference
  node scripts/acceptance/fixtures/workshop-b3d.mjs "$tmp/reference-curves.b3d" --reference-curves
  browser_case b3d-details cad-b3d-reference-curves cad-import \
    --file "$tmp/reference-curves.b3d" --parts 3 --width 140 --height 80 --depth 23 --b3d-reference-curves
fi

browser_case storage cad-resumable-upload cad-resumable-upload --file "$tmp/reference-tumba.b3d" --parts 80
browser_case mobile-planner cad-mobile-planner cad-room --layout --planner-review
browser_case mobile-planner cad-assembly-documents cad-assembly-documents \
  --check core --file "$tmp/reference-tumba.b3d"
browser_case storage cad-republish cad-review \
  --file "$tmp/reference-tumba.b3d" --republish --comments --part-name top --embed
browser_case assembly cad-assembler-session cad-assembler-session
browser_case assembly-offline cad-assignments cad-assignments \
  --file "$tmp/reference-tumba.b3d" --mail-container "$web" --pinned-labels --scan-labels \
  --offline-package --assembly-feedback --offline-retention --encoded-assembly
browser_case assembly cad-assembly-push cad-assignments \
  --file "$tmp/reference-tumba.b3d" --mail-container "$web" --assembly-push
browser_case storage cad-library-stages cad-library-stages --file "$tmp/reference-tumba.b3d"
browser_case viewer cad-texture-folder cad-texture-folder --file "$tmp/reference-tumba.b3d"
browser_case viewer cad-part-tree cad-part-tree --file "$tmp/reference-tumba.b3d"
browser_case viewer cad-view-tools cad-view-tools --file "$tmp/reference-tumba.b3d"
if run_suite measurements || run_suite production-core || run_suite viewer; then
  curl --fail --silent --show-error --retry 3 \
    "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/2017/dimension.skp" \
    --output "$tmp/measurements.skp"
  printf '%s  %s\n' 8d99f5af1fc7821cc1ea337a75a50285eec9cbe627d4bb6ac69f1a8abce9cd3e "$tmp/measurements.skp" | sha256sum --check
fi

browser_case measurements cad-measurements-skp cad-measurements --file "$tmp/measurements.skp"
if run_suite measurements; then
  curl --fail --silent --show-error --retry 3 \
    "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/2017/single-line.skp" \
    --output "$tmp/single-line.skp"
  curl --fail --silent --show-error --retry 3 \
    "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/2026/dimension-radius-arc.skp" \
    --output "$tmp/dimension-radius-arc.skp"
  for version in 2017 2026; do
    curl --fail --silent --show-error --retry 3 \
      "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/$version/section-plane.skp" \
      --output "$tmp/section-$version.skp"
  done
  printf '%s  %s\n' \
    13b70723c884303c2234bd0fb95a69f79ed0d6160057c3fe6325684ca42d598b "$tmp/single-line.skp" \
    81c29492740aeca233563fde9354312ac5ba83fb1a77cc5ff42eab99c7362c94 "$tmp/dimension-radius-arc.skp" \
    4b65f7a3fb70630111c8be553e5fcba9eb9332415b89974ee66a4e4bbd6973e7 "$tmp/section-2017.skp" \
    495a4a53dc05b0defaaa18464f0e4ee45956ac907b16910a76ad5e324d1f866c "$tmp/section-2026.skp" | sha256sum --check
fi

browser_case measurements cad-skp-single-line cad-measurements --file "$tmp/single-line.skp" --skp-lines single
browser_case measurements cad-skp-radius cad-measurements --file "$tmp/dimension-radius-arc.skp" --skp-lines radius
browser_case measurements cad-skp-section-2017 cad-skp-section --file "$tmp/section-2017.skp" --version 2017
browser_case measurements cad-skp-section-2026 cad-skp-section --file "$tmp/section-2026.skp" --version 2026
if run_suite skp-import; then
  for version in 2017 2026; do
    curl --fail --silent --show-error --retry 3 \
      "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/$version/image.skp" \
      --output "$tmp/image-$version.skp"
  done
  printf '%s  %s\n' \
    5e16c30ecfa07682551ec831a05498c522de0447587d843b8d0c6d00a55752ce "$tmp/image-2017.skp" \
    4aae0aab5322f0a6045ccc956a994b239d2d95905cf0a07d4189150370fa752e "$tmp/image-2026.skp" | sha256sum --check
  skp_image_texture_sha=b2a0a012ccd0f97217ead4a966388f5422fad3d4399222952c64839a661965b4
  browser_case skp-import cad-skp-image-2017 cad-import --file "$tmp/image-2017.skp" \
    --parts 1 --width 1000 --height 0 --depth 1000 --skp-image-texture-sha "$skp_image_texture_sha"
  browser_case skp-import cad-skp-image-2026 cad-import --file "$tmp/image-2026.skp" \
    --parts 1 --width 1000 --height 0 --depth 1000 --skp-image-texture-sha "$skp_image_texture_sha"
  for fixture in '2017 attributes' '2017 house' '2026 house'; do
    read -r version name <<< "$fixture"
    curl --fail --silent --show-error --retry 3 \
      "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/$version/$name.skp" \
      --output "$tmp/$name-$version.skp"
  done
  attributes_2017_sha=1de8005136e34bc45fded50af5f977a3be6340920dc8a2699f8ac732461e6558
  house_2017_sha=9cd2689df7c1bf0d1ce0d496e4e83c9367abab6d8ff3e21dc9bb8162e982dd30
  house_2026_sha=f32845d84f38769b275f295afc37abd814eaf0a1f6481b31c8d5035b3f8b3623
  printf '%s  %s\n' \
    "$attributes_2017_sha" "$tmp/attributes-2017.skp" \
    "$house_2017_sha" "$tmp/house-2017.skp" \
    "$house_2026_sha" "$tmp/house-2026.skp" | sha256sum --check
  browser_case skp-import cad-skp-attributes-2017 cad-import --file "$tmp/attributes-2017.skp" \
    --parts 197 --width 609.6 --height 601.6625 --depth 47.66625 --sha256 "$attributes_2017_sha"
  browser_case skp-import cad-skp-house-2017 cad-import --file "$tmp/house-2017.skp" \
    --parts 64 --width 9144.002 --height 2540 --depth 9182.100 --sha256 "$house_2017_sha"
  browser_case skp-import cad-skp-house-2026 cad-import --file "$tmp/house-2026.skp" \
    --parts 64 --width 9144.002 --height 2540 --depth 9182.100 --sha256 "$house_2026_sha"
fi
if run_suite skp-scenes-2017 || run_suite skp-scenes-2026; then
  for version in 2017 2026; do
    run_suite "skp-scenes-$version" || continue
    for kind in annotation-order feature-pack house-plus; do
      curl --fail --silent --show-error --retry 3 \
        "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/$version/$kind.skp" \
        --output "$tmp/$kind-$version.skp"
    done
  done
  section_style=(--skp-section-line-color '#000000' --skp-section-line-width-px 3)
  annotation_order_scene=(--parts 201 --width 11222.98002243042 --height 1601.662516593933 --depth 10261.355728842318
    --skp-section-normal=0,0,-1 --skp-section-constant-mm 0)
  feature_pack_scene=(--parts 200 --width 5508.231163024902 --height 1601.662516593933 --depth 2885.5791995301843
    --skp-section-normal=0,0,-1 --skp-section-constant-mm 0)
  house_plus_scene=(--parts 65 --width 10997.475385665894 --height 2539.9999618530273 --depth 9182.100521666101
    --skp-section-normal=0,-1,0 --skp-section-constant-mm 1566.8625)
  browser_case skp-scenes-2017 cad-skp-annotation-order-2017 cad-import --file "$tmp/annotation-order-2017.skp" \
    --sha256 f0fc0fdde87447cd39463288df30be4e448d59871d2860aa4d5106e6d0ea7c1d "${annotation_order_scene[@]}" "${section_style[@]}"
  browser_case skp-scenes-2017 cad-skp-feature-pack-2017 cad-import --file "$tmp/feature-pack-2017.skp" \
    --sha256 533ed59f7a3fc65bbf6f3d5ffa0460117a3a66e5aa835dc1f8c3efb46a02b5f8 "${feature_pack_scene[@]}" "${section_style[@]}"
  browser_case skp-scenes-2017 cad-skp-house-plus-2017 cad-import --file "$tmp/house-plus-2017.skp" \
    --sha256 b14470dd8b5b64ba0b0c21a3a7c11d22670f98c49442781854d67846d6402287 "${house_plus_scene[@]}" "${section_style[@]}"
  browser_case skp-scenes-2026 cad-skp-annotation-order-2026 cad-import --file "$tmp/annotation-order-2026.skp" \
    --sha256 c80e6efcf0f8128c34c797bcec75256f4861e76de55fe46a4dc805d1996f802b "${annotation_order_scene[@]}" "${section_style[@]}"
  browser_case skp-scenes-2026 cad-skp-feature-pack-2026 cad-import --file "$tmp/feature-pack-2026.skp" \
    --sha256 853bd03fc4050e0175e903ffd95ad7724d61f3c3bb27f6facfab8c308af503ec "${feature_pack_scene[@]}" "${section_style[@]}"
  browser_case skp-scenes-2026 cad-skp-house-plus-2026 cad-import --file "$tmp/house-plus-2026.skp" \
    --sha256 8be43d065d04caf898469264b9cb2c50aed154bb27e7235bdd0471d5cd4acbb1 "${house_plus_scene[@]}" "${section_style[@]}"
fi
if run_suite skp-projective || run_suite skp-usdz; then
  for version in 2017 2026; do
    mkdir -p "$skp_corpus/$version"
    for kind in pin-one pin-fixed-distort; do
      curl --fail --silent --show-error --retry 3 \
        "https://raw.githubusercontent.com/hew3d/skpwright/e6adc79705e3e4f16218260778ccb7d837f4df06/corpus/$version/$kind.skp" \
        --output "$skp_corpus/$version/$kind.skp"
    done
  done
  printf '%s  %s\n' \
    b4f605b33422d65c3c19cf481a8c77fde142c5a51a86ae38e9cfc392b62b62c6 "$skp_corpus/2017/pin-one.skp" \
    c5beabd473d2c00d652ebadc21197cc6b915ac38694923beb155e6ee7be14605 "$skp_corpus/2017/pin-fixed-distort.skp" \
    4e0d9746784057c43ceecb060da7d9e7238fc949ed9058e49f2c0f8b371a4e09 "$skp_corpus/2026/pin-one.skp" \
    6bf2a8940b0ec3fa2020c21c43421d086724fed63f5f1704941737965426679b "$skp_corpus/2026/pin-fixed-distort.skp" | sha256sum --check
fi
browser_case skp-projective cad-skp-pin-one-2017 cad-skp-projective \
  --file "$skp_corpus/2017/pin-one.skp" --version 2017 --kind pin-one
browser_case skp-projective cad-skp-pin-fixed-distort-2017 cad-skp-projective \
  --file "$skp_corpus/2017/pin-fixed-distort.skp" --version 2017 --kind pin-fixed-distort
browser_case skp-projective cad-skp-pin-one-2026 cad-skp-projective \
  --file "$skp_corpus/2026/pin-one.skp" --version 2026 --kind pin-one
browser_case skp-projective cad-skp-pin-fixed-distort-2026 cad-skp-projective \
  --file "$skp_corpus/2026/pin-fixed-distort.skp" --version 2026 --kind pin-fixed-distort
browser_case skp-usdz cad-skp-quick-look cad-skp-quick-look --corpus "$skp_corpus"
if run_suite measurements || run_suite production-core; then
  docker run --rm --pull never --network none --read-only --tmpfs /tmp:rw,nosuid -i "$image" sh -ec '
    pero-b3d-export /tmp/measurements.b3d
    cat /tmp/measurements.b3d
  ' > "$tmp/measurements.b3d" <<'JSON'
{
  "units": "mm",
  "name": "Контрольный куб БАЗИС",
  "modules": [{"id":"test","name":"Куб"}],
  "materials": [{"id":"board","name":"Контрольный материал","color":"#b9b6b1","kind":"board","thickness":1000,"unit":"м²"}],
  "bounds": {"min":[0,0,0],"max":[1000,1000,1000]},
  "panels": [{"id":"panel","moduleId":"test","name":"Контрольная деталь","materialId":"board","role":"loose","plane":"xy",
    "min":[0,0,0],"max":[1000,1000,1000],"edges":[],"holes":[]}],
  "solids": []
}
JSON
fi

browser_case measurements cad-measurements-b3d cad-measurements --file "$tmp/measurements.b3d"
browser_case measurements cad-authored-dimensions-b3d cad-measurements --b3d-authored --width 320
browser_case production-core cad-production-sheet cad-production-sheet \
  --file "$tmp/measurements.b3d" --next-file "$tmp/reference-tumba.b3d" --preview-file "$tmp/measurements.skp" \
  --skp-production-file crates/skp-import/tests/fixtures/ocl-board-2017.skp
if run_suite production-core; then
  docker run --rm --pull never --network none --read-only --tmpfs /tmp:rw,nosuid -i "$image" sh -ec '
    pero-b3d-export /tmp/production-checks.b3d
    cat /tmp/production-checks.b3d
  ' > "$tmp/production-checks.b3d" <<'JSON'
{
  "units": "mm",
  "name": "Проверка пересечений",
  "modules": [{"id":"m","name":"Модуль"}],
  "materials": [{"id":"board","name":"Контрольная плита","color":"#b5a997","kind":"board","thickness":18,"unit":"м²"}],
  "bounds": {"min":[0,0,0],"max":[300,100,18]},
  "panels": [
    {"id":"left","moduleId":"m","name":"Левая контрольная панель","materialId":"board","role":"loose","plane":"xy",
      "min":[0,0,0],"max":[100,100,18],"edges":[],"holes":[]},
    {"id":"right","moduleId":"m","name":"Правая контрольная панель","materialId":"board","role":"loose","plane":"xy",
      "min":[80,0,0],"max":[200,100,18],"edges":[],"holes":[]},
    {"id":"copy","moduleId":"m","name":"Копия контрольной панели","materialId":"board","role":"loose","plane":"xy",
      "min":[0,0,0],"max":[100,100,18],"edges":[],"holes":[]},
    {"id":"touching","moduleId":"m","name":"Соседняя контрольная панель","materialId":"board","role":"loose","plane":"xy",
      "min":[200,0,0],"max":[300,100,18],"edges":[],"holes":[]}
  ]
}
JSON
fi

browser_case production-core cad-production-checks cad-production-checks --file "$tmp/production-checks.b3d"
if run_suite production-core; then
  docker run --rm --pull never --network none --read-only --tmpfs /tmp:rw,nosuid -i "$image" sh -ec '
    pero-b3d-export /tmp/part-drawing.b3d
    cat /tmp/part-drawing.b3d
  ' < scripts/acceptance/fixtures/part-drawing.json > "$tmp/part-drawing.b3d"
fi

browser_case production-core cad-part-drawings cad-part-drawings --file "$tmp/part-drawing.b3d"
if run_suite assembly-documents; then
  node --input-type=module - "$tmp/assembly-large.b3d" <<'NODE'
import { writeFile } from 'node:fs/promises';
import { makeWorkshopB3dFixture } from './scripts/acceptance/fixtures/workshop-b3d.mjs';
await writeFile(process.argv[2], makeWorkshopB3dFixture({ panels: 75, references: 0, omittedCuts: 0 }), { flag: 'wx' });
NODE
fi

browser_case assembly-documents cad-assembly-document-volumes cad-assembly-documents \
  --check volumes --large-file "$tmp/assembly-large.b3d"
browser_case b3d-import cad-workshop-b3d cad-workshop-b3d
browser_case production-core cad-cutting cad-cutting
browser_case labels cad-labels cad-labels
browser_case labels cad-label-scan cad-label-scan
browser_case production-core cad-approval-sketch cad-approval-sketch --file-import "$tmp/measurements.skp"
browser_case viewer cad-ar-b3d cad-ar --file "$tmp/reference-tumba.b3d" --expect-module
browser_case viewer cad-ar-skp cad-ar --file "$tmp/measurements.skp"
browser_case viewer cad-pwa cad-pwa
browser_case viewer cad-mobile-chrome cad-mobile-chrome

run_suite storage || exit 0
storage_started="$SECONDS"
printf 'Browser case cad-objects-recreate started\n' >&2

imported_revision="$(node --input-type=module - "$output/cad-mobile-import.json" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { project, revision, sourceSha256, status } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(status, 'passed');
for (const id of [project, revision]) assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
assert.match(sourceSha256, /^[0-9a-f]{64}$/);
console.log(project, revision, sourceSha256);
NODE
)"
read -r project_id revision_id expected_source <<< "$imported_revision"
object_refs="$(docker exec -i "$postgres" psql -X -v ON_ERROR_STOP=1 -At -F ' ' -U pero_ci -d pero_ci \
  -v project="$project_id" -v revision="$revision_id" <<'SQL'
SELECT j.source_object_sha256, r.scene_object_sha256, r.glb_object_sha256
FROM cad_revisions r JOIN cad_import_jobs j ON j.id=r.import_job_id AND j.project_id=r.project_id
WHERE r.id=:'revision' AND r.project_id=:'project' AND j.source IS NULL AND r.scene IS NULL AND r.glb IS NULL;
SQL
)"
read -r source_ref scene_ref glb_ref <<< "$object_refs"
if [[ "$source_ref" != "$expected_source" || ! "$scene_ref" =~ ^[0-9a-f]{64}$ || ! "$glb_ref" =~ ^[0-9a-f]{64}$ ]]; then
  echo 'Missing CAD object references for the imported revision' >&2
  exit 1
fi

check_object_files() {
  if ! docker exec "$web" sh -ec '
    root="$1"
    shift
    test "$(stat -c "%u:%g:%a" "$root")" = 1000:1000:700
    for digest; do
      file="$root/$digest"
      test -f "$file" && test ! -L "$file"
      test "$(stat -c "%u:%g:%a" "$file")" = 1000:1000:600
      test "$(sha256sum -- "$file" | cut -d " " -f 1)" = "$digest"
    done
  ' sh "$object_root" "$source_ref" "$scene_ref" "$glb_ref"; then
    echo 'CAD object files or private volume permissions failed verification' >&2
    return 1
  fi
}

read_owner_revision() {
  node --input-type=module - "$base_url" "$tmp/invite" "$project_id" "$revision_id" "$source_ref" "$glb_ref" <<'NODE'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [base, inviteFile, project, revision, sourceRef, glbRef] = process.argv.slice(2);
const get = (path, init) => fetch(new URL(path, base), { redirect: 'error', signal: AbortSignal.timeout(10_000), ...init });
const session = await get('/api/web/session', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: readFileSync(inviteFile, 'utf8').trim() }),
});
assert.equal(session.status, 200, 'Вход владельца для проверки хранилища');
const cookie = session.headers.getSetCookie().find(value => value.startsWith('pero_web_session='))?.split(';', 1)[0];
assert.ok(cookie, 'Получена сессия владельца');
const assets = {};
for (const asset of ['source', 'scene', 'glb']) {
  const response = await get(`/api/web/cad/projects/${project}/revisions/${revision}/${asset}`, { headers: { cookie } });
  assert.equal(response.status, 200, `Владелец читает ${asset}`);
  assets[asset] = createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
}
assert.equal(assets.source, sourceRef, 'Побайтовый исходник');
assert.equal(assets.glb, glbRef, 'Побайтовый GLB');
console.log(JSON.stringify({ project, revision, assets }));
NODE
}

initial_container="$(docker inspect --format '{{.Id}}' "$web")"
check_object_files
initial_assets="$(read_owner_revision)"
docker rm -f "$web" >/dev/null
start_web
new_container="$(docker inspect --format '{{.Id}}' "$web")"
check_object_files
new_assets="$(read_owner_revision)"
if [[ "$initial_container" == "$new_container" || "$initial_assets" != "$new_assets" ]]; then
  echo 'CAD objects did not survive a fresh web container mount' >&2
  exit 1
fi
node --input-type=module - "$initial_container" "$new_container" "$new_assets" "$scene_ref" > "$output/cad-objects-recreate.json" <<'NODE'
const [previousContainer, currentContainer, proof, sceneObjectSha256] = process.argv.slice(2);
console.log(JSON.stringify({ previousContainer, currentContainer, ...JSON.parse(proof), sceneObjectSha256 }));
NODE
