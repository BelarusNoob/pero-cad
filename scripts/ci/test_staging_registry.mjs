import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLATFORM, REPOSITORY, createRegistry, registryRef } from './registry.mjs';

const revision = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const inputs = `sha256:${'c'.repeat(64)}`;
const releaseDigest = `sha256:${'d'.repeat(64)}`;
const webPackage = 'pero-cad-staging-web';
const opencodePackage = 'pero-cad-staging-opencode';
const releasePackage = 'pero-cad-staging-release';
const publication = {
  channel: 'staging',
  revision,
  webStage: `ci-${revision}-82-1`,
  webDigest: digest,
  opencodeArchive: null,
  opencodeDigest: digest,
  opencodeInputs: inputs,
};

function stagingRegistry(env = {}) {
  return createRegistry({
    env: {
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_REF: 'refs/heads/staging',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_SHA: revision,
      GITHUB_RUN_ID: '82',
      GITHUB_RUN_ATTEMPT: '1',
      ...env,
    },
    run: program => assert.fail(`Неожиданный запуск команды ${program}`),
    request: url => assert.fail(`Неожиданный HTTP-запрос ${url}`),
    log: () => {},
  });
}

function calls(mock) {
  return mock.mock.calls.map(call => call.arguments);
}

test('staging читает HEAD собственной ветки', t => {
  const registry = stagingRegistry();
  const github = t.mock.method(registry, 'github', () => JSON.stringify({ object: { sha: revision } }));
  assert.equal(registry.head('staging'), revision);
  assert.deepEqual(calls(github), [[`repos/${REPOSITORY}/git/ref/heads/staging`]]);
});

test('запись в staging требует push в нужную ветку проекта', () => {
  assert.throws(() => stagingRegistry().requireReleaseRun(revision), /main/u);
  assert.throws(() => stagingRegistry({ GITHUB_REF: 'refs/heads/main' }).requireReleaseRun(revision, 'staging'), /staging/u);
  assert.throws(() => stagingRegistry({ GITHUB_EVENT_NAME: 'pull_request' }).requireReleaseRun(revision, 'staging'), /push/u);
  assert.doesNotThrow(() => stagingRegistry().requireReleaseRun(revision, 'staging'));
});

function publicationFixture(t, secondHead) {
  const registry = stagingRegistry();
  const headRevisions = [revision, secondHead];
  const head = t.mock.method(registry, 'head', () => headRevisions.shift());
  t.mock.method(registry, 'verifyStagedWeb', () => digest);
  t.mock.method(registry, 'sidecarInputs', () => inputs);
  const labels = t.mock.method(registry, 'remoteImageLabels', () => {});
  const tags = t.mock.method(registry, 'tagImmutable', () => {});
  t.mock.method(registry, 'resolve', (packageName, tag) => {
    if (packageName === releasePackage) return tag === 'staging' ? null : releaseDigest;
    assert([webPackage, opencodePackage].includes(packageName));
    return digest;
  });
  t.mock.method(registry, 'readRelease', () => ({
    schemaVersion: 1,
    revision,
    platform: PLATFORM,
    web: registryRef(webPackage, digest),
    opencode: registryRef(opencodePackage, digest),
    opencodeInputs: inputs,
  }));
  t.mock.method(registry, 'annotateSummary', () => {});
  const oras = t.mock.method(registry, 'runOras', () => {});
  return { registry, head, labels, tags, oras };
}

test('публикация staging продвигает только проверенную пару из пакетов staging', t => {
  const { registry, head, labels, tags, oras } = publicationFixture(t, revision);
  registry.publish(publication);
  assert.deepEqual(calls(head), [['staging'], ['staging']]);
  assert.deepEqual(calls(labels), [[opencodePackage, digest, { inputs }]]);
  assert.deepEqual(new Set(calls(tags).map(([packageName]) => packageName)), new Set([webPackage, opencodePackage]));
  assert.deepEqual(calls(oras).map(([args]) => args), [['tag', registryRef(releasePackage, releaseDigest), 'staging']]);
});

test('изменение HEAD между проверкой и публикацией оставляет указатель staging прежним', t => {
  const { registry, head, oras } = publicationFixture(t, 'f'.repeat(40));
  registry.publish(publication);
  assert.deepEqual(calls(head), [['staging'], ['staging']]);
  assert.equal(oras.mock.callCount(), 0);
});
