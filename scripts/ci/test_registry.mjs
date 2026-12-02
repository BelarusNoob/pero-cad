import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  BUILDKIT_CACHE_TYPE, CACHE, IMAGE_TYPE, OPENCODE, PLATFORM, PRODUCTION_RETENTION_URL,
  REGISTRY, RELEASE, REPOSITORY, SOURCE, WEB, createRegistry, imageLabels, inspectArchive, main,
  onlyManaged, planRetention, retentionFingerprint, sha256, versionPath,
} from './registry.mjs';

const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.UTC(2026, 10, 24);
const old = now - 9 * day;
const recent = now - day;

function digest(number) {
  return `sha256:${number.toString(16).padStart(64, '0')}`;
}

function revision(number) {
  return number.toString(16).padStart(40, '0');
}

function trustedRun(number = 10) {
  return {
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: revision(number),
    GITHUB_RUN_ID: '82',
    GITHUB_RUN_ATTEMPT: '2',
  };
}

function fakeRegistry(options = {}) {
  return createRegistry({
    env: trustedRun(),
    now: () => now,
    run: program => assert.fail(`Неожиданный запуск команды ${program}`),
    request: url => assert.fail(`Неожиданный HTTP-запрос ${url}`),
    log: () => {},
    ...options,
  });
}

function calls(mock) {
  return mock.mock.calls.map(call => call.arguments);
}

function version(id, tags = [], created = old) {
  return [id, digest(id), [`sha-${revision(id)}`, ...tags], created];
}

function releasePayload(ref) {
  const number = Number.parseInt(ref.slice('sha256:'.length), 16);
  return {
    revision: revision(number),
    web: `${REGISTRY}/${WEB}@${digest(100 + number)}`,
    opencode: `${REGISTRY}/${OPENCODE}@${digest(number === 1 ? 201 : 202)}`,
  };
}

function inventory() {
  return {
    [RELEASE]: [
      version(1, [`promoted-${revision(1)}`]),
      version(2, [`promoted-${revision(2)}`]),
      version(3, [`promoted-${revision(3)}`]),
      version(4, ['stable']),
      version(5, [], recent),
      version(6, ['keep-manually']),
      version(7),
    ],
    [WEB]: [
      ...[101, 102, 103, 104, 105, 106, 107].map(id => version(id)),
      version(109, ['keep-manually']),
      version(110, [], recent),
    ],
    [OPENCODE]: [version(201), version(202, [`input-${'f'.repeat(64)}`]), version(203)],
  };
}

function ids(rows) {
  return rows.map(([id]) => id);
}

function metadata([id, ref, tags, created]) {
  return JSON.stringify({
    id,
    name: ref,
    created_at: new Date(created).toISOString(),
    metadata: { package_type: 'container', container: { tags } },
  });
}

const accepted = new Set([digest(2), digest(3)]);
const emptyImageManifest = { mediaType: IMAGE_TYPE, layers: [] };

test('политика хранения защищает stable, принятые релизы и связанные образы', () => {
  const [plan, referenced] = planRetention(inventory(), digest(4), now, releasePayload, accepted);
  assert.deepEqual(ids(plan[RELEASE]), [1, 7]);
  assert.deepEqual(ids(plan[WEB]), [101, 107]);
  assert.deepEqual(ids(plan[OPENCODE]), [201, 203]);
  assert.deepEqual(referenced[OPENCODE], new Set([digest(202)]));
  assert.equal(onlyManaged([], WEB), false);
  assert.equal(onlyManaged(['stable'], OPENCODE), false);
});

test('замещённый опубликованный релиз и его образы становятся кандидатами без ожидания', () => {
  const snapshot = inventory();
  snapshot[RELEASE] = snapshot[RELEASE].map((row, index) => index < 4
    ? [...row.slice(0, 3), now - (5 - row[0]) * day]
    : row);
  snapshot[WEB][0] = version(101, [`ci-${revision(1)}-123-1`], recent);
  snapshot[OPENCODE][0] = version(201, [], recent);
  const [plan, referenced] = planRetention(snapshot, digest(4), now, releasePayload, accepted);
  assert.deepEqual(ids(plan[RELEASE]), [1, 7]);
  assert.deepEqual(ids(plan[WEB]), [101, 107]);
  assert.deepEqual(ids(plan[OPENCODE]), [201, 203]);
  assert(referenced[WEB].has(digest(105)));
});

