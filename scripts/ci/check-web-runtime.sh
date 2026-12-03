#!/usr/bin/env bash
set -euo pipefail

image="$1"
PERO_CAD_RUNTIME_IMAGE="$image" node --test scripts/ci/test_no_python.mjs scripts/ci/test_web_image_assets.mjs
docker run --rm --pull never --network none --read-only --tmpfs /tmp:rw,nosuid -e TSX_DISABLE_CACHE=1 \
  "$image" node --import tsx --test scripts/acceptance/visible-feature-proof.test.mjs scripts/acceptance/verify-*.test.mjs
