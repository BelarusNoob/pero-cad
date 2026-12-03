import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const workflow = file => readFile(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8');
const setupAction = new URL('../../.github/actions/setup-cad-tests/action.yml', import.meta.url);
const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);

function job(source, id) {
  const section = new RegExp(`^  ${id}:\\r?\\n((?:^    .*\\r?\\n?|^\\r?\\n)*)`, 'm').exec(source)?.[1];
  assert.ok(section, `В CI отсутствует задание ${id}`);
  return section;
}

test('запускает все части Vitest по одному разу, выделяя PostgreSQL только интеграции', async () => {
  const source = await workflow('checks');
  const unit = job(source, 'unit');
  const integration = job(source, 'integration');
  assert.doesNotMatch(unit, /postgres|services:/iu);
  assert.match(unit, /npm test -- --shard="\$SHARD" --fileParallelism --maxWorkers=2/u);
  assert.match(integration, /services:[\s\S]*postgres:16-alpine/u);
  assert.match(integration, /npm run test:integration -- --shard="\$SHARD" --exclude '\*\*\/e2e-bf001\.test\.ts'/u);
  for (const shards of [unit, integration]) {
    const matrix = /shard: \[([^\]]+)\]/u.exec(shards)?.[1];
    assert.ok(matrix, 'Матрица должна перечислять все части');
    const entries = [...matrix.matchAll(/'(\d+)\/(\d+)'/gu)];
    assert.ok(entries.length > 1, 'Нужны параллельные части');
    assert.deepEqual(entries.map(([, index, count]) => [Number(index), Number(count)]),
      entries.map((_, index) => [index + 1, entries.length]));
  }
});

test('проверяет обе цели TypeScript и использует одну сборку Rust для обеих матриц', async () => {
  const source = await workflow('checks');
  const types = job(source, 'types');
  assert.match(types, /tsc --project scripts\/ci\/tsconfig\.json/u);
  assert.match(types, /npm run typecheck --workspace @bazis\/web/u);
  assert.doesNotMatch(source, /npm run web:typecheck/u);
  const native = job(source, 'native');
  assert.equal((native.match(/cargo \+1\.95 test --locked --release/gu) ?? []).length, 2);
  assert.match(native, /name: cad-native-\$\{\{ github\.run_attempt \}\}/u);
  for (const id of ['unit', 'integration']) {
    assert.match(job(source, id), /needs: native[\s\S]*\$\{\{ needs\.native\.outputs\.artifact \}\}/u);
  }
});

test('ограничивает обе попытки подготовки и продолжает только после успешной', async () => {
  const [source, action] = await Promise.all([workflow('checks'), readFile(setupAction, 'utf8')]);
  for (const id of ['unit', 'integration']) {
    const section = job(source, id).replaceAll('\r\n', '\n');
    const calls = section.split(/^      - /mu).filter(step => step.includes('uses: ./.github/actions/setup-cad-tests'));
    assert.equal(calls.length, 2, `Ожидаются две попытки подготовки для ${id}`);
    const [prepare, retry] = calls;
    assert.match(prepare, /^        id: prepare$/mu);
    assert.match(prepare, /^        continue-on-error: true$/mu);
    assert.doesNotMatch(prepare, /^        if:/mu);
    assert.match(prepare, /^          native-directory: \$\{\{ runner\.temp \}\}\/pero-cad-native$/mu);
    assert.match(retry, /^        id: prepare_retry$/mu);
    assert.match(retry, /^        if: \$\{\{ !cancelled\(\) && steps\.prepare\.outcome == 'failure' \}\}$/mu);
    assert.doesNotMatch(retry, /^        continue-on-error:/mu);
    assert.match(retry, /^          native-directory: \$\{\{ runner\.temp \}\}\/pero-cad-native-retry$/mu);
    for (const call of calls) {
      assert.match(call, /^        timeout-minutes: 1$/mu);
      assert.match(call, /^          native-artifact: \$\{\{ needs\.native\.outputs\.artifact \}\}$/mu);
    }
    const testStep = section.split(/^      - /mu).find(step => /\bnpm (?:run )?test\b/u.test(step));
    assert.ok(testStep && section.indexOf(retry) < section.indexOf(testStep));
    assert.doesNotMatch(testStep, /^        (?:if|continue-on-error):/mu);
    assert.match(testStep, /NATIVE_TESTS_READY: \$\{\{ steps\.prepare\.outcome == 'success' \|\| steps\.prepare_retry\.outcome == 'success' \}\}/u);
    assert.match(testStep, /test "\$NATIVE_TESTS_READY" = true\s+npm (?:run )?test\b/u);
  }
  assert.match(action, /actions\/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093/u);
  assert.match(action, /name: \$\{\{ inputs\.native-artifact \}\}/u);
  assert.match(action, /path: \$\{\{ inputs\.native-directory \}\}/u);
  assert.match(action, /NATIVE_DIR: \$\{\{ inputs\.native-directory \}\}/u);
  assert.doesNotMatch(action, /timeout-minutes:|continue-on-error:|github-token:|repository:|run-id:/u);
});

