#!/usr/bin/env bash
set -euo pipefail

image="$1"
digest="$2"
output="$3"
port="${PERO_CI_HTTP_PORT:-8787}"
tmp="$(mktemp -d)"
prefix="pero-acceptance-$RANDOM-$BASHPID"
network="$prefix-network"
ingress="$prefix-ingress"
postgres="$prefix-postgres"
provider="$prefix-fake-provider"
web="$prefix-web"
proxy="$prefix-proxy"

mkdir -p "$output"
cleanup() {
  local status=$?
  if (( status != 0 )); then
    for component in "$postgres" "$provider" "$web" "$proxy"; do
      docker logs --tail 120 "$component" 2>&1 | head -c 65536 > "$output/${component##*-}.log" || true
    done
  fi
  docker rm -fv "$proxy" "$web" "$provider" "$postgres" >/dev/null 2>&1 || true
  docker network rm "$network" "$ingress" >/dev/null 2>&1 || true
  rm -f "$tmp/invite" "$tmp/reference-tumba.b3d"
  rmdir "$tmp"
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
chmod 700 "$tmp"
printf '%s\n' "$invite" > "$tmp/invite"
docker network create --internal "$network" >/dev/null
docker network create "$ingress" >/dev/null
docker run -d --name "$postgres" --network "$network" --network-alias postgres \
  -e POSTGRES_DB=pero_ci -e POSTGRES_USER=pero_ci -e POSTGRES_PASSWORD=isolated-ci \
  postgres:16-alpine >/dev/null
wait_for postgres docker exec "$postgres" pg_isready -h 127.0.0.1 -U pero_ci -d pero_ci

docker run -d --pull never --no-healthcheck --name "$provider" --network "$network" --network-alias fake-provider \
  "$image" node scripts/acceptance/fake-provider.mjs --host 0.0.0.0 --port 8909 >/dev/null
wait_for fake-provider docker exec "$provider" node -e \
  "fetch('http://127.0.0.1:8909/healthz').then(r=>r.json()).then(data=>{if(data.ok!==true||data.protocol!==2)process.exit(1)})"

base_url="http://127.0.0.1:$port"
docker run -d --pull never --name "$web" --network "$network" --network-alias web \
  -e POSTGRES_HOST=postgres -e POSTGRES_PORT=5432 -e POSTGRES_USER=pero_ci \
  -e POSTGRES_DB=pero_ci -e POSTGRES_PASSWORD=isolated-ci \
  -e API_HOST=0.0.0.0 -e API_PORT=8787 -e PUBLIC_API_URL="$base_url" \
  -e BAZIS_WEB_SESSION_SECURE=0 -e BAZIS_WEB_INVITES="ci:$invite" -e WEB_DEMO_ENABLED=0 \
  -e BAZIS_WEB_SYSADMIN_HANDLES=ci \
  -e BAZIS_WEB_MAIL_FROM='PERO CAD <cad@example.test>' -e BAZIS_WEB_MAIL_API_KEY="$mail_key" \
  -e BAZIS_WEB_MAIL_ENDPOINT=http://127.0.0.1:5539/emails \
  -e PERO_OPENCODE_PROTOCOL=2 -e PERO_OPENCODE_URL=http://fake-provider:8909 "$image" >/dev/null
wait_for web docker exec "$web" node -e \
  "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)})"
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

PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" node scripts/web-live-check.mjs \
  --base-url "$base_url" --mode ci --digest "$digest" --output "$output"

docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid "$image" sh -ec '
  pero-b3d-export /tmp/reference-tumba.b3d < crates/b3d-export/fixtures/reference-tumba.json
  cat /tmp/reference-tumba.b3d
' > "$tmp/reference-tumba.b3d"
PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" node scripts/acceptance/browser/cad-import.mjs \
  --base-url "$base_url" --file "$tmp/reference-tumba.b3d" --parts 80 --width 430 --height 440 \
  > "$output/cad-mobile-import.json"
PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" node scripts/acceptance/browser/cad-room.mjs \
  --base-url "$base_url" --layout --planner-review > "$output/cad-mobile-planner.json"
PERO_ACCEPTANCE_INVITE_FILE="$tmp/invite" node scripts/acceptance/browser/cad-review.mjs \
  --base-url "$base_url" --file "$tmp/reference-tumba.b3d" --republish --comments --part-name top --embed \
  > "$output/cad-republish.json"
node scripts/acceptance/browser/cad-assembler-session.mjs \
  --base-url "$base_url" > "$output/cad-assembler-session.json"
node scripts/acceptance/browser/cad-assignments.mjs --base-url "$base_url" \
  --file "$tmp/reference-tumba.b3d" --mail-container "$web" > "$output/cad-assignments.json"