test('ручной тег отката защищает опубликованную пару целиком', () => {
  const snapshot = inventory();
  snapshot[RELEASE][0] = version(1, [`promoted-${revision(1)}`, 'hold-rollback']);
  const [plan, referenced] = planRetention(snapshot, digest(4), now, releasePayload, accepted);
  assert(!ids(plan[RELEASE]).includes(1));
  assert(referenced[WEB].has(digest(101)));
  assert(referenced[OPENCODE].has(digest(201)));
});

test('ссылки недавних кандидатов и ручные теги защищают заменённые образы', () => {
  const snapshot = inventory();
  snapshot[WEB][0] = version(101, ['hold-image']);
  const readRelease = ref => ref === digest(5)
    ? { ...releasePayload(ref), opencode: `${REGISTRY}/${OPENCODE}@${digest(201)}` }
    : releasePayload(ref);
  const [plan, referenced] = planRetention(snapshot, digest(4), now, readRelease, accepted);
  assert(ids(plan[RELEASE]).includes(1));
  assert(!ids(plan[WEB]).includes(101));
  assert(referenced[OPENCODE].has(digest(201)));
  assert(!ids(plan[OPENCODE]).includes(201));
});

test('аудит останавливается при другом stable или отсутствующем образе', () => {
  const snapshot = inventory();
  assert.throws(() => planRetention(snapshot, digest(5), now, releasePayload, accepted), /stable release pointer/u);
  snapshot[OPENCODE] = snapshot[OPENCODE].filter(([id]) => id !== 202);
  assert.throws(() => planRetention(snapshot, digest(4), now, releasePayload, accepted), /missing images/u);
});

test('пометка архива соответствует неизменяемой ревизии релиза', () => {
  const snapshot = inventory();
  snapshot[RELEASE][0] = version(1, [`promoted-${revision(3)}`]);
  assert.throws(() => planRetention(snapshot, digest(4), now, releasePayload, accepted), /Archive marker/u);
});

test('старая принятая пара сохраняется после двух неудачных продвижений', () => {
  const [plan, referenced] = planRetention(inventory(), digest(4), now, releasePayload, new Set([digest(1)]));
  assert.deepEqual(ids(plan[RELEASE]), [2, 3, 7]);
  assert.deepEqual(ids(plan[WEB]), [102, 103, 107]);
  assert(referenced[WEB].has(digest(101)));
  assert(referenced[WEB].has(digest(104)));
  assert.deepEqual(referenced[OPENCODE], new Set([digest(201), digest(202)]));
  assert.deepEqual(ids(plan[OPENCODE]), [203]);
});

test('повторно опубликованный stable защищён вне окна приёмки', () => {
  const snapshot = inventory();
  snapshot[RELEASE][0] = version(1, ['stable', `promoted-${revision(1)}`]);
  snapshot[RELEASE][3] = version(4, [`promoted-${revision(4)}`]);
  const pins = new Set([digest(2), digest(3), digest(4)]);
  const [plan, referenced] = planRetention(snapshot, digest(1), now, releasePayload, pins);
  assert.deepEqual(ids(plan[RELEASE]), [7]);
  assert(referenced[WEB].has(digest(101)));
});

test('завершённый устаревший прогон пропускает очистку', async t => {
  const registry = fakeRegistry();
  t.mock.method(registry, 'resolve', () => digest(4));
  t.mock.method(registry, 'readRelease', () => releasePayload(digest(4)));
  const versions = t.mock.method(registry, 'versions', () => assert.fail('Неожиданный аудит'));
  const github = t.mock.method(registry, 'github', () => assert.fail('Неожиданный запрос API GitHub'));
  assert.equal(await registry.cleanup(true, revision(3)), null);
  assert.equal(versions.mock.callCount(), 0);
  assert.equal(github.mock.callCount(), 0);
});

test('stable проверяется после чтения метаданных версии и перед удалением', async t => {
  const registry = fakeRegistry();
  const snapshot = inventory();
  const [id, ref, tags, created] = snapshot[RELEASE][0];
  const candidate = [id, ref, [...tags].sort(), created];
  const path = `${versionPath(RELEASE)}/${id}`;
  const stableReads = [digest(4), digest(4), digest(5)];
  t.mock.method(registry, 'resolve', () => stableReads.shift());
  t.mock.method(registry, 'productionFingerprints', () => [[retentionFingerprint(digest(2))], now + 10 * minute]);
  t.mock.method(registry, 'versions', packageName => snapshot[packageName]);
  t.mock.method(registry, 'planRetention', () => [
    { [RELEASE]: [candidate], [WEB]: [], [OPENCODE]: [] }, { [WEB]: new Set(), [OPENCODE]: new Set() },
  ]);
  t.mock.method(registry, 'manifestBytes', () => emptyImageManifest);
  const github = t.mock.method(registry, 'github', (...args) => {
    assert.deepEqual(args, [path]);
    return metadata(candidate);
  });
  await assert.rejects(() => registry.cleanup(true), /Stable changed before a version deletion/u);
  assert.deepEqual(calls(github), [[path]]);
});

