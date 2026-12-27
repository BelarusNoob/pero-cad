import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeHtml } from '../../approval3d/viewer.mjs';

const label = 'От наружной грани левой боковины до правого края фасада верхнего ящика в закрытом положении';
const face = n => 'cab.s2.r' + n + '.face';

export function controlDimensions(scene) {
  const dimensions = [
    { id: 'span', label, source: 'drawing', axis: 'x', mm: scene.parts.find(p => p.id === 'cab.back').size[0] - 1.5,
      from: { part: 'cab.left', edge: 'min' }, to: { part: face(3), edge: 'max' } },
    // Номинал в пределах допуска. В кадре должно быть фактическое значение 436,1254.
    { id: 'depth', label: 'Глубина правой боковины', source: 'calculated', axis: 'z', mm: 436.125,
      from: { part: 'cab.right', edge: 'min' }, to: { part: 'cab.right', edge: 'max' } },
    { id: 'seams', label: 'Между швами фасадов', source: 'confirmed', axis: 'y', mm: 700 / 3,
      from: { seam: [face(1), face(2)] }, to: { seam: [face(2), face(3)] } },
  ];
  for (const { id, name, size, role } of scene.parts) {
    if (role === 'handle') continue;
    for (const [i, axis] of ['x', 'y'].entries()) {
      dimensions.push({ id: id + '-' + axis, label: name + (i ? ' по высоте' : ' по ширине'),
        from: { part: id, edge: 'min' }, to: { part: id, edge: 'max' }, source: 'calculated', axis, mm: size[i] });
      if (dimensions.length === 48) return dimensions;
    }
  }
  assert.fail('В модели недостаточно отрезков');
}

export async function verifyNoControls(page) {
  await page.locator('.p3d [aria-label="Контрольные размеры"]').waitFor({ state: 'detached' });
  await page.getByLabel('Трёхмерная модель').waitFor();
  assert.equal(await page.locator('[aria-label="Контрольные размеры"]').count(), 0);
  assert.equal(await page.locator('[data-control-active], [data-control-id], [class*="p3d-control-"]').count(), 0);
  assert.ok(!(await page.locator('.p3d').textContent()).includes(label));
}

// При смене подписи панель меняет высоту. До обработки ResizeObserver
// новый отрезок уже может быть нарисован в прежнем масштабе.
async function waitForControl(page, id) {
  await page.waitForFunction(expected => {
    const svg = document.querySelector('.p3d-lines');
    const canvas = document.querySelector('.p3d canvas');
    return svg.dataset.controlId === expected && canvas.clientHeight > 0
      && svg.viewBox.baseVal.width === canvas.clientWidth
      && svg.viewBox.baseVal.height === canvas.clientHeight;
  }, id);
}

async function layout(page, shot, mode) {
  const screens = [[1440, 900], [844, 390], [390, 844], [320, 844]];
  if (mode === 'html') screens.unshift([480, 240]);
  for (const [width, height] of screens) {
    await page.setViewportSize({ width, height });
    await waitForControl(page, 'span');
    await shot('controls-' + mode + '-' + width);
    const issues = await page.locator('.p3d').evaluate(root => {
      const out = [];
      if (root.scrollWidth > root.clientWidth || document.body.scrollWidth > innerWidth) out.push('Прокрутка');
      if (root.querySelector('canvas').clientHeight < 100) out.push('Слишком мала область 3D');
      for (const el of root.querySelectorAll('button, select, .p3d-control-panel :is(span, p, strong), .p3d-lines text, canvas')) {
        const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
        if (!width || !height) continue;
        if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight || el.scrollWidth > el.clientWidth + 1) {
          out.push('Обрезан ' + el.outerHTML.slice(0, 100));
        }
        if (el.matches('button, select, canvas') && !el.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
          out.push('Перекрыт ' + el.outerHTML.slice(0, 100));
        }
      }
      return out;
    });
    assert.deepEqual(issues, [], mode + ' ' + width + ' ' + issues.join(', '));
  }
}

