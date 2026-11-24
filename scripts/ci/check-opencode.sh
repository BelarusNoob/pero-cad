#!/usr/bin/env bash
set -euo pipefail

image="$1"
expected="$(node -p "require('./infra/opencode/package.json').dependencies['opencode-ai']")"
actual="$(docker run --rm --pull never --network none "$image" opencode --version)"
if [[ "$actual" != "$expected" ]]; then
  echo "OpenCode runtime reported '$actual', expected '$expected'." >&2
  exit 1
fi

container="$(docker run -d --pull never --network none "$image")"
cleanup() {
  local status=$?
  if (( status != 0 )); then
    docker logs --tail 80 "$container" >&2 || true
  fi
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
for attempt in {1..30}; do
  if docker exec "$container" node -e \
    "fetch('http://127.0.0.1:4096/global/health',{signal:AbortSignal.timeout(1500)}).then(r=>{if(!r.ok)process.exit(1)})" \
    >/dev/null 2>&1; then
    exit 0
  fi
  sleep 1
done
echo "The locked OpenCode sidecar did not start." >&2
exit 1
