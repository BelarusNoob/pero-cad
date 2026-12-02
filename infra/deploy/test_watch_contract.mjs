import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as contract from './watch-contract.mjs';

const origin = 'https://ghcr.io';
const repository = 'belarusnoob/pero-cad-release';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const releaseType = 'application/vnd.pero.cad.release.v1+json';
const scope = `repository:${repository}:pull`;
const input = `sha256:${'a'.repeat(64)}`;

function digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function payload(staging = false) {
  const packageName = `ghcr.io/belarusnoob/pero-cad${staging ? '-staging' : ''}`;
  return {
    schemaVersion: 1, revision: 'b'.repeat(40), platform: 'linux/amd64', opencodeInputs: input,
    web: `${packageName}-web@sha256:${'c'.repeat(64)}`, opencode: `${packageName}-opencode@sha256:${'d'.repeat(64)}`,
  };
}

function artifact(value = payload()) {
  const blob = Buffer.from(JSON.stringify(value));
  const manifest = {
    schemaVersion: 2, mediaType: manifestType, artifactType: releaseType,
    layers: [{ mediaType: 'application/json', size: blob.length, digest: digest(blob),
      annotations: { 'org.opencontainers.image.title': 'release.json' } }],
  };
  return { blob, manifest, ...manifestResponse(manifest) };
}

function manifestResponse(manifest) {
  const raw = Buffer.isBuffer(manifest) ? manifest : Buffer.from(JSON.stringify(manifest));
  return { manifestDigest: digest(raw), response: [200, { 'docker-content-digest': digest(raw) }, raw] };
}

