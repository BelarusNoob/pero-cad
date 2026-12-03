import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRegistry, registryRef, SOURCE } from './registry.mjs';

const revision = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const configDigest = 'sha256:' + 'c'.repeat(64);
const packageName = 'pero-cad-staging-web';
const tag = 'ci-' + revision + '-641-1';
const reference = registryRef(packageName, digest);
const labels = {
  'org.opencontainers.image.source': SOURCE,
  'org.opencontainers.image.revision': revision,
};

function fixture() {
  return createRegistry({
    env: { GITHUB_REPOSITORY: 'BelarusNoob/pero-cad', GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/staging', GITHUB_SHA: revision, GITHUB_RUN_ID: '641', GITHUB_RUN_ATTEMPT: '2' },
    run: command => assert.fail('Неожиданный запуск ' + command),
    log: () => {},
  });
}

test('передаёт кандидат в неизменяемом теге без загрузки в Docker на сборщике', t => {
  const registry = fixture();
  const inspect = t.mock.method(registry, 'inspectArchive', () => [digest, configDigest, {
    os: 'linux', architecture: 'amd64', config: { Labels: labels },
  }]);
  const upload = t.mock.method(registry, 'uploadImage', () => {});
  const output = t.mock.method(registry, 'output', () => {});
  registry.prepareWeb(revision, 'web.oci.tar', 'staging');
  assert.equal(inspect.mock.callCount(), 1);
  assert.deepEqual(upload.mock.calls[0].arguments, ['web.oci.tar', packageName, tag.replace(/-1$/u, '-2'), digest]);
  assert.deepEqual(output.mock.calls.map(call => call.arguments), [['tag', tag.replace(/-1$/u, '-2')], ['digest', digest]]);
});

test('запрещает PR передавать образ в закрытый реестр', () => {
  const registry = createRegistry({
    env: { GITHUB_REPOSITORY: 'BelarusNoob/pero-cad', GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/heads/staging', GITHUB_SHA: revision },
    run: command => assert.fail('Неожиданный запуск ' + command),
  });
  assert.throws(() => registry.prepareWeb(revision, 'web.oci.tar', 'staging'), /trusted staging push/u);
});

test('браузерный runner использует ровно переданный digest и проверяет платформу и SHA', t => {
  const registry = fixture();
  const run = t.mock.method(registry, 'run', (program, args) => {
    assert.equal(program, 'docker');
    assert.equal(args.at(-1), reference);
    if (args[0] === 'pull') return Buffer.from('');
    assert.deepEqual(args.slice(0, 3), ['image', 'inspect', '--format']);
    return Buffer.from(JSON.stringify({ RepoDigests: [reference], Os: 'linux', Architecture: 'amd64', Config: { Labels: labels } }));
  });
  const output = t.mock.method(registry, 'output', () => {});
  registry.pullWeb(revision, tag, digest, 'staging');
  assert.equal(run.mock.callCount(), 2);
  assert.deepEqual(output.mock.calls.map(call => call.arguments), [['image', reference]]);
});

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);

test('пропускает digest только после успеха всех браузерных наборов', { skip: !bash }, async () => {
  const workflow = await readFile(new URL('../../.github/workflows/website.yml', import.meta.url), 'utf8');
  const gate = workflow.split('        id: accepted\n')[1]?.split('        run: |\n')[1]?.trimEnd();
  assert.ok(gate, 'Не найден шаг приёмки');
  const outputDir = await mkdtemp(join(tmpdir(), 'pero-browser-gate-'));
  const output = join(outputDir, 'output');
  try {
    const execute = shards => spawnSync(bash, ['--noprofile', '--norc', '-ec', gate], {
      encoding: 'utf8', env: { ...process.env, IMAGE_RESULT: 'success', SHARDS_RESULT: shards,
        VERIFIED_WEB_DIGEST: digest, WEB_STAGE_TAG: tag, GITHUB_OUTPUT: output.replaceAll('\\', '/') },
    });
    for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(execute(result).status, 1);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    const accepted = execute('success');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(await readFile(output, 'utf8'), 'digest=' + digest + '\nstage=' + tag + '\n');
  } finally {
    await rm(output, { force: true });
    await rmdir(outputDir);
  }
});

test('отклоняет чужую попытку, неподтверждённый manifest и ошибочную ревизию', t => {
  const registry = fixture();
  assert.throws(() => registry.pullWeb(revision, tag.replace('-641-', '-642-'), digest, 'staging'), /workflow run/u);
  const output = t.mock.method(registry, 'output', () => {});
  t.mock.method(registry, 'run', (_command, args) => args[0] === 'pull' ? Buffer.from('') :
    Buffer.from(JSON.stringify({ RepoDigests: [], Os: 'linux', Architecture: 'amd64', Config: { Labels: labels } })));
  assert.throws(() => registry.pullWeb(revision, tag, digest, 'staging'), /digest/u);
  t.mock.method(registry, 'run', (_command, args) => args[0] === 'pull' ? Buffer.from('') :
    Buffer.from(JSON.stringify({ RepoDigests: [reference], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { ...labels, 'org.opencontainers.image.revision': 'f'.repeat(40) } } })));
  assert.throws(() => registry.pullWeb(revision, tag, digest, 'staging'), /revision/u);
  assert.equal(output.mock.callCount(), 0);
});

test('матрица читает образ, а публикация зависит от результата всей browser acceptance', async () => {
  const workflow = name => readFile(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  const [website, staging, production, preparation] = await Promise.all([
    ...['website', 'staging', 'ci'].map(workflow),
    readFile(new URL('./prepare-web-browser.sh', import.meta.url), 'utf8'),
  ]);
  const shardJob = website.split('\n  browser_shards:\n')[1];
  assert.ok(shardJob, 'В workflow отсутствует браузерная матрица');
  assert.match(shardJob, /needs: image\b/u);
  assert.match(shardJob, /packages: read/u);
  assert.doesNotMatch(shardJob + preparation, /packages: write|registry\.mjs (?:prepare-web|publish|stage-web)\b/u);
  assert.match(shardJob, /prepare-web-browser\.sh "[$]ACCEPTANCE_SUITE"/u);
  assert.match(preparation, /registry\.mjs pull-web\b/u);
  assert.match(shardJob, /needs\.image\.outputs\.digest/u);
  assert.match(shardJob, /run-web-acceptance\.sh\s+[^\\\n]*"[$]ACCEPTANCE_SUITE"/u);
  for (const caller of [staging, production]) {
    assert.match(caller, /needs\.checks\.result == 'success' && needs\.website\.result == 'success'/u);
    assert.ok(caller.includes('web-digest: $' + '{{ needs.website.outputs.digest }}'));
  }
});

test('fork PR проверяет локальный образ с правом только на чтение кода', async () => {
  const workflow = name => readFile(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  const [caller, browser] = await Promise.all(['pull-request', 'website-pull-request'].map(workflow));
  assert.match(caller, /uses: \.\/\.github\/workflows\/website-pull-request\.yml/u);
  assert.doesNotMatch(caller + browser, /packages:|docker .+login|registry\.mjs (?:prepare-web|pull-web|stage-web)\b/u);
  assert.match(browser, /registry\.mjs load\b/u);
  assert.match(browser, /run-web-acceptance\.sh\b/u);
});