test('публикует окружение только после сверки всех файлов выбранной попытки', { skip: !bash }, async t => {
  const action = (await readFile(setupAction, 'utf8')).replaceAll('\r\n', '\n');
  const script = /^      run: \|\n((?:^ {8}.*\n?)+)/mu.exec(action)?.[1];
  assert.ok(script, 'Не найден Bash-шаг проверки нативных файлов');
  const root = await mkdtemp(join(tmpdir(), 'pero native attempts-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const first = join(root, 'pero-cad-native');
  const retry = join(root, 'pero-cad-native-retry');
  const output = join(root, 'github-env');
  const files = Object.entries({ 'pero-b3d-export': 'exporter', 'pero-skp-import': 'importer', 'native.skp': 'fixture' });
  const manifest = files.map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`);
  const bashPath = path => path.replaceAll('\\', '/');
  const verify = directory => {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, RUNNER_TEMP: bashPath(root), NATIVE_DIR: bashPath(directory), GITHUB_ENV: bashPath(output) },
    });
    assert.ifError(result.error);
    return result;
  };
  const writeBundle = async directory => {
    await mkdir(directory);
    for (const [name, bytes] of files) await writeFile(join(directory, name), bytes);
    await writeFile(join(directory, 'SHA256SUMS'), manifest.join(''));
  };
  await writeBundle(first);
  await writeFile(join(first, 'native.skp'), 'неполная модель');
  await writeFile(join(first, 'SHA256SUMS'), manifest.slice(0, -1).join(''));
  assert.notEqual(verify(first).status, 0, 'Усечённый манифест пропустил неполную модель');
  await assert.rejects(readFile(output), { code: 'ENOENT' });

  await writeBundle(retry);
  await rm(join(retry, 'native.skp'));
  assert.notEqual(verify(retry).status, 0, 'Попытка без SKP прошла проверку');
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  await writeFile(join(retry, 'native.skp'), 'другая модель');
  assert.notEqual(verify(retry).status, 0, 'Попытка с изменённым файлом прошла проверку');
  await assert.rejects(readFile(output), { code: 'ENOENT' });

  await writeFile(join(retry, 'native.skp'), 'fixture');
  const good = verify(retry);
  assert.equal(good.status, 0, good.stderr || good.stdout);
  assert.equal(await readFile(output, 'utf8'), [
    `BAZIS_B3D_EXPORTER=${bashPath(retry)}/pero-b3d-export`,
    `BAZIS_SKP_TEST_FILE=${bashPath(retry)}/native.skp`,
    `BAZIS_SKP_IMPORTER=${bashPath(retry)}/pero-skp-import`,
    '',
  ].join('\n'));
});

test('пропускает выпуск только после успеха всех проверок', async () => {
  const source = await workflow('checks');
  assert.match(job(source, 'checks'), /needs: \[types, native, unit, integration\]/u);
  assert.match(job(source, 'checks'), /needs\.types\.result == 'success'[\s\S]*needs\.native\.result == 'success'[\s\S]*needs\.unit\.result == 'success'[\s\S]*needs\.integration\.result == 'success'/u);
  for (const channel of ['staging', 'ci']) {
    const caller = await workflow(channel);
    assert.match(job(caller, 'checks'), /uses: \.\/\.github\/workflows\/checks\.yml/u);
    assert.match(job(caller, 'publish'), /needs\.checks\.result == 'success'/u);
  }
});
