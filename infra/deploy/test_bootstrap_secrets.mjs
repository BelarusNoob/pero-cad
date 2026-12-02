import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootstrapSecrets } from './bootstrap-secrets.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, staging = false) {
  const root = await mkdtemp(join(tmpdir(), 'pero-bootstrap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = staging ? 'pero-cad-staging' : 'pero-cad';
  const secrets = join(root, 'secrets');
  const run = overrides => bootstrapSecrets({ root, staging, host, uid: 0, ...overrides });
  return { root, secrets, run };
}

async function contents(directory, name) {
  return readFile(join(directory, name), 'utf8');
}

function settings(text) {
  return Object.fromEntries([...text.matchAll(/^([A-Z_]+)=(.*)$/gmu)].map(([, name, value]) => [name, value]));
}

async function snapshot(directory) {
  const names = await readdir(directory);
  return Object.fromEntries(await Promise.all(names.map(async name => [name, hash(await contents(directory, name))])));
}

async function assertMode(path, expected) {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, expected);
}

for (const staging of [false, true]) {
  const tier = staging ? 'staging' : 'production';
  test(`создаёт закрытые учётные данные ${tier} и сохраняет их при повторном запуске`, async t => {
    const { root, secrets, run } = await fixture(t, staging);
    const invitations = staging ? ['staging-tester'] : ['engineer', 'acceptance'];
    assert.equal(await run(), `New private service credentials and ${invitations.length} invitation(s) created.`);
    assert.deepEqual((await readdir(secrets)).sort(), [
      'db.env', 'opencode.env', 'web.env', ...invitations.map(name => `${name}.invite`),
    ].sort());
    for (const name of await readdir(secrets)) await assertMode(join(secrets, name), 0o600);
    for (const folder of ['secrets', 'state', 'reports']) await assertMode(join(root, folder), 0o700);
    await assertMode(join(root, 'textures'), 0o755);

    const db = settings(await contents(secrets, 'db.env'));
    const sidecar = settings(await contents(secrets, 'opencode.env'));
    const web = settings(await contents(secrets, 'web.env'));
    assert.equal(db.POSTGRES_DB, staging ? 'pero_cad_staging' : 'pero_cad');
    assert.equal(web.POSTGRES_DB, db.POSTGRES_DB);
    assert.equal(web.PUBLIC_API_URL, staging ? 'https://cad-staging.peromebel.by' : 'https://cad.peromebel.by');
    assert.equal(web.BAZIS_WEB_SESSION_SECURE, '1');
    assert.equal(web.PERO_OPENCODE_PROTOCOL, '2');
    assert.equal(web.PERO_OPENCODE_USERNAME, 'opencode');
    assert.equal(sidecar.OPENCODE_SERVER_USERNAME, 'opencode');
    assert.equal(web.OPENCODE_GO_REASONING_EFFORT, 'max');
    assert.equal(hash(web.POSTGRES_PASSWORD), hash(db.POSTGRES_PASSWORD));
    assert.equal(hash(web.PERO_OPENCODE_PASSWORD), hash(sidecar.OPENCODE_PASSWORD));
    assert.equal(hash(web.PERO_OPENCODE_PASSWORD), hash(sidecar.OPENCODE_SERVER_PASSWORD));
    const tokens = await Promise.all(invitations.map(async name => (await contents(secrets, `${name}.invite`)).trim()));
    const generated = [db.POSTGRES_PASSWORD, sidecar.OPENCODE_PASSWORD, web.MASTER_KEY, web.ADMIN_PASSWORD, ...tokens];
    assert(generated.every(token => /^[a-f0-9]{64}$/u.test(token)), 'После bootstrap ожидаются только 32-байтовые секреты');
    assert.equal(new Set(generated).size, generated.length);
    assert.equal(hash(web.BAZIS_WEB_INVITES), hash(invitations.map((name, i) => `${name}:${tokens[i]}`).join(',')));

    const oldTime = new Date('2026-01-02T03:04:05.000Z');
    await utimes(join(secrets, 'web.env'), oldTime, oldTime);
    const timeBefore = (await stat(join(secrets, 'web.env'))).mtimeMs;
    const before = await snapshot(secrets);
    assert.equal(await run(), 'Existing credentials retained; OpenCode V2 authentication configured.');
    assert.deepEqual(await snapshot(secrets), before);
    assert.equal((await stat(join(secrets, 'web.env'))).mtimeMs, timeBefore);
  });
}

