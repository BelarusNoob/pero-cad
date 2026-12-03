import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRegistry, IMAGE_TYPE, registryRef, sha256, SOURCE } from './registry.mjs';

const revision = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const anotherDigest = 'sha256:' + 'c'.repeat(64);
const packageName = 'pero-cad-staging-web';
const tag = 'ci-' + revision + '-641-1';
const currentTag = tag.replace(/-1$/u, '-2');
const reference = registryRef(packageName, digest);
const labels = {
  'org.opencontainers.image.source': SOURCE,
  'org.opencontainers.image.revision': revision,
};

function fixture(overrides = {}) {
  return createRegistry({
    env: { GITHUB_REPOSITORY: 'BelarusNoob/pero-cad', GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/staging', GITHUB_SHA: revision, GITHUB_RUN_ID: '641', GITHUB_RUN_ATTEMPT: '2',
      REGISTRY_AUTH_FILE: 'docker-config.json', ...overrides },
    run: command => assert.fail('Неожиданный запуск ' + command),
    log: () => {},
  });
}

function remoteCandidate(t, {
  config = {}, manifest = {}, wrongManifest = false, wrongConfig = false,
  existing = null, resolvedAfterTag = null,
} = {}) {
  const registry = fixture();
  const configBytes = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', config: { Labels: labels }, ...config }));
  const configDigest = sha256(configBytes);
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: IMAGE_TYPE, layers: [],
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: configBytes.length }, ...manifest }));
  const candidateDigest = sha256(manifestBytes);
  let tagged = existing === 'matching' ? candidateDigest : existing;
  const operations = [];
  t.mock.method(registry, 'run', (program, args, options) => {
    assert.equal(program, 'oras');
    assert.deepEqual(args.slice(-2), ['--registry-config', 'docker-config.json']);
    if (args[0] === 'manifest' || args[0] === 'blob') {
      const isManifest = args[0] === 'manifest';
      const remote = registryRef(packageName, isManifest ? candidateDigest : configDigest);
      assert.deepEqual(args.slice(1, 3), ['fetch', '--output']);
      assert.equal(args[4], remote);
      const valid = isManifest ? manifestBytes : configBytes;
      const corrupt = isManifest ? wrongManifest : wrongConfig;
      const bytes = Buffer.from(valid);
      if (corrupt) bytes[0] ^= 1;
      writeFileSync(args[3], bytes);
      operations.push(isManifest ? 'manifest' : 'config');
      return Buffer.alloc(0);
    }
    if (args[0] === 'resolve') {
      assert.equal(args[1], registryRef(packageName, currentTag));
      operations.push(options.missingManifest ? 'resolve optional' : 'resolve confirmed');
      if (!options.missingManifest && resolvedAfterTag) return Buffer.from(resolvedAfterTag);
      return tagged === null ? null : Buffer.from(tagged);
    }
    assert.deepEqual(args.slice(0, -2), ['tag', registryRef(packageName, candidateDigest), currentTag]);
    assert.equal(tagged, null);
    operations.push('tag');
    tagged = candidateDigest;
    return Buffer.alloc(0);
  });
  const output = t.mock.method(registry, 'output', () => {});
  return { registry, candidateDigest, operations, output };
}

