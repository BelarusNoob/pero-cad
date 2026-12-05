import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);
const runner = fileURLToPath(new URL('./prepare-web-browser.sh', import.meta.url)).replaceAll('\\', '/');

async function prepare(t, suite = 'viewer', {
  missingImage = false, missingBrowser = false, missingPostgres = false, postgresCached = false, archiveHash,
} = {}) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'pero-prepare-browser-'));
  assert.equal(dirname(directory), temp);
  t.after(() => rm(directory, { force: true, recursive: true }));
  const archive = archiveHash && join(directory, 'web archive.oci.tar').replaceAll('\\', '/');
  const archiveBytes = Buffer.from([0, 24, 111, 251, 0, 13, 10, 12]);
  const verifiedHash = createHash('sha256').update(archiveBytes).digest('hex');
  const hash = archiveHash === 'mismatch' ? '0'.repeat(64) : archiveHash === 'prefixed' ? 'sha256:' + verifiedHash : verifiedHash;
  if (archive) await writeFile(archive, archiveBytes);
  await mkdir(join(directory, 'scripts', 'ci'), { recursive: true });
  await writeFile(join(directory, 'scripts', 'ci', 'setup-web-browser.sh'), [
    'set -euo pipefail', '[[ ! -v GH_TOKEN ]]', 'printf "%s" "$1" > browser.started',
    'await_preparations', 'printf "%s" "$1" > browser.finished', 'exit "$TEST_BROWSER_STATUS"',
  ].join('\n') + '\n');
  await writeFile(join(directory, 'scripts', 'ci', 'registry.mjs'), [
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
    "const { GH_TOKEN, GITHUB_SHA, CHANNEL, WEB_STAGE_TAG, BUILT_WEB_DIGEST, TEST_ARCHIVE } = process.env;",
    "const args = process.argv.slice(2);",
    "writeFileSync('image.started', args[0]);",
    "const expected = TEST_ARCHIVE ? ['load', TEST_ARCHIVE, 'pero-cad-web:ci', GITHUB_SHA] :",
    "  ['pull-web', GITHUB_SHA, '--channel', CHANNEL, '--web-stage', WEB_STAGE_TAG, '--digest', BUILT_WEB_DIGEST];",
    "if (JSON.stringify(args) !== JSON.stringify(expected) || GH_TOKEN !== (TEST_ARCHIVE ? undefined : 'test-token')) process.exit(8);",
    "const ready = () => existsSync('browser.started') && existsSync('postgres.started');",
    "if (process.env.TEST_REQUIRE_PARALLEL === '1') {",
    "  for (let attempt = 0; attempt < 30 && !ready(); attempt++) await new Promise(resolve => setTimeout(resolve, 50));",
    "  if (!ready()) { console.error('Chromium and PostgreSQL did not reach the barrier'); process.exit(9); }",
    "}",
    "if (process.env.TEST_IMAGE_STATUS !== '0') process.exit(Number(process.env.TEST_IMAGE_STATUS));",
    "appendFileSync('output', TEST_ARCHIVE ? 'digest=' + BUILT_WEB_DIGEST + '\\n' : 'image=ghcr.io/test@' + BUILT_WEB_DIGEST + '\\n');",
  ].join('\n') + '\n');
  const env = { ...process.env, RUNNER_TEMP: directory.replaceAll('\\', '/'), GH_TOKEN: 'test-token',
    CHANNEL: 'staging', GITHUB_SHA: 'a'.repeat(40), GITHUB_ACTOR: 'tester',
    BUILT_WEB_DIGEST: 'sha256:' + 'b'.repeat(64), WEB_STAGE_TAG: 'candidate',
    TEST_REQUIRE_PARALLEL: suite !== 'runtime' && (!archive || archiveHash === 'valid') &&
      !missingImage && !missingBrowser && !missingPostgres ? '1' : '0',
    TEST_ARCHIVE: archive ?? '', TEST_IMAGE_STATUS: missingImage ? '43' : '0', TEST_BROWSER_STATUS: missingBrowser ? '44' : '0',
    TEST_POSTGRES_STATUS: missingPostgres ? '45' : '0', TEST_POSTGRES_CACHE: postgresCached ? '1' : '0' };
  if (archive) delete env.GH_TOKEN;
  const result = spawnSync(bash, ['--noprofile', '--norc', '-ce', [
    'await_preparations() {',
    '  [[ "$TEST_REQUIRE_PARALLEL" == 1 ]] || return 0',
    '  for attempt in {1..30}; do',
    '    if [[ -f image.started && -f browser.started && -f postgres.started ]]; then return 0; fi',
    '    sleep 0.05',
    '  done',
    '  echo "OCI, Chromium and PostgreSQL did not reach the barrier" >&2',
    '  return 9',
    '}',
    'docker() {',
    '  case "$1" in',
    '    login) [[ -z "$TEST_ARCHIVE" && "$(cat)" == test-token ]];;',
    '    logout) printf "%s" ghcr.io > logged.out;;',
    '    image)',
    '      [[ "$*" == "image inspect postgres:16-alpine" && ! -v GH_TOKEN ]] || return 8',
    '      printf "%s" "$3" > postgres.started',
    '      await_preparations || return "$?"',
    '      [[ "$TEST_POSTGRES_CACHE" == 1 ]] ;;',
    '    pull)',
    '      [[ "$*" == "pull postgres:16-alpine" && ! -v GH_TOKEN ]] || return 8',
    '      printf "%s" "$2" > postgres.pulled',
    '      return "$TEST_POSTGRES_STATUS";;',
    '    *) return 8;;',
    '  esac',
    '}',
    'export -f docker await_preparations',
    'bash "$@"',
  ].join('\n'), 'runner', runner, suite, ...(archive ? ['--archive', archive, hash] : [])], {
    cwd: directory, encoding: 'utf8', timeout: 7_000, env,
  });
  assert.ifError(result.error);
  const marker = name => readFile(join(directory, name), 'utf8');
  return { result, marker };
}

