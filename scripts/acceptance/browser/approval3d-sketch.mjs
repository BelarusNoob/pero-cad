// Подменяем только ответ HTTP. Геометрию реального экспортёра проверяет отдельный интеграционный тест.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { makeWorkshopB3dFixture } from '../fixtures/workshop-b3d.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const failures = [
  [409, 'Эскиз B3D уже готовится. Дождитесь окончания выгрузки.'],
  [422, 'Возможно пересечение деталей в закрытом виде или при открывании. Проверьте и уточните геометрию модели.'],
  [503, 'Экспортёр B3D временно недоступен. Повторите скачивание позже.'],
];

export async function verifySketch({ page, dialog, endpoint, revision, otherId, close, verifyLayout }) {
  const { number, id, scene } = revision;
  const url = endpoint + '/revisions/' + id + '/sketch.b3d';
  const name = 'ЭСКИЗ-редакция-' + number + '.b3d';
  const body = makeWorkshopB3dFixture({ panels: number, references: 0, omittedCuts: 0 });
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="SKETCH-rev-${number}.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Pero-Sketch-Kind': 'approval-sketch',
    'X-Pero-Sketch-Revision': id,
    'X-Pero-Sketch-Sha256': sha256(body),
    'X-Pero-Sketch-Parts': String(scene.parts.length),
    'X-Pero-Sketch-Motions': String(scene.motions.length),
    'X-Pero-Sketch-Warnings': otherId ? 'incomplete=1,radii=35,extruded=2,turned=3' : 'incomplete=0,radii=0,extruded=0,turned=0',
  };
  const sketch = dialog.locator('.approval-sketch');
  const summary = sketch.locator(':scope > summary');
  const save = sketch.getByRole('button', { name: 'Скачать эскиз B3D', exact: true });
  const alert = sketch.getByRole('alert');
  const success = sketch.getByRole('status');
  let requests = 0;
  let clicks = 0;
  let respond;
  await page.route(url, route => {
    requests++;
    const reply = respond;
    respond = undefined;
    return reply ? reply(route) : route.abort('failed');
  });

  async function start() {
    // Удерживаем ответ до проверки блокировки повторного нажатия.
    clicks++;
    const pending = Promise.withResolvers();
    respond = route => pending.promise.then(reply => reply ? route.fulfill(reply) : route.abort('failed'));
    const [request] = await Promise.all([page.waitForRequest(url), save.click()]);
    assert.ok(await sketch.getByRole('button').isDisabled());
    assert.equal(request.method(), 'GET');
    return pending.resolve;
  }
  assert.ok(await summary.isVisible(), 'Для сохранённой редакции доступен эскиз до подтверждения эталона');
  assert.match(await summary.innerText(), /Эскиз B3D/);
  assert.ok(!await save.isVisible());
  await summary.click();
  await save.waitFor();
  assert.match(await sketch.innerText(), new RegExp('редакци[яи] ' + number, 'i'));
  assert.match(await sketch.innerText(), /присадк/i);
  if (otherId) await page.setViewportSize({ width: 320, height: 844 });
  const details = sketch.getByText('Что переносится в БАЗИС', { exact: true });
  await details.click();
  assert.match(await sketch.innerText(), /свойствах групп/);
  assert.match(await sketch.innerText(), /плоскости контура/);
  if (otherId) await verifyLayout('sketch-details');
  await details.click();
  const opening = sketch.getByText('Как проверить анимацию в БАЗИС 10', { exact: true });
  if (scene.motions.length) {
    await opening.click();
    assert.match(await sketch.innerText(), /средней кнопкой мыши/);
    assert.match(await sketch.innerText(), /ещё раз/);
    if (otherId) await verifyLayout('sketch-opening');
    await opening.click();
  } else assert.equal(await opening.count(), 0);
  assert.equal(requests, 0, 'Открытие сведений запустило экспорт');

  if (otherId) {
    const corrupt = Buffer.from(body);
    corrupt[0] = 0;
    for (const [response, message] of [
      ...failures.map(([status, error]) => [{ status, json: { error } }, error]),
      [null],
      [{ status: 206, body, headers }],
      [{ body: corrupt, headers: { ...headers, 'X-Pero-Sketch-Sha256': sha256(corrupt) } }],
      ...[
        { 'X-Pero-Sketch-Revision': otherId },
        { 'X-Pero-Sketch-Sha256': '0'.repeat(64) },
        { 'X-Pero-Sketch-Parts': String(scene.parts.length + 1) },
        { 'X-Pero-Sketch-Motions': String(scene.motions.length + 1) },
        { 'X-Pero-Sketch-Warnings': 'incomplete=0,radii=0,extruded=0,turned=-1' },
        { 'X-Pero-Sketch-Warnings': 'incomplete=1,radii=7,extruded=2,turned=3' },
        { 'Content-Type': 'text/html' },
      ].map(patch => [{ body, headers: { ...headers, ...patch } }]),
    ]) {
      const release = await start();
      await alert.waitFor({ state: 'hidden' });
      release(response);
      await alert.waitFor();
      assert.ok((await alert.innerText()).trim());
      if (message) assert.ok((await alert.innerText()).includes(message));
      assert.ok(!await success.isVisible());
      assert.ok(await save.isEnabled());
      if (response?.status === 422) await verifyLayout('sketch-collision');
    }
  }

  const release = await start();
  const received = page.waitForEvent('download');
  release({ body, headers });
  const file = await received;
  assert.equal(file.suggestedFilename(), name);
  assert.deepEqual(await readFile(await file.path()), body);
  await success.filter({ hasText: name }).waitFor();
  assert.ok(!await alert.isVisible());
  const text = await sketch.innerText();
  for (const warning of ['Детали занимают часть заявленного габарита', 'Автоматическое сглаживание',
    'Тела выдавливания', 'Профили эллипсоидов', '0,001 мм']) {
    assert.equal(text.includes(warning), !!otherId, warning);
  }
  if (otherId) {
    assert.match(text, /Автоматическое сглаживание.+\b35\b/);
    assert.match(text, /Тела выдавливания.+\b2\b/);
    assert.match(text, /Профили эллипсоидов.+\b3\b/);
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, scheme);
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
        await sketch.evaluate(el => el.scrollIntoView({ block: 'center' }));
        assert.ok(await sketch.evaluate(el => [el, ...el.querySelectorAll('button, summary, p, li')]
          .every(item => item.scrollWidth <= item.clientWidth)), 'Обрезан текст эскиза на ' + width);
        await verifyLayout('sketch-' + scheme);
      }
    }
  }

  const finish = await start();
  const cancelled = page.waitForEvent('requestfailed', req => req.url() === url);
  if (close) await close();
  else await summary.click();
  finish({ body, headers });
  await cancelled;
  if (!close) {
    await summary.click();
    await save.waitFor();
    assert.ok(!await success.isVisible());
    assert.ok(!await alert.isVisible());
    await summary.click();
  }
  assert.equal(requests, clicks, 'Дополнительные обращения к экспортёру');
  await page.unroute(url);
}
