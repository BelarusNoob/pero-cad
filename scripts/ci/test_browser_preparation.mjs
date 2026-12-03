import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);
const runner = fileURLToPath(new URL('./prepare-web-browser.sh', import.meta.url)).replaceAll('\\', '/');

async function prepare(t, suite = 'viewer', { missingImage = false, missingBrowser = false } = {}) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'pero-prepare-browser-'));
  assert.equal(dirname(directory), temp);
  t.after(() => rm(directory, { force: true, recursive: true }));
  await mkdir(join(directory, 'scripts', 'ci'), { recursive: true });
  await writeFile(join(directory, 'scripts', 'ci', 'setup-web-browser.sh'), [
    'set -euo pipefail', '[[ ! -v GH_TOKEN ]]', 'printf "%s" "$1" > browser.started',
    'for attempt in {1..30}; do',
    '  if [[ -f image.started ]]; then exit "$TEST_BROWSER_STATUS"; fi',
    '  sleep 0.05', 'done', 'exit 9',
  ].join('\n') + '\n');
  await writeFile(join(directory, 'scripts', 'ci', 'registry.mjs'), [
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
    "if (process.env.GH_TOKEN !== 'test-token') process.exit(8);",
    "writeFileSync('image.started', process.argv[2]);",
    "for (let attempt = 0; attempt < 30 && !existsSync('browser.started') && process.env.TEST_SUITE !== 'runtime'; attempt++)",
    "  await new Promise(resolve => setTimeout(resolve, 50));",
    "if (!existsSync('browser.started') && process.env.TEST_SUITE !== 'runtime') process.exit(9);",
    "if (process.env.TEST_IMAGE_STATUS !== '0') process.exit(Number(process.env.TEST_IMAGE_STATUS));",
    "appendFileSync('output', 'image=ghcr.io/test@sha256:digest\\n');",
  ].join('\n') + '\n');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-ce', [
    'docker() {',
    '  case "$1" in',
    '    login) [[ "$(cat)" == test-token ]];;',
    '    logout) printf "%s" ghcr.io > logged.out;;',
    '    *) return 8;;',
    '  esac',
    '}',
    'export -f docker',
    'bash "$1" "$2"',
  ].join('\n'), 'runner', runner, suite], {
    cwd: directory, encoding: 'utf8', timeout: 7_000,
    env: { ...process.env, RUNNER_TEMP: directory.replaceAll('\\', '/'), GH_TOKEN: 'test-token',
      CHANNEL: 'staging', GITHUB_SHA: 'a'.repeat(40), GITHUB_ACTOR: 'tester',
      BUILT_WEB_DIGEST: 'sha256:' + 'b'.repeat(64), WEB_STAGE_TAG: 'candidate', TEST_SUITE: suite,
      TEST_IMAGE_STATUS: missingImage ? '43' : '0', TEST_BROWSER_STATUS: missingBrowser ? '44' : '0' },
  });
  assert.ifError(result.error);
  const marker = name => readFile(join(directory, name), 'utf8');
  return { result, marker };
}

test('запускает подготовку браузера и передачу образа одновременно', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await marker('browser.started'), 'viewer');
  assert.equal(await marker('image.started'), 'pull-web');
  assert.equal(await marker('logged.out'), 'ghcr.io');
  assert.match(await marker('output'), /^image=ghcr\.io/u);
});

test('прерывает приёмку после ошибки любой подготовки и закрывает доступ к GHCR', { skip: !bash }, async t => {
  for (const [options, code] of [[{ missingImage: true }, 43], [{ missingBrowser: true }, 44]]) {
    const { result, marker } = await prepare(t, 'assembly', options);
    assert.equal(result.status, code, result.stderr);
    assert.equal(await marker('browser.started'), 'assembly');
    assert.equal(await marker('logged.out'), 'ghcr.io');
  }
});

test('для проверки runtime получает только образ', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t, 'runtime');
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(marker('browser.started'), { code: 'ENOENT' });
  assert.match(await marker('output'), /^image=ghcr\.io/u);
});
