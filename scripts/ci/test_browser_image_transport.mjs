import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  assert.match(shardJob, /run-web-acceptance\.sh\s+[^\\\n]*"[$]ACCEPTANCE_SUITE" --postgres-preloaded/u);
  for (const caller of [staging, production]) {
    assert.match(caller, /needs\.checks\.result == 'success' && needs\.website\.result == 'success'/u);
    assert.ok(caller.includes('web-digest: $' + '{{ needs.website.outputs.digest }}'));
  }
});

test('fork PR проверяет локальный образ с правом только на чтение кода', async () => {
  const workflow = name => readFile(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  const [caller, browser] = await Promise.all(['pull-request', 'website-pull-request'].map(workflow));
  assert.match(caller, /uses: \.\/\.github\/workflows\/website-pull-request\.yml/u);
  assert.match(browser, /^permissions:\s*\n {2}contents: read$/mu);
  assert.doesNotMatch(caller + browser, /packages:|id-token:|[a-z-]+:\s+write\b|docker .+login|registry\.mjs (?:prepare-web|pull-web|stage-web)\b|\bsecrets\.|\bgithub\.token|\b(?:GH|GITHUB)_TOKEN\b/iu);
  const image = workflowJob(browser, 'image');
  const shards = workflowJob(browser, 'browser_shards');
  const gate = workflowJob(browser, 'browser');
  assert.equal((browser.match(/uses: docker\/build-push-action@/gu) ?? []).length, 1);
  assert.match(image, /platforms: linux\/amd64/u);
  assert.match(image, /outputs: type=oci,dest=\$\{\{ runner\.temp \}\}\/web\.oci\.tar,/u);
  assert.match(image, /org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/u);
  assert.doesNotMatch(image, /cache-(?:from|to):/u);
  assert.match(image, /artifact_name: \$\{\{ steps\.bundle\.outputs\.artifact_name \}\}/u);
  assert.match(image, /archive_sha256: \$\{\{ steps\.bundle\.outputs\.archive_sha256 \}\}/u);
  const upload = workflowStep(image, /uses: actions\/upload-artifact@/u);
  assert.ok(image.indexOf('id: bundle') < image.indexOf(upload));
  assert.match(upload, /uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02/u);
  assert.match(upload, /name: \$\{\{ steps\.bundle\.outputs\.artifact_name \}\}/u);
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/web\.oci\.tar/u);
  assert.match(upload, /compression-level: 0/u);
  assert.match(upload, /retention-days: 1/u);
  assert.match(upload, /if-no-files-found: error/u);
  assert.doesNotMatch(upload, /overwrite:\s*true/u);

  assert.match(shards, /needs: image\b/u);
  assert.match(shards, /runs-on: ubuntu-24\.04\b/u);
  assert.match(shards, /fail-fast: false/u);
  const download = workflowStep(shards, /uses: actions\/download-artifact@/u);
  assert.match(download, /uses: actions\/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093/u);
  assert.match(download, /name: \$\{\{ needs\.image\.outputs\.artifact_name \}\}/u);
  assert.match(download, /path: \$\{\{ runner\.temp \}\}\/web-oci/u);
  assert.doesNotMatch(download, /github-token:|repository:|run-id:|pattern:/u);
  const transport = workflowStep(shards, /\brun: bash scripts\/ci\/install-registry-tools\.sh\b/u);
  const load = workflowStep(shards, /^(?: {8})?id: load$/mu);
  assert.ok(shards.indexOf(download) < shards.indexOf(transport) && shards.indexOf(transport) < shards.indexOf(load));
  assert.match(load, /EXPECTED_ARCHIVE_SHA256: \$\{\{ needs\.image\.outputs\.archive_sha256 \}\}/u);
  assert.match(load, /prepare-web-browser\.sh "\$ACCEPTANCE_SUITE"[ \t\\\r\n]+--archive "\$RUNNER_TEMP\/web-oci\/web\.oci\.tar" "\$EXPECTED_ARCHIVE_SHA256"/u);
  assert.match(load, /ACCEPTANCE_SUITE: \$\{\{ matrix\.suite \}\}/u);
  assert.doesNotMatch(shards, /\bsetup-web-browser\.sh\b/u);
  const runtime = workflowStep(shards, /\bcheck-web-runtime\.sh\b/u);
  const acceptance = workflowStep(shards, /\brun-web-acceptance\.sh\b/u);
  assert.equal((shards.match(/\bcheck-web-runtime\.sh\b/gu) ?? []).length, 1);
  assert.match(runtime, /^        if: matrix\.suite == 'reference-images'$/mu);
  assert.match(runtime, /check-web-runtime\.sh pero-cad-web:ci/u);
  assert.ok(shards.indexOf(load) < shards.indexOf(runtime) && shards.indexOf(runtime) < shards.indexOf(acceptance));
  assert.doesNotMatch(acceptance, /^        if: /mu);
  assert.match(acceptance, /VERIFIED_WEB_DIGEST: \$\{\{ steps\.load\.outputs\.digest \}\}/u);
  assert.match(acceptance, /run-web-acceptance\.sh pero-cad-web:ci "\$VERIFIED_WEB_DIGEST" "\$RUNNER_TEMP\/pero-acceptance" "\$ACCEPTANCE_SUITE" --postgres-preloaded/u);
  assert.match(shards, /name: web-ci-failure-\$\{\{ matrix\.suite \}\}-\$\{\{ github\.run_attempt \}\}/u);
  assert.match(gate, /name: Browser acceptance on the web image/u);
  assert.match(gate, /needs: \[image, browser_shards\]/u);
  assert.match(gate, /if: \$\{\{ always\(\) \}\}/u);
  assert.match(gate, /permissions: \{\}/u);
});

