#!/usr/bin/env bash
set -euo pipefail

suite="$1"
npm ci --no-audit --no-fund --prefix scripts/acceptance/browser
if [[ "$suite" == all || "$suite" == ai-planner ]]; then
  node --test scripts/acceptance/acceptance.test.mjs scripts/acceptance/fake-provider.test.mjs scripts/acceptance/reference-evidence.test.mjs
  node --test scripts/acceptance/browser/package-preflight.test.mjs scripts/ci/test_browser_image_transport.mjs \
    scripts/ci/test_web_acceptance_suites.mjs scripts/ci/test_browser_preparation.mjs
fi

browser_options=(--with-deps)
# Сценарий push использует полную сборку Chromium, остальным хватает headless shell.
if [[ "$suite" != all && "$suite" != assembly ]]; then
  browser_options+=(--only-shell)
fi
for attempt in 1 2 3; do
  if npm exec --prefix scripts/acceptance/browser -- playwright install "${browser_options[@]}" chromium; then
    exit 0
  fi
  if [[ "$attempt" == 3 ]]; then
    exit 1
  fi
  sleep "$((10 * attempt))"
done
