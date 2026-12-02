import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authorizeOriginalRetry } from './authorize-original-retry.mjs';

const minute = 60_000;
const now = Date.parse('2026-12-02T10:00:00.000Z');
const revision = 'a'.repeat(40);
const project = '11111111-2222-3333-4444-555555555555';
const turn = '11111111-2222-3333-4444-666666666666';
const requestHash = 'b'.repeat(64);
const image = `ghcr.io/belarusnoob/pero-cad-web@sha256:${'c'.repeat(64)}`;
const caseKey = 'approved-case';
const owner = 'employee:fixture';
const prompt = 'Сверить пример.\nПодтвердить основание.';
const files = [{ name: 'first.png', sha256: 'd'.repeat(64) }, { name: 'second.pdf', sha256: 'e'.repeat(64) }];
const expected = { rules: [{ label: 'основание', roles: ['front'], count: 1 }] };
const signedDimensions = { widthMm: 700 };
const visibleProof = { version: 1, regions: [{ part: 'основание' }] };
const proofName = 'visible-fixture.json';
const proofBytes = JSON.stringify(visibleProof);
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pero-original-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const verification = join(root, 'verification');
  const referenceDir = join(root, 'state', 'reference-suite');
  await mkdir(verification);
  await mkdir(referenceDir, { recursive: true });
  const permit = join(verification, 'owner-retry.json');
  const release = { revision, web: image, ...options.release };
  const transaction = { phase: 'testing', release, ...options.transaction };
  await writeFile(join(root, 'state', 'watch.json'), JSON.stringify({ transaction }));
  const approved = { key: caseKey, prompt, files, expected, signedDimensions, visibleProof: proofName,
    visibleProofSha256: hash(proofBytes), ...options.approved };
  await writeFile(join(referenceDir, 'manifest.json'), JSON.stringify({ cases: options.cases ?? [approved] }));
  await writeFile(join(referenceDir, proofName), proofBytes);

  const stored = { owner, hash: requestHash, text: prompt.replaceAll('\n', '\r\n'), model: 'opencode-go/glm-5.3-flash',
    status: 'failed', generation: 0, revisions: 0, paused: true,
    files: files.map(({ name, sha256 }) => ({ sha256, name })), ...options.stored };
  const run = t.mock.fn(() => JSON.stringify(stored));
  const chown = t.mock.fn(async (handle, uid, gid) => {
    if (process.getuid?.() === 0) await handle.chown(uid, gid);
  });
  const args = { revision, project, turn, caseKey, generation: 0 };
  const authorize = (command = {}, environment = {}) => authorizeOriginalRetry({ ...args, ...command },
    { root, uid: 0, host: 'pero-cad', run, chown, now: () => now, ...environment });
  return { authorize, permit, verification, run, chown };
}

test('выдаёт разрешение на 40 минут для исходной редакции, владельца и digest образа', async t => {
  const { authorize, permit, run, chown, verification } = await fixture(t);
  const expiresAt = new Date(now + 40 * minute).toISOString();
  const result = await authorize();
  assert.deepEqual(result, { status: 'armed', turnId: turn, generation: 0, expiresAt });
  assert.equal(run.mock.callCount(), 1);
  const [command, args, options] = run.mock.calls[0].arguments;
  assert.equal(command, 'docker');
  assert.deepEqual(args.slice(0, -1), ['exec', 'pero-cad-postgres-1', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'pero', '-d', 'pero_cad', '-c']);
  assert(args.at(-1).includes(`WHERE t.id='${turn}' AND p.id='${project}'`));
  assert(args.at(-1).includes("t.request->>'kind'='chat' AND NOT p.is_demo"));
  assert(args.at(-1).includes('ORDER BY a.position'));
  assert.equal(options.encoding, 'utf8');
  assert.deepEqual(await readdir(verification), ['owner-retry.json']);
  assert.deepEqual(chown.mock.calls.map(call => call.arguments.slice(1)), [[0, 1000]]);
  const permissions = await stat(permit);
  if (process.platform !== 'win32') assert.equal(permissions.mode & 0o777, 0o640);
  if (process.getuid?.() === 0) assert.deepEqual([permissions.uid, permissions.gid], [0, 1000]);
  const saved = JSON.parse(await readFile(permit, 'utf8'));
  assert.deepEqual(saved, { version: 1, image, projectId: project, turnId: turn, generation: 0,
    expiresAt, ownerSha256: hash(owner), requestHash, sourceHashes: files.map(file => file.sha256),
    expected, signedDimensions, visibleProof });
});

