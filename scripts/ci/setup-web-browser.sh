#!/usr/bin/env bash
set -euo pipefail

suite="$1"
npm ci --no-audit --no-fund --prefix scripts/acceptance/browser
if [[ "$suite" == all || "$suite" == ai-planner || "$suite" == reference-images ]]; then
  node --test scripts/acceptance/acceptance.test.mjs scripts/acceptance/fake-provider.test.mjs scripts/acceptance/reference-evidence.test.mjs
  node --test scripts/acceptance/browser/package-preflight.test.mjs scripts/ci/test_browser_image_transport.mjs \
    scripts/ci/test_web_acceptance_suites.mjs scripts/ci/test_browser_preparation.mjs scripts/ci/test_web_browser_setup.mjs
fi

browser_options=()
full_chromium=1
# Сценарий push использует полную сборку Chromium, остальным хватает headless shell.
if [[ "$suite" != all && "$suite" != assembly ]]; then
  browser_options+=(--only-shell)
  full_chromium=0
fi
for attempt in 1 2 3; do
  if npm exec --prefix scripts/acceptance/browser -- playwright install "${browser_options[@]}" chromium; then
    break
  fi
  if [[ "$attempt" == 3 ]]; then
    exit 1
  fi
  sleep "$((10 * attempt))"
done

probe_chromium() (
  cd scripts/acceptance/browser || exit 1
  node --input-type=module - "$full_chromium" <<'NODE'
import { chromium } from 'playwright';

const channels = process.argv[2] === '1' ? [undefined, 'chromium'] : [undefined];
for (const channel of channels) {
  const browser = await chromium.launch({ headless: true, channel });
  try {
    await browser.newPage();
    console.log(`Playwright ${channel ? 'Chromium' : 'Chromium Headless Shell'} ${browser.version()} готов`);
  } finally {
    await browser.close();
  }
}
NODE
)

if ! probe_chromium; then
  echo 'Chromium не запустился. Устанавливаем системные зависимости.' >&2
  npm exec --prefix scripts/acceptance/browser -- playwright install-deps chromium
  probe_chromium
fi