test('недоступное окно приёмки останавливает аудит после единственного чтения', async t => {
  const registry = fakeRegistry();
  t.mock.method(registry, 'resolve', () => digest(4));
  const window = t.mock.method(registry, 'productionFingerprints', () => null);
  const versions = t.mock.method(registry, 'versions', () => assert.fail('Неожиданный аудит'));
  const github = t.mock.method(registry, 'github', () => assert.fail('Неожиданный запрос API GitHub'));
  assert.equal(await registry.cleanup(true), null);
  assert.deepEqual(calls(window), [[now]]);
  assert.equal(versions.mock.callCount(), 0);
  assert.equal(github.mock.callCount(), 0);
});

test('отсутствие хотя бы одного принятого релиза запрещает удаления', async t => {
  const registry = fakeRegistry();
  const snapshot = inventory();
  t.mock.method(registry, 'resolve', () => digest(4));
  t.mock.method(registry, 'productionFingerprints', () => [[digest(1), digest(99)].map(retentionFingerprint), now]);
  t.mock.method(registry, 'versions', packageName => snapshot[packageName]);
  const github = t.mock.method(registry, 'github', () => assert.fail('Неожиданный запрос API GitHub'));
  assert.equal(await registry.cleanup(true), null);
  assert.equal(github.mock.callCount(), 0);
});

test('без stable окно приёмки и версии не запрашиваются', async t => {
  const registry = fakeRegistry();
  t.mock.method(registry, 'resolve', () => null);
  const window = t.mock.method(registry, 'productionFingerprints', () => assert.fail('Неожиданное чтение окна'));
  const versions = t.mock.method(registry, 'versions', () => assert.fail('Неожиданный аудит'));
  assert.equal(await registry.cleanup(true), null);
  assert.equal(window.mock.callCount(), 0);
  assert.equal(versions.mock.callCount(), 0);
});

test('истечение окна во время аудита останавливает удаление', async t => {
  const registry = fakeRegistry();
  const snapshot = inventory();
  const [id, ref, tags, created] = snapshot[RELEASE][0];
  const candidate = [id, ref, [...tags].sort(), created];
  snapshot[RELEASE][0] = candidate;
  const path = `${versionPath(RELEASE)}/${id}`;
  t.mock.method(registry, 'resolve', (_packageName, tag) => tag === 'stable' ? digest(4) : tag);
  const window = t.mock.method(registry, 'productionFingerprints', () => [[...accepted].map(retentionFingerprint), old]);
  t.mock.method(registry, 'versions', packageName => snapshot[packageName]);
  t.mock.method(registry, 'readRelease', releasePayload);
  t.mock.method(registry, 'manifestBytes', () => emptyImageManifest);
  const github = t.mock.method(registry, 'github', (...args) => {
    assert.deepEqual(args, [path]);
    return metadata(candidate);
  });
  assert.equal(await registry.cleanup(true), null);
  assert.deepEqual(calls(window), [[now]]);
  assert.deepEqual(calls(github), [[path]]);
});