test('повтор сохраняет действующее разрешение и продлевает только истёкшее разрешение того же исходника', async t => {
  const { authorize, permit, chown } = await fixture(t);
  const first = await authorize();
  const before = await readFile(permit);
  const second = await authorize({}, { now: () => now + minute });
  assert.deepEqual(second, { ...first, status: 'already-armed' });
  assert.deepEqual(await readFile(permit), before);
  assert.equal(chown.mock.callCount(), 1);

  const later = now + 41 * minute;
  const third = await authorize({}, { now: () => later });
  assert.deepEqual(third, { ...first, expiresAt: new Date(later + 40 * minute).toISOString() });
  assert.equal(chown.mock.callCount(), 2);
});

test('сохраняет другой исходник или повреждённый срок действующего разрешения', async t => {
  const { authorize, permit, chown } = await fixture(t);
  await authorize();
  const saved = JSON.parse(await readFile(permit, 'utf8'));
  const other = JSON.stringify({ ...saved, turnId: '00000000-1111-2222-3333-444444444444' });
  await writeFile(permit, other);
  await assert.rejects(() => authorize({}, { now: () => now + 50 * minute }), /A different original/u);
  assert.equal(await readFile(permit, 'utf8'), other);

  const invalid = JSON.stringify({ ...saved, expiresAt: 'не дата' });
  await writeFile(permit, invalid);
  await assert.rejects(() => authorize(), /Invalid existing expiry/u);
  assert.equal(await readFile(permit, 'utf8'), invalid);
  assert.equal(chown.mock.callCount(), 1);
});

test('отклоняет допустимые для Date.parse подмены срока действующего разрешения', async t => {
  const adjacentExpiry = new Date(now + 20 * minute).toISOString();
  const cases = [
    ['массив вместо строки', [adjacentExpiry]],
    ['строка с одним годом', '2099'],
    ['дата без часового пояса', adjacentExpiry.slice(0, -1)],
    ['невозможная календарная дата', '2026-02-31T10:00:00.000Z'],
    ['срок действия больше часа', new Date(now + 60 * minute + 1).toISOString()],
  ];
  for (const [label, expiresAt] of cases) {
    await t.test(label, async scenario => {
      const { authorize, permit, chown } = await fixture(scenario);
      await authorize();
      const saved = JSON.parse(await readFile(permit, 'utf8'));
      const invalid = JSON.stringify({ ...saved, expiresAt });
      await writeFile(permit, invalid);
      await assert.rejects(() => authorize(), /Invalid existing expiry/u);
      assert.equal(await readFile(permit, 'utf8'), invalid);
      assert.equal(chown.mock.callCount(), 1);
    });
  }
});

test('принимает разрешение с прежним форматом +00:00 ровно на час', async t => {
  const { authorize, permit, chown } = await fixture(t);
  const first = await authorize();
  const saved = JSON.parse(await readFile(permit, 'utf8'));
  const expiresAt = new Date(now + 60 * minute).toISOString().replace(/\.000Z$/u, '.000000+00:00');
  const legacy = JSON.stringify({ ...saved, expiresAt });
  await writeFile(permit, legacy);
  assert.deepEqual(await authorize(), { ...first, status: 'already-armed', expiresAt });
  assert.equal(await readFile(permit, 'utf8'), legacy);
  assert.equal(chown.mock.callCount(), 1);
});

