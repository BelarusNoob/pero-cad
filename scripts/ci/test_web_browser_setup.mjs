import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);
const setup = fileURLToPath(new URL('./setup-web-browser.sh', import.meta.url)).replaceAll('\\', '/');
const fakePlaywright = String.raw`
exports.chromium = {
  async launch({ headless, channel }) {
    if (headless !== true) throw Error('Expected headless Chromium.');
    const mode = channel ?? 'shell';
    console.log('launch ' + mode);
    if (process.env.PERO_TEST_BROKEN_CHROMIUM === mode &&
        (process.env.PERO_TEST_REPAIR_CHROMIUM !== '1' || process.env.PERO_TEST_DEPENDENCIES_READY !== '1')) {
      throw Error('Blocked Chromium launch.');
    }
    return { async newPage() {}, async close() {}, version: () => '0.0.0.0' };
  },
};
`;

async function runSetup(t, suite, { broken = '', repair = true, failedDownloads = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pero-browser-setup-'));
  const segments = ['scripts', 'acceptance', 'browser', 'node_modules', 'playwright'];
  const directories = segments.map((_, index) => join(root, ...segments.slice(0, index + 1)));
  const modulePath = join(directories.at(-1), 'index.js');
  await mkdir(directories.at(-1), { recursive: true });
  await writeFile(modulePath, fakePlaywright);
  t.after(async () => {
    await unlink(modulePath);
    for (const path of directories.reverse()) await rmdir(path);
    await rmdir(root);
  });

  const harness = String.raw`
    downloads=0
    npm() {
      if [[ "$1" == ci ]]; then return 0; fi
      [[ "$1 $2 $3 $4 $5" == 'exec --prefix scripts/acceptance/browser -- playwright' ]] || return 77
      printf 'npm %s\n' "$(shift 5; printf '%s' "$*")"
      case "$6" in
        install)
          downloads=$((downloads + 1))
          (( downloads > PERO_TEST_FAILED_DOWNLOADS )) ;;
        install-deps) export PERO_TEST_DEPENDENCIES_READY=1 ;;
        *) return 78 ;;
      esac
    }
    node() {
      if [[ "$1" == --test ]]; then printf 'preflight\n'; return 0; fi
      command node "$@"
    }
    sleep() { printf 'wait %s\n' "$1"; }
    source "$1" "$2"
  `;
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', harness, 'setup', setup, suite], {
    cwd: root, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, PERO_TEST_BROKEN_CHROMIUM: broken, PERO_TEST_REPAIR_CHROMIUM: repair ? '1' : '0',
      PERO_TEST_FAILED_DOWNLOADS: String(failedDownloads), PERO_TEST_DEPENDENCIES_READY: '0' },
  });
  assert.ifError(result.error);
  return { status: result.status, stderr: result.stderr,
    events: result.stdout.split(/\r?\n/u).filter(line => /^(npm |launch |wait |preflight$)/u.test(line)) };
}

test('Пропускает системные пакеты, если закреплённая headless shell запускается', { skip: !bash }, async t => {
  const result = await runSetup(t, 'viewer');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ['npm install --only-shell chromium', 'launch shell']);
});

test('Выполняет входные проверки в reference-images и при прежнем вызове ai-planner', { skip: !bash }, async t => {
  for (const suite of ['reference-images', 'ai-planner']) {
    const result = await runSetup(t, suite);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.events, ['preflight', 'preflight', 'npm install --only-shell chromium', 'launch shell']);
  }
  const planner = await runSetup(t, 'mobile-planner');
  assert.equal(planner.status, 0, planner.stderr);
  assert.deepEqual(planner.events, ['npm install --only-shell chromium', 'launch shell']);
});

test('Проверяет обе сборки Chromium для уведомлений и полного прогона', { skip: !bash }, async t => {
  for (const suite of ['assembly', 'assembly-and-documents', 'all']) {
    const result = await runSetup(t, suite);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.events.filter(event => event === 'preflight').length, suite === 'all' ? 2 : 0);
    assert.deepEqual(result.events.filter(event => event !== 'preflight'), ['npm install chromium', 'launch shell', 'launch chromium']);
  }
});

test('После ошибки запуска один раз устанавливает зависимости и повторяет пробу', { skip: !bash }, async t => {
  const recovered = await runSetup(t, 'assembly', { broken: 'chromium' });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(recovered.events, ['npm install chromium', 'launch shell', 'launch chromium',
    'npm install-deps chromium', 'launch shell', 'launch chromium']);

  const broken = await runSetup(t, 'viewer', { broken: 'shell', repair: false });
  assert.equal(broken.status, 1, broken.stderr);
  assert.deepEqual(broken.events, ['npm install --only-shell chromium', 'launch shell', 'npm install-deps chromium', 'launch shell']);
});

test('Повторяет скачивание Chromium без установки системных пакетов', { skip: !bash }, async t => {
  const retry = ['npm install --only-shell chromium', 'wait 10', 'npm install --only-shell chromium', 'wait 20',
    'npm install --only-shell chromium'];
  const recovered = await runSetup(t, 'viewer', { failedDownloads: 2 });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(recovered.events, [...retry, 'launch shell']);

  const broken = await runSetup(t, 'viewer', { failedDownloads: 3 });
  assert.equal(broken.status, 1, broken.stderr);
  assert.deepEqual(broken.events, retry);
});