const prBrowserWorkflow = new URL('../../.github/workflows/website-pull-request.yml', import.meta.url);

function workflowJob(workflow, id) {
  const content = workflow.replaceAll('\r\n', '\n').split('\n  ' + id + ':\n')[1];
  assert.ok(content, 'Не найдено задание ' + id);
  return content.split(/\n  [a-z_-]+:\n/u, 1)[0];
}

function workflowStep(source, expression) {
  const step = source.split(/^      - /mu).slice(1).find(part => expression.test(part));
  assert.ok(step, 'Не найден шаг ' + expression);
  return step;
}

function workflowRun(step) {
  const run = /^ {8}run: ([^\r\n]+)$/mu.exec(step);
  assert.ok(run, 'Не найдена команда шага workflow');
  return run[1] === '|' ? step.slice(run.index + run[0].length).trim() : run[1];
}

function runPrShell(script, env) {
  const result = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

test('PR producer хеширует байты OCI и передаёт имя своей попытки', { skip: !bash }, async () => {
  const workflow = await readFile(prBrowserWorkflow, 'utf8');
  const bundle = workflowRun(workflowStep(workflowJob(workflow, 'image'), /^(?: {8})?id: bundle$/mu));
  const dir = await mkdtemp(join(tmpdir(), 'pero-pr-bundle-'));
  const archive = join(dir, 'web.oci.tar');
  const output = join(dir, 'output');
  const bytes = Buffer.from([0, 7, 42, 255, 0, 13, 10]);
  try {
    await writeFile(archive, bytes);
    const result = runPrShell(bundle, { RUNNER_TEMP: dir.replaceAll('\\', '/'), GITHUB_OUTPUT: output.replaceAll('\\', '/'),
      GITHUB_RUN_ID: '641', GITHUB_RUN_ATTEMPT: '2' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(output, 'utf8'), 'artifact_name=web-oci-641-2\narchive_sha256=' + sha256(bytes).slice(7) + '\n');
  } finally {
    await rm(output, { force: true });
    await rm(archive, { force: true });
    await rmdir(dir);
  }
});

test('запускает подготовленный PostgreSQL без pull и сохраняет ручной запуск и проверку готовности', { skip: !bash }, async t => {
  const temp = resolve(tmpdir());
  const dir = await mkdtemp(join(temp, 'pero-acceptance-postgres-'));
  assert.equal(dirname(dir), temp);
  t.after(() => rm(dir, { force: true, recursive: true }));
  const pgRun = join(dir, 'postgres.run');
  const pgReady = join(dir, 'postgres.ready');
  const acceptance = fileURLToPath(new URL('./run-web-acceptance.sh', import.meta.url)).replaceAll('\\', '/');
  const shell = [
    'docker() {',
    '  case "$1" in',
    '    network|logs|rm|volume) return 0 ;;',
    '    run)',
    '      [[ "${*: -1}" == postgres:16-alpine ]] || return 42',
    '      printf "%s\\n" "$@" > "$PG_RUN" ;;',
    '    exec) printf "%s\\n" "${@:3}" > "$PG_READY" ;;',
    '    *) return 43 ;;',
    '  esac',
    '}',
    'flags=()',
    'if [[ "$PRELOADED" == 1 ]]; then flags+=(--postgres-preloaded); fi',
    'source "$ACCEPTANCE" fixture-image sha256:test "$OUTPUT_DIR" viewer "${flags[@]}"',
  ].join('\n');
  for (const preloaded of [true, false]) {
    await rm(pgRun, { force: true });
    await rm(pgReady, { force: true });
    const result = runPrShell(shell, { ACCEPTANCE: acceptance, PRELOADED: preloaded ? '1' : '0',
      OUTPUT_DIR: join(dir, 'output').replaceAll('\\', '/'), PG_RUN: pgRun.replaceAll('\\', '/'), PG_READY: pgReady.replaceAll('\\', '/') });
    assert.equal(result.status, 42, result.stderr);
    const args = (await readFile(pgRun, 'utf8')).trimEnd().split(/\r?\n/u);
    const pull = args.findIndex(arg => arg === '--pull' || arg.startsWith('--pull='));
    const policy = pull === -1 ? 'missing' : args[pull].split('=')[1] ?? args[pull + 1];
    assert.equal(policy, preloaded ? 'never' : 'missing');
    assert.deepEqual((await readFile(pgReady, 'utf8')).trimEnd().split(/\r?\n/u),
      ['pg_isready', '-h', '127.0.0.1', '-U', 'pero_ci', '-d', 'pero_ci']);
  }
});

test('Итоговая проверка PR требует успешной сборки и всех браузерных групп', { skip: !bash }, async () => {
  const workflow = await readFile(prBrowserWorkflow, 'utf8');
  const job = workflowJob(workflow, 'browser');
  const gate = workflowRun(workflowStep(job, /^(?: {8})?id: accepted$/mu));
  const execute = (image, shards) => runPrShell(gate, { IMAGE_RESULT: image, SHARDS_RESULT: shards });
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.notEqual(execute(result, 'success').status, 0);
    assert.notEqual(execute('success', result).status, 0);
  }
  assert.equal(execute('success', 'success').status, 0);
});