export async function verifyControls(page, shot) {
  const root = page.locator('.p3d');
  const button = name => root.getByRole('button', { name, exact: true });
  const toggle = button('Контрольные размеры');
  const select = root.getByRole('combobox', { name: 'Выберите замер' });
  const reading = root.getByRole('status');
  const svg = root.locator('.p3d-lines');
  await page.getByLabel('Трёхмерная модель').waitFor();
  assert.ok(await toggle.isVisible(), 'Для редакции с контрольными размерами доступна кнопка «Замеры»');
  await toggle.press('Enter');
  assert.ok(await select.evaluate(el => el === document.activeElement));
  assert.equal(await select.locator('option').count(), 48);
  assert.equal(await root.getAttribute('data-control-active'), 'span');
  assert.match(await reading.innerText(), /С чертежа/);
  assert.doesNotMatch(await reading.innerText(), /Подтверждено/);
  await layout(page, shot, 'web');
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('Следующий замер').click();
  await waitForControl(page, 'depth');
  assert.equal(await svg.textContent(), '436,1254 мм');
  assert.match(await reading.innerText(), /436,1254 мм.*Расчёт/s);
  assert.doesNotMatch(await reading.innerText(), /Подтверждено/);
  await shot('controls-depth');
  await button('Фасад').click();
  await svg.getByText(/Поверните/).waitFor();
  assert.equal(await select.inputValue(), 'depth');
  assert.equal(await svg.locator('line').count(), 0);
  await button('Следующий замер').click();
  await waitForControl(page, 'seams');
  assert.match(await reading.innerText(), /Подтверждено.*Середина шва/s);
  const points = await reading.locator('p').allInnerTexts();
  assert.equal(new Set(points).size, 2, 'Швы с одноимёнными фасадами должны различаться');
  await shot('controls-seams');
  await button('Предыдущий замер').click();
  assert.equal(await select.inputValue(), 'depth');
  await select.selectOption('span');
  await waitForControl(page, 'span');
  // На фасаде боковина и верхний ящик расходятся по высоте на 1/3 от 700 мм.
  // Сама размерная линия горизонтальна и не включает поперечное смещение.
  const projection = () => svg.evaluate(el => {
    const [a, b] = Array.from(el.querySelectorAll('circle'), c => [c.cx.baseVal.value, c.cy.baseVal.value]);
    const axis = el.querySelector('.p3d-control-axis');
    return { dx: b[0] - a[0], dy: a[1] - b[1], length: axis.getTotalLength(), axisDy: axis.y2.baseVal.value - axis.y1.baseVal.value };
  });
  assert.equal(await svg.locator('circle').count(), 2);
  assert.equal(await svg.locator('.p3d-control-axis').count(), 1);
  const first = await projection();
  assert.ok(first.dx > 100 && Math.abs(first.dy / first.dx * 1298.5 - 700 / 3) < 0.01);
  assert.ok(Math.abs(first.axisDy) < 0.01 && Math.abs(first.length - first.dx) < 0.01);
  await button('Отдалить').click();
  await page.waitForFunction(dx => Math.abs(document.querySelector('.p3d-control-axis')?.getTotalLength() - dx * 0.8) < 0.1, first.dx);
  await button('Вписать в экран').click();
  const box = await root.locator('canvas').boundingBox();
  await page.mouse.click(box.x + box.width / 2 + first.dx / 4, box.y + box.height / 2);
  await button('Закрыть всё').waitFor();
  assert.equal(await root.locator('.p3d-list [aria-pressed=true]').count(), 1);
  assert.match(await root.locator('.p3d-list [aria-pressed=true]').textContent(), /Ящик/);
  assert.equal(await root.getAttribute('data-control-active'), null);
  assert.equal(await svg.getAttribute('data-control-id'), null);
  await toggle.click();
  await button('Открыть всё').click();
  assert.ok(!await select.isVisible());
  await toggle.click();
  await waitForControl(page, 'span');
  assert.ok(await button('Открыть всё').isVisible());
  assert.equal(await root.locator('.p3d-list [aria-pressed=true]').count(), 0);
  assert.ok(Math.abs((await projection()).dx - first.dx) < 0.1);
  await page.keyboard.press('Escape');
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  await toggle.click();
  await button('Размеры').click();
  await svg.getByText('Ширина ≈1300 мм').waitFor();
  assert.ok(!await select.isVisible());
  await toggle.click();
  assert.equal(await button('Размеры').getAttribute('aria-pressed'), 'false');
  await select.selectOption('seams');
  await waitForControl(page, 'seams');
}

export async function verifyOffline(browser, scene, output) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    errors.push('Сетевой запрос из автономного файла');
    return route.abort();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  try {
    const local = structuredClone(scene);
    local.parts.find(part => part.id === 'cab.s2.divider').size[1] -= 2 / 3;
    local.controlDimensions = controlDimensions(local);
    await page.setContent(await makeHtml(local));
    await button('Контрольные размеры').click();
    const main = page.locator('main');
    await main.evaluate(el => { el.style.height = '0'; });
    await page.waitForFunction(() => document.querySelector('canvas').clientHeight === 0);
    await main.evaluate(el => { el.style.height = ''; });
    const shot = name => output && page.screenshot({ path: join(output, name + '.png') });
    await layout(page, shot, 'html');
    const toggle = button('Контрольные размеры');
    const reading = page.getByRole('status');
    for (const target of [reading.locator('strong'), reading.getByText(/Левая грань/)]) {
      await target.click();
      await page.keyboard.press('Escape');
      assert.ok(await toggle.evaluate(el => el === document.activeElement));
      assert.ok(!await reading.isVisible());
      await toggle.click();
    }

    // Для дробной высоты средней перегородки на 320 px нет места сбоку от обеих выносок.
    await button('Фасад').click();
    await page.getByLabel('Выберите замер').selectOption('cab.s2.divider-y');
    await waitForControl(page, 'cab.s2.divider-y');
    const svg = page.locator('svg[data-control-id="cab.s2.divider-y"]');
    const badge = await svg.evaluate(el => {
      const { left, right } = el.querySelector('rect').getBoundingClientRect();
      return { text: el.textContent, inside: left >= 0 && right <= innerWidth };
    });
    assert.match(badge.text, /^663,3{8,} мм$/);
    assert.ok(badge.inside);
    await shot('controls-html-vertical-320');
    await button('Закрыть замеры').click();
    assert.ok(await button('Контрольные размеры').evaluate(el => el === document.activeElement));
    await page.goto('about:blank');
    await page.setContent(await makeHtml({ ...scene, controlDimensions: [{ ...scene.controlDimensions[0], mm: 1 }] }));
    await page.getByRole('status').filter({ hasText: /Замеры недоступны/ }).waitFor();
    assert.equal(await button('Контрольные размеры').count(), 0);
    await button('Размеры').click();
    await page.locator('.p3d-lines').getByText('Ширина ≈1300 мм').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