test('производственное уведомление запускает аудит только для текущего принятого stable', async t => {
  const stablePin = retentionFingerprint(digest(4));
  const previousPin = retentionFingerprint(digest(3));
  const cases = [
    ['текущий релиз и первая отметка', revision(4), [stablePin, previousPin], true, true],
    ['текущий релиз не на первом месте', revision(4), [previousPin, stablePin], true, false],
    ['прежняя ревизия', revision(3), [stablePin, previousPin], false, false],
    ['пустая ревизия', '', [], false, false],
    ['ревизия с переводом строки', `${revision(4)}\n`, [], false, false],
  ];
  for (const [label, reported, pins, readsWindow, audits] of cases) {
    await t.test(label, async scenario => {
      const registry = fakeRegistry();
      const snapshot = inventory();
      scenario.mock.method(registry, 'resolve', () => digest(4));
      scenario.mock.method(registry, 'readRelease', () => releasePayload(digest(4)));
      const window = scenario.mock.method(registry, 'productionFingerprints', () => [pins, now]);
      scenario.mock.method(registry, 'versions', packageName => snapshot[packageName]);
      const audit = scenario.mock.method(registry, 'planRetention', () => [
        { [RELEASE]: [], [WEB]: [], [OPENCODE]: [] }, { [WEB]: new Set(), [OPENCODE]: new Set() },
      ]);
      const github = scenario.mock.method(registry, 'github', () => assert.fail('Неожиданный запрос API GitHub'));
      assert.deepEqual(await registry.cleanup(true, null, { acceptedRevision: reported }),
        audits ? { stable: digest(4), validUntil: now } : null);
      assert.equal(window.mock.callCount(), Number(readsWindow));
      assert.equal(audit.mock.callCount(), Number(audits));
      assert.equal(github.mock.callCount(), 0);
    });
  }
});

const pointerPins = [digest(1), digest(2)].map(retentionFingerprint);
const pointer = { version: 1, fingerprints: pointerPins };

async function readPointer(t, value, { modified = now, cache = 'no-store', status = 200, type = 'application/json' } = {}) {
  const headers = { 'content-type': type, 'cache-control': cache };
  if (modified !== null) headers['last-modified'] = new Date(modified).toUTCString();
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const request = t.mock.fn(async () => ({ status, headers, body }));
  const registry = fakeRegistry({ request, env: { GH_TOKEN: 'синтетический токен' } });
  const window = await registry.productionFingerprints(now);
  assert.deepEqual(calls(request), [[PRODUCTION_RETENTION_URL, {
    timeout: 5000,
    maxBytes: 385,
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
  }]]);
  assert.equal(PRODUCTION_RETENTION_URL, 'https://cad.peromebel.by/api/web/release-retention.json');
  return window;
}

test('читает свежее окно приёмки одним запросом без учётных данных', async t => {
  assert.deepEqual(await readPointer(t, pointer), [pointerPins, now + 15 * minute]);
});

test('отклоняет отсутствующие, просроченные и недостоверные окна приёмки', async t => {
  const cases = [
    ['без Last-Modified', pointer, { modified: null }],
    ['старше 15 минут', pointer, { modified: now - 16 * minute }],
    ['на две минуты в будущем', pointer, { modified: now + 2 * minute }],
    ['ответ разрешает кэширование', pointer, { cache: 'max-age=60' }],
    ['перенаправление', pointer, { status: 302 }],
    ['пустой список', { ...pointer, fingerprints: [] }],
    ['больше трёх отметок', { ...pointer, fingerprints: [...pointerPins, ...pointerPins] }],
    ['повтор отпечатка', { ...pointer, fingerprints: [pointerPins[0], pointerPins[0]] }],
    ['лишнее поле', { ...pointer, revision: revision(1) }],
    ['другая версия', { ...pointer, version: 0 }],
    ['digest вместо отпечатка', { ...pointer, fingerprints: [digest(1)] }],
    ['повтор ключа в JSON', Buffer.from(`{"version":1,"version":1,"fingerprints":${JSON.stringify(pointerPins)}}`)],
    ['документ больше 384 байт', Buffer.alloc(385, 'x')],
    ['ответ HTML', pointer, { type: 'text/html' }],
  ];
  for (const [label, body, options] of cases) {
    await t.test(label, async scenario => {
      assert.equal(await readPointer(scenario, body, options), null);
    });
  }
  await t.test('ошибка соединения', async scenario => {
    const request = scenario.mock.fn(async () => { throw new Error('Время ожидания соединения истекло'); });
    const registry = fakeRegistry({ request });
    assert.equal(await registry.productionFingerprints(now), null);
    assert.equal(request.mock.callCount(), 1);
  });
});

function imageConfig(sourceRevision) {
  return {
    architecture: 'amd64',
    os: 'linux',
    config: { Labels: { 'org.opencontainers.image.source': SOURCE, 'org.opencontainers.image.revision': sourceRevision } },
  };
}

test('отклоняет списки вместо строк платформы образа', () => {
  const config = imageConfig(revision(12));
  assert.throws(() => imageLabels({ ...config, os: ['linux'], architecture: ['amd64'] }), /Unexpected image platform/u);
});

function ociDescriptor(bytes) {
  return { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length };
}