async function legacyInstallation(secrets, { sidecarPassword, webPassword = sidecarPassword, sidecarKey = 'OPENCODE_SERVER_PASSWORD' }) {
  await mkdir(secrets);
  const files = {
    'db.env': 'POSTGRES_DB=pero_cad\nPOSTGRES_PASSWORD=fixture-db\n',
    'opencode.env': `# Сохранённая конфигурация\n${sidecarKey}=${sidecarPassword}\nUNRELATED_SETTING=preserve=exactly\n`,
    'web.env': `# Миграция V2 меняет только известные ключи\nPERO_OPENCODE_PASSWORD=${webPassword}\nPERO_OPENCODE_PROTOCOL=1\nEXTRA_WEB_KEY=preserve=exactly\n`,
    'engineer.invite': 'fixture-engineer\n',
    'acceptance.invite': 'fixture-acceptance\n',
    'go.env': 'OPENCODE_GO_API_KEY=fixture-operator-key\n',
  };
  for (const [name, data] of Object.entries(files)) await writeFile(join(secrets, name), data, { mode: 0o600 });
}

test('переносит прежнее имя пароля в V2 и сохраняет остальные секреты побайтно', async t => {
  const { secrets, run } = await fixture(t);
  const password = 'legacy=internal=fixture';
  await legacyInstallation(secrets, { sidecarPassword: password });
  const before = await snapshot(secrets);
  assert.equal(await run(), 'Existing credentials retained; OpenCode V2 authentication configured.');
  const after = await snapshot(secrets);
  for (const file of ['db.env', 'go.env', 'acceptance.invite', 'engineer.invite']) assert.equal(after[file], before[file]);

  const sidecarText = await contents(secrets, 'opencode.env');
  const webText = await contents(secrets, 'web.env');
  const sidecar = settings(sidecarText);
  const web = settings(webText);
  assert.equal(hash(sidecar.OPENCODE_PASSWORD), hash(password));
  assert.equal(hash(sidecar.OPENCODE_SERVER_PASSWORD), hash(password));
  assert.equal(hash(web.PERO_OPENCODE_PASSWORD), hash(password));
  assert.equal(web.PERO_OPENCODE_PROTOCOL, '2');
  assert.equal(web.PERO_OPENCODE_USERNAME, 'opencode');
  assert.equal(sidecar.OPENCODE_SERVER_USERNAME, 'opencode');
  assert(sidecarText.includes('# Сохранённая конфигурация\n'));
  assert.equal(sidecar.UNRELATED_SETTING, 'preserve=exactly');
  assert.equal(web.EXTRA_WEB_KEY, 'preserve=exactly');
  await assertMode(join(secrets, 'opencode.env'), 0o600);
  await assertMode(join(secrets, 'web.env'), 0o600);
  await run();
  assert.deepEqual(await snapshot(secrets), after);
});

test('отклоняет несовпадающий пароль до изменения файлов', async t => {
  const { secrets, run } = await fixture(t);
  await legacyInstallation(secrets, { sidecarPassword: 'fixture-sidecar', webPassword: 'fixture-web', sidecarKey: 'OPENCODE_PASSWORD' });
  const before = await snapshot(secrets);
  await assert.rejects(() => run(), { message: 'The configured sidecar and backend passwords differ.' });
  assert.deepEqual(await snapshot(secrets), before);
});

test('отклоняет частичный набор секретов без дозаписи отсутствующих файлов', async t => {
  const { secrets, run } = await fixture(t, true);
  await mkdir(secrets);
  await writeFile(join(secrets, 'db.env'), 'POSTGRES_PASSWORD=fixture-db\n', { mode: 0o600 });
  const before = await snapshot(secrets);
  await assert.rejects(() => run(), /Partial secret initialization/u);
  assert.deepEqual(await snapshot(secrets), before);
});

test('проверяет root и имя площадки прежде, чем создавать каталоги', async t => {
  const { root, run } = await fixture(t, true);
  const forbidden = join(root, 'forbidden');
  await assert.rejects(() => run({ root: forbidden, host: 'pero-cad' }), /Run inside pero-cad-staging as root/u);
  await assert.rejects(() => run({ root: forbidden, uid: 1000 }), /Run inside pero-cad-staging as root/u);
  await assert.rejects(() => stat(forbidden), { code: 'ENOENT' });
});