test('выдаёт имя пакета только для доверенного текущего коммита до обращения к GHCR', t => {
  for (const [channel, branch, project] of [
    ['staging', 'staging', 'pero-cad-staging-web'], ['production', 'main', 'pero-cad-web'],
  ]) {
    const registry = fixture({ GITHUB_REF: `refs/heads/${branch}` });
    const output = t.mock.method(registry, 'output', () => {});
    registry.webTarget(revision, channel);
    assert.deepEqual(output.mock.calls.map(call => call.arguments), [['repository', `ghcr.io/belarusnoob/${project}`]]);
  }
  for (const [context, channel, head, reason] of [
    [{ GITHUB_REPOSITORY: 'fork/pero-cad' }, 'staging', revision, /CAD repository/u],
    [{ GITHUB_REF: 'refs/pull/42/merge' }, 'staging', revision, /staging branch/u],
    [{ GITHUB_EVENT_NAME: 'pull_request' }, 'staging', revision, /trusted staging push/u],
    [{ GITHUB_SHA: 'not-a-revision' }, 'staging', 'not-a-revision', /revision/u],
    [{}, 'staging', 'e'.repeat(40), /revision/u],
    [{}, 'production', revision, /main branch/u],
    [{}, 'unexpected', revision, /channel/u],
    [{ GITHUB_RUN_ATTEMPT: '0' }, 'staging', revision, /run identity/u],
  ]) {
    const registry = fixture(context);
    const output = t.mock.method(registry, 'output', () => assert.fail('Недоверенный запуск получил пакет'));
    assert.throws(() => registry.webTarget(head, channel), reason);
    assert.equal(output.mock.callCount(), 0);
  }
});

test('сверяет байты OCI до установки тега и повторно читает digest кандидата', t => {
  const { registry, candidateDigest, operations, output } = remoteCandidate(t);
  registry.prepareWeb(revision, candidateDigest, 'staging');
  assert.deepEqual(operations, ['manifest', 'config', 'resolve optional', 'tag', 'resolve confirmed']);
  assert.deepEqual(output.mock.calls.map(call => call.arguments), [['tag', currentTag], ['digest', candidateDigest]]);
});

test('отклоняет неподтверждённый manifest, config, лейблы и платформу до записи тега', async t => {
  for (const [name, candidate, reason] of [
    ['SHA манифеста', { wrongManifest: true }, /manifest verification/u],
    ['OCI index', { manifest: { mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [], layers: undefined, config: undefined } }, /Invalid manifest/u],
    ['формат конфига', { manifest: { config: { mediaType: 'application/vnd.docker.container.image.v1+json' } } }, /config media type/u],
    ['SHA конфига', { wrongConfig: true }, /blob digest mismatch/u],
    ['платформа', { config: { architecture: 'arm64' } }, /image platform/u],
    ['источник', { config: { config: { Labels: { ...labels, 'org.opencontainers.image.source': 'https://github.com/fork/cad' } } } }, /source repository/u],
    ['ревизия', { config: { config: { Labels: { ...labels, 'org.opencontainers.image.revision': 'f'.repeat(40) } } } }, /another revision/u],
  ]) {
    await t.test(name, t => {
      const { registry, candidateDigest, operations, output } = remoteCandidate(t, candidate);
      assert.throws(() => registry.prepareWeb(revision, candidateDigest, 'staging'), reason);
      assert.ok(!operations.includes('tag'));
      assert.equal(output.mock.callCount(), 0);
    });
  }
});

test('сохраняет неизменяемость имеющегося тега и не выдаёт расходящийся результат', t => {
  const matching = remoteCandidate(t, { existing: 'matching' });
  matching.registry.prepareWeb(revision, matching.candidateDigest, 'staging');
  assert.deepEqual(matching.operations, ['manifest', 'config', 'resolve optional', 'resolve confirmed']);
  const conflict = remoteCandidate(t, { existing: anotherDigest });
  assert.throws(() => conflict.registry.prepareWeb(revision, conflict.candidateDigest, 'staging'), /another manifest/u);
  assert.ok(!conflict.operations.includes('tag'));
  assert.equal(conflict.output.mock.callCount(), 0);
  const changed = remoteCandidate(t, { resolvedAfterTag: anotherDigest });
  assert.throws(() => changed.registry.prepareWeb(revision, changed.candidateDigest, 'staging'), /did not store/u);
  assert.equal(changed.output.mock.callCount(), 0);
});

test('запрещает PR передавать образ в закрытый реестр', () => {
  const registry = createRegistry({
    env: { GITHUB_REPOSITORY: 'BelarusNoob/pero-cad', GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/heads/staging', GITHUB_SHA: revision },
    run: command => assert.fail('Неожиданный запуск ' + command),
  });
  assert.throws(() => registry.prepareWeb(revision, digest, 'staging'), /trusted staging push/u);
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
