import assert from 'node:assert/strict';
import { wardrobeReferences } from '../fixtures.mjs';
import { followProjectLink } from './driver.mjs';

const originTurn = 'ca1736cc-a6e2-458d-95fc-3ed313536a2f';
const reviewId = 'd1b17c02-16e0-4d4a-a421-72bd05de8ca1';
const revisionId = '0b5f0569-e1ed-4265-af6a-c3f9d18937d3';
const modelId = 'opencode-go/glm-5.3-flash';
const correction = 'Да, но высота должна быть 2450 мм.';
const numericCorrection = 'Высота 2450 мм.';
const originals = wardrobeReferences(2).slice(0, 2);
const photo = wardrobeReferences(3)[0];
const pathFor = project => `/api/web/projects/${project.id}`;
const review = (version, state) => ({ id: reviewId, version, state, groups: [{
  id: 'outer', label: 'Левый блок', dimensions: [
    { id: 'width', label: 'Ширина', valueMm: 1650, source: 'measured', basis: 'Размерная линия на чертеже' },
    { id: 'height', label: 'Высота', valueMm: version === 1 ? 2400 : 2450, source: version === 1 ? 'measured' : 'user',
      basis: version === 1 ? 'Высота по чертежу' : 'Поправка пользователя' },
    { id: 'depth', label: 'Глубина', valueMm: 400, source: 'estimated', basis: 'По пропорциям на целевом фото' },
  ],
}] });