function responses(queue) {
  const calls = [];
  const request = async (url, headers, limit) => {
    calls.push({ url, headers: { ...headers }, limit });
    assert(queue.length, 'Неожиданный запрос реестра.');
    return queue.shift();
  };
  return { calls, request };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pero-watch-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('запрашивает только read scope GHCR и снимает Authorization за пределами GHCR', async t => {
  const root = await fixture(t);
  const config = join(root, 'auth.json');
  const auth = Buffer.from('fixture-user:fixture-key').toString('base64');
  await writeFile(config, JSON.stringify({ auths: { 'ghcr.io': { auth } } }));
  const { blob, response, manifestDigest } = artifact();
  const cdn = 'https://immutable-blob.example/package?opaque=fixture';
  const backToRegistry = `${origin}/redirected-blob`;
  const server = responses([
    [401, { 'www-authenticate': `Bearer realm="${origin}/token",service="ghcr.io",scope="${scope}"` }, Buffer.alloc(0)],
    [200, {}, Buffer.from('{"access_token":"fixture-registry-token"}')],
    response,
    [307, { location: cdn }, Buffer.alloc(0)],
    [302, { location: backToRegistry }, Buffer.alloc(0)],
    [200, {}, blob],
  ]);
  const result = await new contract.Registry(config, { request: server.request }).stable();
  assert.deepEqual(result, { manifestDigest, ...payload() });
  assert.deepEqual(server.calls.map(call => call.limit), [262144, 32768, 262144, 16384, 16384, 16384]);
  const [pointer, login, manifest, initialBlob, foreignBlob, returnedBlob] = server.calls;
  assert.equal(pointer.url, `${origin}/v2/${repository}/manifests/stable`);
  assert.deepEqual(pointer.headers, { Accept: manifestType });
  assert.equal(new URL(login.url).pathname, '/token');
  assert.equal(new URL(login.url).searchParams.get('scope'), scope);
  assert.equal(login.headers.Authorization, `Basic ${auth}`);
  assert.equal(manifest.headers.Authorization, 'Bearer fixture-registry-token');
  assert.equal(initialBlob.headers.Authorization, 'Bearer fixture-registry-token');
  assert.equal(foreignBlob.url, cdn);
  assert.equal(returnedBlob.url, backToRegistry);
  assert.deepEqual(foreignBlob.headers, { Accept: 'application/octet-stream' });
  assert.deepEqual(returnedBlob.headers, foreignBlob.headers);
});

test('отклоняет чужой realm, расширенный scope и перенаправление манифеста', async t => {
  for (const [label, response, error] of [
    ['realm', [401, { 'www-authenticate': 'Bearer realm="https://foreign.example/token",service="ghcr.io"' }, Buffer.alloc(0)], /authorization origin/u],
    ['scope', [401, { 'www-authenticate': `Bearer realm="${origin}/token",service="ghcr.io",scope="${scope},push"` }, Buffer.alloc(0)], /authorization scope/u],
    ['redirect', [307, { location: 'https://foreign.example/manifest' }, Buffer.alloc(0)], /Unexpected registry redirect/u],
  ]) {
    await t.test(label, async () => {
      const server = responses([response]);
      await assert.rejects(() => new contract.Registry('not-read', { request: server.request }).stable(), error);
      assert.equal(server.calls.length, 1);
    });
  }
});

test('останавливается перед небезопасным адресом или пятым перенаправлением blob', async t => {
  for (const location of ['http://storage.example/file', 'https://user:pass@storage.example/file', 'https://storage.example:8443/file']) {
    await t.test(location, async () => {
      const { response } = artifact();
      const server = responses([response, [307, { location }, Buffer.alloc(0)]]);
      await assert.rejects(() => new contract.Registry('not-read', { request: server.request }).stable(), /Unsafe blob redirect/u);
      assert.equal(server.calls.length, 2);
    });
  }
  const { response } = artifact();
  const redirects = Array.from({ length: 5 }, (_, i) => [307, { location: `https://storage.example/blob-${i}` }, Buffer.alloc(0)]);
  const server = responses([response, ...redirects]);
  await assert.rejects(() => new contract.Registry('not-read', { request: server.request }).stable(), /GHCR returned HTTP 307/u);
  assert.equal(server.calls.length, 6);
});

test('отклоняет несверенные SHA, недопустимые поля и превышение размера ответа', async t => {
  const { blob, response, manifest } = artifact();
  const foreign = artifact({ ...payload(), web: payload().web.replace('ghcr.io', 'foreign.example') });
  const mismatch = manifestResponse({ ...manifest, annotations: { 'org.opencontainers.image.revision': 'f'.repeat(40) } });
  const fractional = manifestResponse(Buffer.from(JSON.stringify(manifest).replace('"schemaVersion":2', '"schemaVersion":2.0')));
  for (const [label, replies, error] of [
    ['manifest SHA', [[200, { 'docker-content-digest': digest(blob) }, response[2]]], /manifest digest/u],
    ['blob SHA', [response, [200, {}, Buffer.alloc(blob.length, 88)]], /blob failed verification/u],
    ['scope web', [foreign.response, [200, {}, foreign.blob]], /outside the release contract/u],
    ['revision annotation', [mismatch.response, [200, {}, blob]], /revision does not match/u],
    ['integer schema', [fractional.response], /Unexpected OCI release artifact/u],
    ['large manifest', [[200, {}, Buffer.alloc(262145)]], /response is too large/u],
    ['large blob', [response, [200, {}, Buffer.alloc(16385)]], /response is too large/u],
  ]) {
    await t.test(label, async () => {
      const server = responses(replies);
      await assert.rejects(() => new contract.Registry('not-read', { request: server.request }).stable(), error);
    });
  }
});

test('в staging читает свой указатель и отвергает production-пару', async () => {
  const fields = payload(true);
  const { response, blob, manifestDigest } = artifact(fields);
  const server = responses([response, [200, {}, blob]]);
  const registry = new contract.Registry('not-read', { request: server.request, staging: true });
  assert.deepEqual(await registry.atPointer(), { manifestDigest, ...fields });
  assert.equal(server.calls[0].url, `${origin}/v2/belarusnoob/pero-cad-staging-release/manifests/staging`);
  const production = artifact();
  const wrong = responses([production.response, [200, {}, production.blob]]);
  await assert.rejects(() => new contract.Registry('not-read', { request: wrong.request, staging: true }).atPointer(), /outside the release contract/u);
});

test('переиспользует сохранённый релиз после сверки digest манифеста и контракта', async () => {
  const { response, manifestDigest } = artifact();
  const saved = { manifestDigest, ...payload(), mode: 'mini' };
  const server = responses([response, response]);
  const registry = new contract.Registry('not-read', { request: server.request });
  assert.strictEqual(await registry.stable(saved), saved);
  await assert.rejects(() => registry.stable({ ...saved, revision: `${saved.revision}\n` }), /Invalid source revision/u);
  assert.equal(server.calls.length, 2);
  assert.strictEqual(contract.record(saved), saved);
  assert.deepEqual(contract.releaseData(payload()), payload());
  assert.throws(() => contract.releaseData({ ...payload(), tag: 'latest' }), contract.ReleaseError);
  assert.equal(contract.hashBytes('fixture'), digest('fixture'));
  assert.equal(contract.hexHash('fixture'), digest('fixture').slice('sha256:'.length));
  assert.match(contract.now(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/u);
});

test('сохраняет JSON атомарно и убирает подготовленный файл при ошибке замены', async t => {
  const root = await fixture(t);
  const file = join(root, 'watch.json');
  const impossible = join(root, 'directory');
  contract.atomicJson(file, { text: 'шкаф 🪑' });
  assert.equal(await readFile(file, 'utf8'), '{\n  "text": "шкаф 🪑"\n}\n');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  contract.atomicJson(file, { updated: true }, 0o644);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { updated: true });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o644);
  await mkdir(impossible);
  assert.throws(() => contract.atomicJson(impossible, { updated: false }));
  assert.deepEqual((await readdir(root)).sort(), ['directory', 'watch.json']);
});

