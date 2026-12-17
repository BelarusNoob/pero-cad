import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, pdf: { type: 'string' },
  furniture: { type: 'string' }, reference: { type: 'string' }, 'b3d-out': { type: 'string' },
  'control-scale': { type: 'boolean', default: false } } });
assert.ok(values['base-url'] && values.pdf && values.furniture && values.reference, 'Укажите --base-url, --pdf, --furniture и --reference.');
const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') :
  process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = '[data-model-phase="ready"]';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  assert.equal((await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения' }).fill('Приёмка комнаты и мебели по трём источникам');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  await stage.locator(ready).waitFor({ timeout: 45_000 });
  const projectId = new URL(page.url()).searchParams.get('planner');
  assert.ok(projectId && projectId !== 'list');
  const api = `${base}/api/web/cad/planner/projects/${projectId}`;
  const project = async () => (await (await context.request.get(api)).json()).project;
  const initial = (await project()).revision;
  await page.getByRole('toolbar', { name: 'Инструменты конструктора' }).getByRole('button', { name: 'ИИ', exact: true }).click();
  const panel = page.getByRole('complementary', { name: /ИИ.?помощник/u });

  async function attach(label, kind, file) {
    const slot = panel.getByRole('group', { name: label, exact: true });
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === api + '/sources' && response.request().method() === 'POST'),
      slot.locator('input[type="file"]').setInputFiles(file),
    ]);
    assert.equal(response.status(), 201, await response.text());
    const attached = await response.json();
    assert.equal(attached.source.kind, kind);
    assert.equal(attached.source.sha256, sha256(await readFile(file)));
    return { ...attached, slot };
  }

  const room = await attach('План помещения', 'room-plan', values.pdf);
  assert.equal(room.source.pageCount, 2);
  const [selected] = await Promise.all([
    page.waitForResponse(response => response.url() === `${api}/sources/${room.source.id}/renditions` && response.request().method() === 'POST'),
    room.slot.getByRole('combobox', { name: /Страница/u }).selectOption('2'),
  ]);
  assert.equal(selected.status(), 200, await selected.text());
  room.rendition = (await selected.json()).rendition;
  const furniture = await attach('Схема мебели', 'furniture-diagram', values.furniture);
  const reference = await attach('Референс', 'reference', values.reference);
  assert.equal(furniture.source.mimeType, 'image/png');
  assert.equal(reference.source.mimeType, 'image/jpeg');
  for (const attached of [room, furniture, reference]) {
    await attached.slot.and(page.locator('[data-attachment-stage="ready"]')).waitFor();
    const original = await context.request.get(base + attached.source.originalUrl);
    assert.equal(sha256(await original.body()), attached.source.sha256);
  }

  const instruction = 'Построй комнату по выбранной странице плана. Расставь мебель и технику по схеме. ' +
    'Подбери фасады по внешнему виду референса. Используй размеры и положение из чертежей.';
  const typed = values['control-scale'] ? instruction + ' Длина задней стены 4200 мм, глубина комнаты 3000 мм. ' +
    'Окно на задней стене, отступ 800 мм, ширина 1100 мм, высота 1050 мм, низ 950 мм. ' +
    'Дверь на передней стене, отступ справа 350 мм, ширина 900 мм, высота 2100 мм. ' +
    'Мебель вдоль задней стены, отступ слева 1500 мм. Ширина модуля под духовку 600 мм. Ширина тумбы под мойку 800 мм. ' +
    'Ширина тумбы с ящиками 600 мм. Высота модулей 900 мм и глубина 620 мм.' : instruction;
  await panel.getByRole('textbox', { name: 'Команда для ИИ' }).fill(typed);
  const [proposed] = await Promise.all([
    page.waitForResponse(response => response.url() === api + '/command-proposal' && response.request().method() === 'POST', { timeout: 310_000 }),
    panel.getByRole('button', { name: 'Получить предложение', exact: true }).click(),
  ]);
  assert.equal(proposed.status(), 200, await proposed.text());
  const candidate = await proposed.json();
  assert.equal(candidate.kind, 'proposal', candidate.message);
  const all = [room, furniture, reference];
  assert.deepEqual(proposed.request().postDataJSON().renditions, all.map(item => item.rendition.id));
  assert.deepEqual(candidate.inferences?.map(item => item.operation), ['planner_room_plan', 'planner_furniture_plan']);
  assert.ok(candidate.inferences.every(item => item.modelId === 'deepseek-v4.1-flash'));
  await stage.locator(`${ready}[data-model-revision="${candidate.id}"]`).waitFor({ timeout: 45_000 });
  assert.equal(await stage.locator('.viewport-host').count(), 1);
  assert.deepEqual((await project()).revision, initial);
  const previewGlb = await (await context.request.get(`${api}/proposals/${candidate.id}/glb`)).body();
  const [applied] = await Promise.all([
    page.waitForResponse(response => response.url() === `${api}/proposals/${candidate.id}/apply` && response.request().method() === 'POST'),
    panel.getByRole('button', { name: 'Применить предложение', exact: true }).click(),
  ]);
  assert.equal(applied.status(), 201, await applied.text());
  const { project: { revision } } = await applied.json();
  assert.deepEqual([revision.snapshot.room.widthMm, revision.snapshot.room.depthMm], [4200, 3000]);
  assert.equal(revision.snapshot.room.openings.length, 2);
  assert.deepEqual(revision.snapshot.blocks.map(block => [block.templateId, block.wall, block.offsetMm,
    block.dimensions.widthMm, block.dimensions.heightMm, block.dimensions.depthMm]), [
    ['appliance-base', 'back', 1500, 600, 900, 620], ['sink-base', 'back', 2100, 800, 900, 620], ['base-drawers', 'back', 2900, 600, 900, 620],
  ]);
  assert.deepEqual(revision.snapshot.sourceInputs, all.map(item => ({ sourceId: item.source.id, renditionId: item.rendition.id,
    kind: item.source.kind, page: item.rendition.page, sourceSha256: item.source.sha256 })));
  for (const attached of all) await attached.slot.and(page.locator('[data-attachment-stage="empty"]')).waitFor();
  await panel.getByText('Исходники проекта', { exact: true }).click();
  for (const attached of all) assert.equal(await panel.getByRole('link', { name: attached.source.name, exact: true }).getAttribute('href'), attached.source.originalUrl);
  assert.ok(revision.snapshot.appearance.length >= 3, 'Референс изменил фасады из связанных блоков');
  assert.equal(new Set(revision.snapshot.appearance.map(part => part.decorId)).size, 1);
  const decorId = revision.snapshot.appearance[0].decorId;
  let stock;
  for (let offset = 0; !stock;) {
    const listing = await context.request.get(`${base}/api/web/decors?category=wood&limit=120&offset=${offset}`);
    assert.equal(listing.status(), 200);
    const { items, total } = await listing.json();
    stock = items.find(decor => decor.id === decorId);
    offset += items.length;
    if (!items.length || offset >= total) break;
  }
  assert.ok(stock, 'Подобран реальный древесный декор из каталога');
  assert.ok((await (await context.request.get(`${api}/revisions/${revision.id}/glb`)).body()).equals(previewGlb));

  await panel.getByRole('textbox', { name: 'Команда для ИИ' }).fill('Измени только высоту потолка на 2700 мм, сохрани мебель и все проёмы.');
  const [following] = await Promise.all([
    page.waitForResponse(response => response.url() === api + '/command-proposal' && response.request().method() === 'POST', { timeout: 125_000 }),
    panel.getByRole('button', { name: 'Получить предложение', exact: true }).click(),
  ]);
  assert.equal(following.status(), 200, await following.text());
  assert.equal(following.request().postDataJSON().renditions, undefined, 'Следующая текстовая команда не отправляет прежние вложения');
  const followup = await following.json();
  assert.equal(followup.kind, 'proposal', followup.message);
  assert.equal(followup.inference?.operation, 'planner_commands');
  await stage.locator(`${ready}[data-model-revision="${followup.id}"]`).waitFor({ timeout: 45_000 });
  const [updated] = await Promise.all([
    page.waitForResponse(response => response.url() === `${api}/proposals/${followup.id}/apply` && response.request().method() === 'POST'),
    panel.getByRole('button', { name: 'Применить предложение', exact: true }).click(),
  ]);
  assert.equal(updated.status(), 201, await updated.text());
  const { project: { revision: finalRevision } } = await updated.json();
  assert.equal(finalRevision.snapshot.room.heightMm, 2700);
  assert.deepEqual(finalRevision.snapshot.sourceInputs, revision.snapshot.sourceInputs);
  assert.deepEqual(finalRevision.snapshot.blocks, revision.snapshot.blocks);
  assert.deepEqual(finalRevision.snapshot.appearance, revision.snapshot.appearance);

  await panel.getByRole('button', { name: /Закрыть ИИ.?помощник/u }).click();
  await stage.locator(`${ready}[data-model-revision="${finalRevision.id}"]`).waitFor({ timeout: 45_000 });
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать B3D', exact: true }).click();
  const native = await readFile(await (await downloading).path());
  assert.equal(native.subarray(0, 4).toString('ascii'), 'BZ85');
  if (values['b3d-out']) await writeFile(values['b3d-out'], native, { flag: 'wx' });
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-vision-furniture', base, project: projectId, revision: finalRevision.id, visionRevision: revision.id,
    room: [4200, 3000], recognizedBlocks: 3, decorId, sourceSha256: all.map(item => item.source.sha256), inference: candidate.inferences,
    glbSha256: sha256(previewGlb), b3dSha256: sha256(native), status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