test('запускает PostgreSQL, Chromium и проверку web OCI одновременно', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await marker('browser.finished'), 'viewer');
  assert.equal(await marker('image.started'), 'pull-web');
  assert.equal(await marker('postgres.pulled'), 'postgres:16-alpine');
  assert.equal(await marker('logged.out'), 'ghcr.io');
  assert.equal(await marker('output'), 'image=ghcr.io/test@sha256:' + 'b'.repeat(64) + '\n');
});

test('переиспользует сохранённый PostgreSQL без повторного pull', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t, 'viewer', { postgresCached: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await marker('postgres.started'), 'postgres:16-alpine');
  await assert.rejects(marker('postgres.pulled'), { code: 'ENOENT' });
});

test('прерывает приёмку после ошибки любой подготовки и закрывает доступ к GHCR', { skip: !bash }, async t => {
  for (const [options, code] of [[{ missingImage: true }, 43], [{ missingBrowser: true }, 44], [{ missingPostgres: true }, 45]]) {
    const { result, marker } = await prepare(t, 'assembly', options);
    assert.equal(result.status, code, result.stderr);
    assert.equal(await marker('browser.finished'), 'assembly');
    assert.equal(await marker('logged.out'), 'ghcr.io');
  }
});

test('для проверки runtime получает только образ', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t, 'runtime');
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(marker('browser.started'), { code: 'ENOENT' });
  await assert.rejects(marker('postgres.started'), { code: 'ENOENT' });
  await assert.rejects(marker('postgres.pulled'), { code: 'ENOENT' });
  assert.match(await marker('output'), /^image=ghcr\.io/u);
});

test('загружает сверенный PR-архив параллельно с браузером и PostgreSQL', { skip: !bash }, async t => {
  const { result, marker } = await prepare(t, 'viewer', { archiveHash: 'valid' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await marker('image.started'), 'load');
  assert.equal(await marker('browser.finished'), 'viewer');
  assert.equal(await marker('postgres.pulled'), 'postgres:16-alpine');
  await assert.rejects(marker('logged.out'), { code: 'ENOENT' });
  assert.equal(await marker('output'), 'digest=sha256:' + 'b'.repeat(64) + '\n');
});

test('останавливается до load при несовпадении SHA-256 или неверном формате для PR-архива', { skip: !bash }, async t => {
  for (const archiveHash of ['mismatch', 'prefixed']) {
    const { result, marker } = await prepare(t, 'viewer', { archiveHash });
    assert.notEqual(result.status, 0, archiveHash);
    await assert.rejects(marker('image.started'), { code: 'ENOENT' });
    await assert.rejects(marker('output'), { code: 'ENOENT' });
  }
});