async function exercise(browser, base, width) {
  const mobile = width < 500;
  const context = await browser.newContext({ viewport: { width, height: 870 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  const cabinet = { id: '8215c63f-808f-4821-909f-ac249c9b9b87', name: 'Проект размеров', status: 'clarify', pending: false,
    dimensionReviewRecovery: { turnId: originTurn }, updatedAt: new Date().toISOString(), revisions: [] };
  const other = { id: 'f795e118-4c1b-4e7f-9a60-039aa948610b', name: 'Другой проект', status: 'idle',
    pending: false, updatedAt: new Date().toISOString(), messages: [], revisions: [] };
  const storedAttachments = originals.map(({ name }, index) => ({ id: 'original-' + index, name, url: `${pathFor(cabinet)}/attachments/${index}` }));
  cabinet.messages = [{ id: originTurn, role: 'user', text: 'Соберите мебель по приложенным исходникам.', images: storedAttachments },
    { id: originTurn + '-reply', role: 'assistant', text: 'Укажите глубину корпуса.', dimensionPrompt: { missing: ['depth'], canEstimate: true } }];
  const actions = [];
  let phase = 'открытие проекта';
  const keys = new Set();
  let catalogUnavailable = false;
  const correctionAccepted = Promise.withResolvers();
  let releaseCorrection;
  const waitingCorrection = new Promise(resolve => { releaseCorrection = resolve; });
  const openStatus = status => Object.assign(cabinet, { status, pending: status === 'pending', updatedAt: new Date().toISOString() });
  const replyTo = (requestKey, dimensionReview, extra = {}) => {
    const id = `fixture-turn-${actions.length}`;
    cabinet.messages.push({ id, role: 'user', requestKey, text: extra.userText ?? '' });
    if (dimensionReview) cabinet.messages.push({ id: id + '-reply', role: 'assistant', text: '', dimensionReview });
    else if (extra.revisionId) cabinet.messages.push({ id: id + '-reply', role: 'assistant', text: 'Редакция собрана.', revisionId: extra.revisionId });
  };
  const lastReview = () => cabinet.messages.slice().reverse().find(message => ['pending', 'declined'].includes(message.dimensionReview?.state)).dimensionReview;
  let otherMessages = 0;

  try {
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url()), path = url.pathname;
      if (url.origin !== base.origin) return route.abort();
      if (!path.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
      if (request.method() === 'POST' && path === `${pathFor(cabinet)}/messages`) {
        const contentType = request.headers()['content-type'];
        assert.match(contentType, /^multipart\/form-data; boundary=/u);
        const form = await new Response(request.postDataBuffer(), { headers: { 'Content-Type': contentType } }).formData();
        const action = form.get('reviewAction'), key = request.headers()['idempotency-key'];
        assert.match(key, /^[a-f0-9]{32}$/u);
        assert.ok(!keys.has(key), 'Every new action has its own request identifier.');
        keys.add(key);
        actions.push(String(action));
        if (action === 'prepare') {
          assert.equal(cabinet.dimensionReviewRecovery?.turnId, originTurn);
          assert.equal(form.get('reviewId'), originTurn);
          assert.equal(form.get('reviewVersion'), '0');
          delete cabinet.dimensionReviewRecovery;
          replyTo(key, review(1, 'pending'));
        } else {
          const previous = lastReview();
          assert.equal(form.get('reviewId'), previous.id);
          assert.equal(form.get('reviewVersion'), String(previous.version));
          if (action === 'decline') {
            assert.equal(previous.state, 'pending');
            previous.state = 'declined';
            replyTo(key);
          } else if (action === 'revise') {
            assert.equal(previous.state, 'declined');
            const attached = form.getAll('images');
            assert.equal(form.get('text'), mobile ? correction : numericCorrection);
            assert.equal(attached.length, mobile ? 1 : 0, 'Original attachments stay server-side.');
            if (mobile) {
              assert.equal(attached[0].name, 'Новый фрагмент.png');
              assert.ok(Buffer.from(await attached[0].arrayBuffer()).equals(photo.buffer));
            } else assert.equal(catalogUnavailable, true);
            catalogUnavailable = false;
            openStatus('pending');
            correctionAccepted.resolve();
            await waitingCorrection;
            previous.state = 'superseded';
            replyTo(key, review(2, 'pending'), { userText: String(form.get('text')) });
            openStatus('clarify');
          } else if (action === 'confirm') {
            assert.equal(previous.version, 2);
            assert.equal(previous.state, 'pending');
            previous.state = 'confirmed';
            replyTo(key, undefined, { revisionId });
            cabinet.revisions.push({ id: revisionId, number: 1 });
            cabinet.activeRevisionId = revisionId;
            openStatus('ready');
          } else assert.fail('Unknown review action.');
        }
        if (action !== 'revise') {
          assert.equal(form.get('text'), '');
          assert.equal(form.getAll('images').length, 0);
        }
        if (action === 'confirm' || action === 'decline') assert.equal(form.has('modelId'), false);
        cabinet.updatedAt = new Date().toISOString();
        if (action === 'confirm' && !mobile) return route.abort('connectionreset');
        return route.fulfill({ status: 202, json: { project: cabinet } });
      }
      if (request.method() === 'POST' && path === `${pathFor(other)}/messages`) {
        const submission = request.postDataJSON();
        assert.equal(submission.text, 'Сохраняю работу в другом проекте.');
        assert.equal(submission.reviewAction, undefined);
        otherMessages++;
        other.messages.push({ id: 'other-user', role: 'user', text: submission.text, requestKey: request.headers()['idempotency-key'] });
        other.messages.push({ id: 'other-reply', role: 'assistant', text: 'Ответ без изменения модели.' });
        other.status = 'answered';
        return route.fulfill({ status: 202, json: { project: other } });
      }
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false, role: 'sysadmin' } });
      if (path === '/api/web/models') return route.fulfill({ json: { defaultId: modelId, models: [
        { id: modelId, name: 'GLM 5.3 Flash', provider: 'opencode-go', available: !catalogUnavailable, vision: true, chat: true },
      ] } });
      if (path === '/api/web/projects') return route.fulfill({ json: { projects: [cabinet, other].map(({ id, name, updatedAt, pending }) => ({ id, name, updatedAt, pending })) } });
      if (path === pathFor(cabinet)) return route.fulfill({ json: { project: cabinet } });
      if (path === pathFor(other)) return route.fulfill({ json: { project: other } });
      if (path.startsWith(`${pathFor(cabinet)}/attachments/`)) {
        const item = originals[Number(path.split('/').at(-1))];
        return route.fulfill({ body: item.buffer, contentType: item.mimeType });
      }
      return route.abort();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(13_000);
    const chat = page.locator('.chat-pane');
    const show = name => mobile && page.getByRole('navigation', { name: 'Панели проекта' }).getByRole('button', { name, exact: true }).click();
    const card = state => chat.getByRole('region', { name: 'Согласование размеров', exact: true }).and(page.locator(`[data-state="${state}"]`));
    const open = async project => {
      await followProjectLink(page, project.id);
      await show('Чат');
    };

    await page.goto(new URL(`/?project=${cabinet.id}`, base).href);
    await show('Чат');
    const choice = chat.getByRole('region', { name: 'Уточните размеры', exact: true });
    phase = 'фокус на поле размера';
    await choice.getByRole('button', { name: 'Ввести размер', exact: true }).click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'Размер, мм' }).waitFor();
    await page.getByRole('button', { name: 'Позже', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await chat.getByText('Укажите глубину корпуса.', { exact: true }).count(), 1);
    assert.equal(actions.length, 0);
    assert.equal(cabinet.revisions.length, 0);
    phase = 'оценка размера по фотографии';
    await choice.getByRole('button', { name: 'Оценить по фото', exact: true }).click();
    await choice.waitFor({ state: 'hidden' });
    await card('pending').getByText('По пропорциям на целевом фото', { exact: true }).waitFor();
    assert.equal(await card('pending').getByText('≈ 400 мм', { exact: true }).count(), 1);
    assert.equal(await card('pending').getByText('Измерено', { exact: true }).count(), 2);
    assert.ok(await card('pending').evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    assert.equal(cabinet.revisions.length, 0);
    phase = 'переход к уточнению';
    await card('pending').getByRole('button', { name: 'Нет, уточнить', exact: true }).click();
    const editor = chat.getByRole('textbox', { name: 'Напишите поправку', exact: true });
    await card('declined').waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Напишите поправку');
    assert.equal(cabinet.revisions.length, 0);
    const upload = { name: 'Новый фрагмент.png', mimeType: 'image/png', buffer: photo.buffer };
    const photoInput = chat.getByLabel('Выбрать изображения');
    const sendCorrection = chat.getByRole('button', { name: 'Отправить сообщение', exact: true });
    phase = 'подготовка поправки';
    if (mobile) {
      await editor.fill(correction);
      await photoInput.setInputFiles(upload);
    } else {
      catalogUnavailable = true;
      await page.reload();
      await card('declined').waitFor();
      await chat.getByText('Модель временно недоступна.', { exact: true }).waitFor();
      await editor.fill(numericCorrection);
      await photoInput.setInputFiles(upload);
      assert.equal(await sendCorrection.isDisabled(), true, 'New reference images still require a model.');
      await chat.getByRole('button', { name: 'Удалить Новый фрагмент.png', exact: true }).click();
      assert.equal(await sendCorrection.isEnabled(), true, 'A text correction can be submitted without the catalog.');
    }
    phase = 'отправка поправки';
    const acceptanceDeadline = setTimeout(() => correctionAccepted.reject(new Error('Запрос поправки не принят.')), 13_000);
    try {
      await Promise.all([sendCorrection.click(), correctionAccepted.promise]);
    } finally {
      clearTimeout(acceptanceDeadline);
    }
    phase = 'переход в другой проект и отправка сообщения';
    await open(other);
    const ordinary = chat.getByRole('textbox', { name: 'Сообщение', exact: true });
    await ordinary.fill('Сохраняю работу в другом проекте.');
    await chat.getByRole('button', { name: 'Отправить сообщение', exact: true }).click();
    // The composer still contains the submitted text while its IndexedDB draft is cleared.
    const savedMessage = chat.locator('article.user-message:not(.unconfirmed-message)').getByText('Сохраняю работу в другом проекте.', { exact: true });
    await savedMessage.waitFor();
    assert.equal(await savedMessage.count(), 1);
    await chat.locator('.status-chip').getByText('Ответ', { exact: true }).waitFor();
    assert.equal(cabinet.pending, true);
    releaseCorrection();
    phase = 'открытие обновлённого согласования';
    await open(cabinet);
    await card('pending').getByText('Задано вами', { exact: true }).waitFor();
    // A historical retry can place the actionable proposal before a later inactive one in message order.
    cabinet.messages.push({ id: 'inactive-review', role: 'assistant', text: '', dimensionReview: {
      ...review(1, 'superseded'), id: '3de82561-043a-4396-b494-8fae0a3594c3',
    } });
    await page.reload();
    await show('Чат');
    await card('pending').getByText('Поправка пользователя', { exact: true }).waitFor();
    assert.equal(await chat.getByRole('button', { name: 'Да, построить', exact: true }).count(), 1);
    assert.deepEqual(cabinet.messages[0].images, storedAttachments);
    assert.equal(cabinet.revisions.length, 0);
    phase = 'подтверждение размеров';
    if (mobile) {
      await editor.fill('Да, построить.');
      await editor.press('Enter');
    } else {
      await card('pending').getByRole('button', { name: 'Да, построить', exact: true }).dblclick();
    }
    await card('confirmed').getByText('Согласовано', { exact: true }).waitFor();
    await chat.getByRole('button', { name: /Редакция 1/u }).waitFor();
    assert.deepEqual(actions, ['prepare', 'decline', 'revise', 'confirm']);
    assert.equal(otherMessages, 1);
    assert.equal(cabinet.revisions.length, 1);
    return { width, confirmedOnce: true, correctionVersion: 2, originalAttachments: storedAttachments.length,
      otherProjectIndependent: true, dimensionChoice: true, answerWithoutRevision: true,
      ...(mobile ? { correctionWithPhoto: true } : { correctionWithoutAvailableModel: true }) };
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message.split(/\r?\n/u, 1)[0] : 'Неизвестная ошибка';
    throw new Error(`Согласование размеров на ${width} px, этап «${phase}», статус ${cabinet.status}, действия [${actions.join(', ')}]. ${reason}`,
      { cause: failure });
  } finally {
    releaseCorrection();
    await context.close();
  }
}

export async function verifyDimensionReview(browser, base) {
  assert.ok(['127.0.0.1', 'localhost', '[::1]', 'web'].includes(base.hostname), 'Dimension review regression is isolated to CI.');
  return [await exercise(browser, base, 1440), await exercise(browser, base, 390)];
}