test('чтение OCI проверяет конфигурацию и отклоняет изменённые байты манифеста', async t => {
  assert.equal(PLATFORM, 'linux/amd64');
  const directory = await mkdtemp(join(tmpdir(), 'pero-oci-registry-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = imageConfig(revision(12));
  const configBytes = Buffer.from(JSON.stringify(config));
  const configRecord = ociDescriptor(configBytes);
  assert.equal(sha256(configBytes), configRecord.digest);
  const manifestBytes = Buffer.from(JSON.stringify({ mediaType: IMAGE_TYPE, config: configRecord, layers: [] }));
  const manifestRecord = ociDescriptor(manifestBytes);
  const index = { manifests: [{ mediaType: IMAGE_TYPE, ...manifestRecord }] };
  const manifestName = `blobs/sha256/${manifestRecord.digest.slice(7)}`;
  const configName = `blobs/sha256/${configRecord.digest.slice(7)}`;
  await mkdir(join(directory, 'blobs', 'sha256'), { recursive: true });
  await writeFile(join(directory, 'index.json'), JSON.stringify(index));
  await writeFile(join(directory, configName), configBytes);
  const archive = join(directory, 'web.tar');
  async function writeArchive(rawManifest) {
    await writeFile(join(directory, manifestName), rawManifest);
    execFileSync('tar', ['-cf', archive, '-C', directory, 'index.json', manifestName, configName]);
  }
  await writeArchive(manifestBytes);
  const [manifestDigest, configDigest, inspected] = inspectArchive(archive);
  assert.deepEqual([manifestDigest, configDigest], [manifestRecord.digest, configRecord.digest]);
  assert.equal(imageLabels(inspected, revision(12)), revision(12));
  assert.throws(() => imageLabels(inspected, revision(13)), /another revision/u);
  const compressed = join(directory, 'web.tar.gz');
  await writeFile(compressed, gzipSync(await readFile(archive)));
  assert.deepEqual(inspectArchive(compressed), [manifestDigest, configDigest, inspected]);
  await writeArchive(manifestBytes.toString('utf8').replace('layers', 'config'));
  assert.throws(() => inspectArchive(archive), /blob mismatch/u);
});

test('устаревший HEAD не допускает записей в реестр', t => {
  const registry = fakeRegistry();
  t.mock.method(registry, 'head', () => revision(11));
  const oras = t.mock.method(registry, 'runOras', () => assert.fail('Неожиданная команда ORAS'));
  const upload = t.mock.method(registry, 'uploadImage', () => assert.fail('Неожиданная выгрузка'));
  registry.publish({ revision: revision(10) });
  assert.equal(oras.mock.callCount(), 0);
  assert.equal(upload.mock.callCount(), 0);
});

test('изменённый digest принятого образа запрещает запись в реестр', t => {
  const registry = fakeRegistry();
  const rev = revision(10);
  t.mock.method(registry, 'head', () => rev);
  t.mock.method(registry, 'resolve', () => digest(2));
  const oras = t.mock.method(registry, 'runOras', () => assert.fail('Неожиданная команда ORAS'));
  const upload = t.mock.method(registry, 'uploadImage', () => assert.fail('Неожиданная выгрузка'));
  assert.throws(() => registry.publish({ revision: rev, webStage: `ci-${rev}-82-1`, webDigest: digest(1) }),
    /differs from the image accepted/u);
  assert.equal(oras.mock.callCount(), 0);
  assert.equal(upload.mock.callCount(), 0);
});

test('проверяет образ предыдущей попытки того же прогона и отклоняет чужой прогон', t => {
  const registry = fakeRegistry();
  const rev = revision(10);
  const resolve = t.mock.method(registry, 'resolve', () => digest(1));
  const labels = t.mock.method(registry, 'remoteImageLabels', () => rev);
  assert.throws(() => registry.verifyStagedWeb(rev, `ci-${rev}-83-1`, digest(1)), /does not belong/u);
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal(registry.verifyStagedWeb(rev, `ci-${rev}-82-1`, digest(1)), digest(1));
  assert.deepEqual(calls(labels), [[WEB, digest(1), { revision: rev }]]);
});

test('сверяет платформу, ревизию и digest и публикует точный тег прогона', t => {
  const registry = fakeRegistry();
  const rev = revision(10);
  const config = imageConfig(rev);
  const inspect = t.mock.method(registry, 'inspectArchive', () => [digest(2), digest(3), config]);
  const output = t.mock.method(registry, 'output', () => {});
  const upload = t.mock.method(registry, 'uploadImage', () => {});
  assert.throws(() => registry.stageWeb(rev, 'web.tar', digest(1)), /differs from the image accepted/u);
  inspect.mock.mockImplementationOnce(() => [digest(2), digest(3), { ...config, architecture: 'arm64' }]);
  assert.throws(() => registry.stageWeb(rev, 'web.tar', digest(2)), /Unexpected image platform/u);
  assert.equal(upload.mock.callCount(), 0);
  registry.stageWeb(rev, 'web.tar', digest(2));
  const tag = `ci-${rev}-82-2`;
  assert.deepEqual(calls(upload), [['web.tar', WEB, tag, digest(2)]]);
  assert.deepEqual(calls(output), [['tag', tag]]);
  assert.equal(onlyManaged([`sha-${rev}`, tag], WEB), true);
});

test('pull request не публикует даже образ с совпадающим digest', t => {
  const registry = fakeRegistry({ env: { ...trustedRun(), GITHUB_EVENT_NAME: 'pull_request' } });
  const upload = t.mock.method(registry, 'uploadImage', () => assert.fail('Неожиданная выгрузка'));
  assert.throws(() => registry.stageWeb(revision(10), 'web.tar', digest(2)), /trusted main push/u);
  assert.equal(upload.mock.callCount(), 0);
});

test('очистка BuildKit удаляет только старые нетегированные манифесты кэша', t => {
  const registry = fakeRegistry();
  const stable = digest(99);
  const active = [1, digest(1), ['web'], old];
  const obsolete = [2, digest(2), [], old];
  const snapshot = [active, obsolete, [3, digest(3), ['keep'], old], [4, digest(4), [], recent], [5, digest(5), [], old]];
  const path = `${versionPath(CACHE)}/2`;
  t.mock.method(registry, 'resolve', packageName => packageName === CACHE ? active[1] : stable);
  t.mock.method(registry, 'versions', () => snapshot);
  t.mock.method(registry, 'manifestBytes', (_packageName, ref) => ref === obsolete[1]
    ? { mediaType: IMAGE_TYPE, config: { mediaType: BUILDKIT_CACHE_TYPE }, layers: [{ size: 40 }] }
    : { mediaType: IMAGE_TYPE, config: { mediaType: 'application/json' }, layers: [] });
  const github = t.mock.method(registry, 'github', (...args) => {
    if (args.length === 1) {
      assert.deepEqual(args, [path]);
      return metadata(obsolete);
    }
    assert.deepEqual(args, ['--method', 'DELETE', path]);
    return Buffer.alloc(0);
  });
  registry.cleanupBuildCache(true, { stable, validUntil: now + minute });
  assert.deepEqual(calls(github), [[path], ['--method', 'DELETE', path]]);
});

test('истечение окна приёмки запрещает удалить кэш и без кандидатов на удаление релизов', async t => {
  const stable = digest(4);
  const validUntil = now + minute;
  let time = now;
  const registry = fakeRegistry({ now: () => time });
  const active = [1, digest(1), ['web'], old];
  const obsolete = [2, digest(2), [], old];
  const snapshot = {
    [RELEASE]: [version(4, ['stable'])], [WEB]: [version(104)], [OPENCODE]: [version(202)], [CACHE]: [active, obsolete],
  };
  const window = t.mock.method(registry, 'productionFingerprints', async () => [[retentionFingerprint(stable)], validUntil]);
  t.mock.method(registry, 'versions', packageName => snapshot[packageName]);
  t.mock.method(registry, 'resolve', (packageName, ref) => {
    if (packageName === CACHE && ref === 'web') return active[1];
    if (packageName === RELEASE && ref === 'stable') return stable;
    return ref;
  });
  t.mock.method(registry, 'readRelease', releasePayload);
  t.mock.method(registry, 'manifestBytes', (packageName, ref) => {
    assert.deepEqual([packageName, ref], [CACHE, obsolete[1]]);
    return { mediaType: IMAGE_TYPE, config: { mediaType: BUILDKIT_CACHE_TYPE }, layers: [] };
  });
  const path = `${versionPath(CACHE)}/2`;
  const github = t.mock.method(registry, 'github', (...args) => {
    if (args[0] !== path) return Buffer.alloc(0);
    time = validUntil + 1;
    return metadata(obsolete);
  });
  await main(['cleanup', '--apply'], registry);
  assert.deepEqual(calls(window), [[now]]);
  assert.deepEqual(calls(github), [[path]]);
});