test('повторяет Python HMAC для Unicode, пробелов, повторных ключей и первого знака равенства', async t => {
  const root = await fixture(t);
  await Promise.all(['state', 'secrets'].map(folder => mkdir(join(root, folder))));
  const key = join(root, 'state', 'fingerprint.key');
  await writeFile(key, Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
  const go = join(root, 'secrets', 'go.env');
  const settings = 'OPENCODE_PROFILE=warm\r\n  OPENCODE_PROFILE = cold=fixture \r\n';
  await Promise.all([
    writeFile(go, settings), writeFile(join(root, 'secrets', 'web.env'), 'PERO_OPENCODE_LABEL=шкаф 🪑\n'),
    writeFile(join(root, 'secrets', 'opencode.env'), 'PROVIDER_MODE=exact\n'),
  ]);
  const expected = 'db44c0086c8bdbb9532588a884bb77b0f240e713e2a4d0e73792b2b7bfa35c82';
  assert.equal(contract.fingerprint(root, input), expected);
  await writeFile(go, `${settings}IRRELEVANT=ignored\n`);
  assert.equal(contract.fingerprint(root, input), expected);
  await writeFile(key, Buffer.alloc(31));
  assert.throws(() => contract.fingerprint(root, input), /Invalid provider fingerprint key/u);
});

test('держит GNU flock на том же inode до завершения async callback', { skip: process.platform !== 'linux' }, async t => {
  const root = await fixture(t);
  const path = join(root, 'watch.lock');
  const alias = join(root, 'alias.lock');
  const conflicting = () => spawnSync('flock', ['-n', '-E', '73', alias, 'true']).status;
  const expected = new Error('Проверочная ошибка watcher');
  await assert.rejects(() => contract.withLock(path, async locked => {
    assert.equal(locked, true);
    await link(path, alias);
    assert.equal(conflicting(), 73);
    assert.equal(await contract.withLock(alias, result => result), false);
    throw expected;
  }), error => error === expected);
  assert.equal(conflicting(), 0);
  assert.equal((await stat(path)).ino, (await stat(alias)).ino);
  assert.equal(await contract.withLock(path, locked => locked), true);
});
