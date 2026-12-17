import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, pdf: { type: 'string' }, unscaled: { type: 'string' },
  'control-scale': { type: 'boolean', default: false } } });
assert.ok(values['base-url'] && values.pdf && values.unscaled, 'Укажите --base-url, --pdf и --unscaled.');
const target = new URL(values['base-url']);
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) && target.protocol === 'http:';
const staging = target.hostname === 'cad-staging.peromebel.by' && target.protocol === 'https:' && !target.port;
assert.ok((local || staging) && !target.username && !target.password, 'Используйте HTTPS staging или локальный стенд.');
const base = target.origin;
const invite = (process.env.PERO_ACCEPTANCE_INVITE_FILE ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') :
  process.env.PERO_ACCEPTANCE_INVITE ?? '').trim();
assert.ok(invite, 'Укажите приглашение стенда.');
const pdf = await readFile(values.pdf);
const pdfSha256 = createHash('sha256').update(pdf).digest('hex');
const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = '[data-model-phase="ready"]';

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  assert.equal((await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 })).status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', failure => errors.push(failure.message));
  await page.goto(base);
  await page.getByRole('button', { name: 'Создать проект', exact: true }).click();
  await page.getByRole('textbox', { name: 'Название помещения' }).fill('Приёмка выбранной страницы PDF');
  await page.getByRole('button', { name: 'Создать помещение', exact: true }).click();
  const stage = page.getByRole('region', { name: '3D-конструктор' });
  await stage.locator(ready).waitFor({ timeout: 45_000 });
  const projectId = new URL(page.url()).searchParams.get('planner');
  assert.ok(projectId && projectId !== 'list');
  const api = `${base}/api/web/cad/planner/projects/${projectId}`;
  const project = async () => (await (await context.request.get(api)).json()).project;
  const initial = (await project()).revision;
  const openAi = page.getByRole('toolbar', { name: 'Инструменты конструктора' }).getByRole('button', { name: 'ИИ', exact: true });
  await openAi.click();
  const panel = page.getByRole('complementary', { name: /ИИ.?помощник/u });
  const ask = panel.getByRole('button', { name: 'Получить предложение', exact: true });
  const instruction = panel.getByRole('textbox', { name: 'Команда для ИИ', exact: true });
  const roomSlot = panel.getByRole('group', { name: 'План помещения', exact: true });
  const uploadField = roomSlot.locator('input[type="file"]');
  async function upload(file) {
    const waiting = page.waitForResponse(response => response.url() === api + '/sources' && response.request().method() === 'POST');
    await uploadField.setInputFiles(file);
    const response = await waiting;
    assert.equal(response.status(), 201, await response.text());
    return response.json();
  }
  async function request(text) {
    await instruction.fill(text);
    const waiting = page.waitForResponse(response => response.url() === api + '/command-proposal' &&
      response.request().method() === 'POST', { timeout: 145_000 });
    await ask.click();
    const response = await waiting;
    assert.equal(response.status(), 200, await response.text());
    return { answer: await response.json(), sent: response.request().postDataJSON() };
  }

  const { source, rendition: unselected } = await upload(values.pdf);
  assert.equal(source.pageCount, 2);
  assert.equal(source.sha256, pdfSha256);
  assert.equal(unselected, undefined, 'Для многостраничного документа выбирается страница');
  await roomSlot.and(page.locator('[data-attachment-stage="choosing-page"]')).waitFor();
  const chooser = roomSlot.getByRole('combobox', { name: /Страница/u });
  const pageEndpoint = `${api}/sources/${source.id}/renditions`;
  await Promise.all([
    page.waitForRequest(request => request.url() === pageEndpoint && request.method() === 'POST' && request.postDataJSON().page === 1),
    chooser.selectOption('1'),
  ]);
  const [rendered] = await Promise.all([
    page.waitForResponse(response => response.url() === pageEndpoint && response.request().method() === 'POST' &&
      response.request().postDataJSON().page === 2),
    chooser.selectOption('2'),
  ]);
  assert.equal(rendered.status(), 200, await rendered.text());
  const { rendition } = await rendered.json();
  assert.equal(rendition.page, 2);
  assert.equal(rendition.sourceId, source.id);
  const original = await context.request.get(base + source.originalUrl);
  assert.ok((await original.body()).equals(pdf));
  const pageImage = await context.request.get(base + rendition.previewUrl);
  assert.equal(pageImage.headers()['content-type'], 'image/png');
  assert.equal(createHash('sha256').update(await pageImage.body()).digest('hex'), rendition.sha256);
  const notStaff = await browser.newContext();
  assert.equal((await notStaff.request.get(base + source.originalUrl)).status(), 401);
  await notStaff.close();

  const text = values['control-scale'] ? 'Построй помещение по выбранной странице. Длина задней стены 4200 мм, глубина 3000 мм. ' +
    'Окно на задней стене, отступ 800 мм, ширина 1100 мм, высота 1050 мм, низ 950 мм. ' +
    'Дверь на передней стене, отступ справа 350 мм, ширина 900 мм, высота 2100 мм.' :
    'Построй помещение с окном и дверью по выбранной странице. Используй размеры из плана.';
  const { answer, sent } = await request(text);
  assert.equal(answer.kind, 'proposal', answer.message);
  assert.deepEqual(sent.renditions, [rendition.id]);
  assert.equal(answer.inference?.modelId, 'deepseek-v4.1-flash');
  assert.equal(answer.inference?.operation, 'planner_room_plan');
  await stage.locator(`${ready}[data-model-revision="${answer.id}"]`).waitFor({ timeout: 45_000 });
  assert.deepEqual((await project()).revision, initial);
  const saving = page.waitForResponse(response => response.url() === `${api}/proposals/${answer.id}/apply` && response.request().method() === 'POST');
  await panel.getByRole('button', { name: 'Применить предложение', exact: true }).click();
  const applied = await saving;
  assert.equal(applied.status(), 201, await applied.text());
  const { project: { revision } } = await applied.json();
  assert.deepEqual([revision.snapshot.room.widthMm, revision.snapshot.room.depthMm], [4200, 3000]);
  const window = revision.snapshot.room.openings.find(item => item.kind === 'window');
  const door = revision.snapshot.room.openings.find(item => item.kind === 'door');
  assert.deepEqual([window.wall, window.offsetMm, window.widthMm, window.heightMm, window.bottomMm], ['back', 800, 1100, 1050, 950]);
  assert.deepEqual([door.wall, door.offsetMm, door.widthMm, door.heightMm, door.bottomMm], ['front', 350, 900, 2100, 0]);
  assert.deepEqual(revision.snapshot.sourceInputs, [{ sourceId: source.id, renditionId: rendition.id, kind: 'room-plan', page: 2, sourceSha256: pdfSha256 }]);
  await page.reload();
  await stage.locator(`${ready}[data-model-revision="${revision.id}"]`).waitFor({ timeout: 45_000 });
  await openAi.click();
  await panel.getByText('Исходники проекта', { exact: true }).click();
  assert.equal(await panel.getByRole('link', { name: source.name, exact: true }).getAttribute('href'), source.originalUrl);

  const png = await upload(values.unscaled);
  assert.equal(png.source.mimeType, 'image/png');
  assert.equal(png.rendition.page, 1);
  const unclear = await request('Построй помещение по этому новому плану.');
  assert.equal(unclear.answer.kind, 'clarify', 'Для неподписанного плана требуется контрольное измерение');
  assert.match(unclear.answer.message, /размер|длин|масштаб/iu);
  assert.deepEqual((await project()).revision, revision);
  assert.deepEqual(errors, [], 'Исключения JavaScript в браузере');
  console.log(JSON.stringify({ scenario: 'cad-room-plan-source', base, project: projectId, revision: revision.id, pdfSha256,
    page: 2, pageSwitchChecked: true, dimensions: [4200, 3000], openings: 2, clarifiedScale: true, inference: answer.inference, status: 'passed' }));
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replaceAll(invite, '[скрыто]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