test('вне утверждённой площадки, фазы или ревизии запрос к БД не выполняется', async t => {
  await t.test('проверяет площадку и оператора до запроса', async scenario => {
    const { authorize, run, permit } = await fixture(scenario);
    await assert.rejects(() => authorize({}, { host: 'pero-cad-staging' }), /Use the CT115 deployment operator/u);
    await assert.rejects(() => authorize({}, { uid: 1000 }), /Use the CT115 deployment operator/u);
    await assert.rejects(() => authorize({ revision: `${revision}\n` }), /Invalid pinned original identity/u);
    await assert.rejects(() => authorize({ turn: 'не UUID' }), /Invalid pinned original identity/u);
    await assert.rejects(() => authorize({ generation: -1 }), /Invalid pinned original identity/u);
    assert.equal(run.mock.callCount(), 0);
    await assert.rejects(() => stat(permit), { code: 'ENOENT' });
  });
  const cases = [
    ['фаза выкладки', { transaction: { phase: 'installing' } }, /not in public acceptance/u],
    ['другая ревизия', { release: { revision: 'f'.repeat(40) } }, /not in public acceptance/u],
    ['плавающий тег', { release: { web: 'ghcr.io/belarusnoob/pero-cad-web:stable' } }, /Invalid candidate image/u],
    ['массив вместо digest', { release: { web: [image] } }, /Invalid candidate image/u],
    ['нет одобренного случая', { cases: [] }, /private acceptance corpus/u],
  ];
  for (const [label, options, pattern] of cases) {
    await t.test(label, async scenario => {
      const { authorize, run, permit } = await fixture(scenario, options);
      await assert.rejects(() => authorize(), pattern);
      assert.equal(run.mock.callCount(), 0);
      await assert.rejects(() => stat(permit), { code: 'ENOENT' });
    });
  }
});

test('отклоняет изменения исходника и доказательств до записи файла разрешения', async t => {
  const cases = [
    ['открытый приём', { stored: { paused: false } }, /approved failed generation/u],
    ['успешная редакция уже есть', { stored: { revisions: 1 } }, /approved failed generation/u],
    ['поколение уже изменилось', { stored: { generation: 1 } }, /approved failed generation/u],
    ['приёмочная учётная запись', { stored: { owner: 'employee:acceptance' } }, /named employee/u],
    ['другая модель', { stored: { model: 'another-model' } }, /different model/u],
    ['изменённый текст', { stored: { text: `${prompt} Дополнение` } }, /attachment order differ/u],
    ['другой порядок вложений', { stored: { files: [...files].reverse() } }, /attachment order differ/u],
    ['доказательство вне корпуса', { approved: { visibleProof: '../outside.json' } }, /beside the case manifest/u],
    ['изменённые байты доказательства', { approved: { visibleProofSha256: 'f'.repeat(64) } }, /Visible evidence has changed/u],
    ['требуется отдельная проверка', { approved: { frozenProjection: { version: 1 } } }, /additional before-publication checks/u],
  ];
  for (const [label, options, pattern] of cases) {
    await t.test(label, async scenario => {
      const { authorize, run, permit, chown } = await fixture(scenario, options);
      await assert.rejects(() => authorize(), pattern);
      assert.equal(run.mock.callCount(), 1);
      assert.equal(chown.mock.callCount(), 0);
      await assert.rejects(() => stat(permit), { code: 'ENOENT' });
    });
  }
});

test('при ошибке чтения БД вывод не содержит исходные данные', async t => {
  const { authorize, permit } = await fixture(t);
  const hidden = 'private-fixture-content';
  await assert.rejects(() => authorize({}, { run: () => { throw new Error(hidden); } }),
    error => error.message === 'Could not read the pinned original from PostgreSQL.' && !error.message.includes(hidden));
  await assert.rejects(() => authorize({}, { run: () => hidden }),
    error => error.message === 'Invalid original record from PostgreSQL.' && !error.message.includes(hidden));
  await assert.rejects(() => stat(permit), { code: 'ENOENT' });
});
