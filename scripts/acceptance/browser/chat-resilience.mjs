import assert from 'node:assert/strict';
import { hashBytes } from '../artifacts.mjs';
import { wardrobeReferences } from '../fixtures.mjs';
import { followProjectLink } from './driver.mjs';

const model = 'opencode-go/glm-5.3-flash';
const original = 'Прерванное сообщение первого проекта';
const newMessage = 'Повтор этой отправки должен сохранить изображения';
const files = wardrobeReferences(2, 6).filter(file => file.mimeType === 'image/png');
const expectedFiles = files.map(file => [file.name, file.mimeType, hashBytes(file.buffer)]);
const markPending = (project, turnId) => Object.assign(project, {
  pending: !!turnId, status: turnId ? 'pending' : 'ready', activeTurnId: turnId, updatedAt: new Date().toISOString(),
});
const projectPath = project => '/api/web/projects/' + project.id;
const attachments = project => files.map((file, index) => ({ id: String(index), name: file.name,
  url: `${projectPath(project)}/attachments/${index}` }));

export async function verifyChatResilience(browser, base) {
  assert.ok(['127.0.0.1', 'localhost', '[::1]', 'web'].includes(base.hostname), 'Chat resilience executes only on isolated CI origins.');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const first = markPending({ id: '93e915b7-4191-4aa5-b2c5-41a6ab65dc4c', name: 'Первый проект', messages: [], revisions: [] });
  const second = markPending({ id: 'f9627a08-c4cb-4501-b2f2-83667a0e0393', name: 'Второй проект', messages: [], revisions: [] });
  const failed = { turnId: 'ad7b96ef-49d0-4eb6-bebe-7f1619747490', generation: 4 };
  const acceptedTurn = 'c92948d1-b799-4f39-9946-bc4013f9faa6';
  const broken = { id: failed.turnId, text: original, role: 'user', retry: failed, error: 'Соединение прервалось.', images: attachments(first) };
  broken.failure = { code: 'PROVIDER_TIMEOUT', stage: 'reference', retryable: true, completedStages: ['context'] };
  first.messages.push(broken, { id: 'later', text: 'Последующее сообщение первого проекта', role: 'user' });
  let retryPosts = 0;
  let releaseRetry;
  let settleRetry;
  const delayed = new Promise(resolve => { releaseRetry = resolve; });
  const settled = new Promise(resolve => { settleRetry = resolve; });
  const sent = [];
  const retryPath = `${projectPath(first)}/turns/${failed.turnId}/retry`;

  try {
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url()), path = url.pathname;
      if (url.origin !== base.origin) return route.abort();
      if (!path.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
      if (request.method() === 'POST' && path === retryPath) {
        retryPosts++;
        assert.deepEqual(request.postDataJSON(), { generation: failed.generation });
        delete broken.retry;
        delete broken.error;
        delete broken.failure;
        markPending(first, failed.turnId);
        await delayed;
        try { await route.fulfill({ status: 202, json: { project: first } }).catch(() => undefined); }
        finally { settleRetry(); }
        return;
      }
      if (request.method() === 'POST' && path === `${projectPath(second)}/messages`) {
        const form = await new Response(request.postDataBuffer(), { headers: { 'Content-Type': request.headers()['content-type'] } }).formData();
        const images = await Promise.all(form.getAll('images').map(async file => [file.name, file.type, hashBytes(Buffer.from(await file.arrayBuffer()))]));
        const post = { key: request.headers()['idempotency-key'], modelId: form.get('modelId'), text: form.get('text'), images };
        sent.push(post);
        if (sent.length === 2) {
          markPending(second, acceptedTurn);
          second.messages.push({ id: acceptedTurn, text: post.text, role: 'user', requestKey: post.key, images: attachments(second) });
        }
        return route.abort('connectionreset');
      }
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/session') return route.fulfill({ json: { authenticated: true, demoAvailable: false, role: 'sysadmin' } });
      if (path === '/api/web/models') return route.fulfill({ json: { defaultId: model, models: [{ id: model, name: 'GLM 5.3 Flash', provider: 'opencode-go', available: true, vision: true, chat: true }] } });
      for (const project of [first, second]) {
        if (path === projectPath(project)) return route.fulfill({ json: { project } });
        if (path.startsWith(`${projectPath(project)}/attachments/`)) return route.fulfill({ body: files[Number(path.split('/').at(-1))].buffer, contentType: 'image/png' });
        if (path === `${projectPath(project)}/turns/${project.activeTurnId}/activity`) {
          const at = new Date().toISOString();
          const data = { turnId: project.activeTurnId, sequence: 1, startedAt: at, steps: [{ seq: 1, at, stage: 'planning', title: 'Готовим модель' }] };
          return route.fulfill({ contentType: 'text/event-stream', body: `event: activity\ndata: ${JSON.stringify(data)}\n\n` });
        }
      }
      return route.abort();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(new URL(`/?project=${first.id}`, base).href);
    const chat = page.locator('.chat-pane');
    const retry = locator => locator.getByRole('button', { name: 'Повторить отправку', exact: true });
    const inProgress = chat.getByRole('region', { name: 'Ход работы' });
    const retryOriginal = retry(chat.locator('article').filter({ hasText: original }));
    await chat.getByText('Этап сбоя — чтение фото и чертежей.', { exact: true }).waitFor();
    await chat.getByText('Завершённые этапы — загрузка проекта.', { exact: true }).waitFor();
    await retryOriginal.dblclick();
    await followProjectLink(page, second.id);
    await chat.getByRole('textbox', { name: 'Сообщение' }).fill(newMessage);
    const attach = chat.getByRole('button', { name: 'Прикрепить фото' });
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), attach.click()]);
    await picker.setFiles(files);
    const send = chat.getByRole('button', { name: 'Отправить сообщение' });
    await send.click();
    const outbox = chat.getByRole('article', { name: 'Неподтверждённая отправка' });
    await retry(outbox).waitFor();
    releaseRetry();
    let deadline;
    try {
      await Promise.race([settled, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('The previous project retry did not settle.')), 12_000);
      })]);
    } finally { clearTimeout(deadline); }
    assert.equal(new URL(page.url()).searchParams.get('project'), second.id);
    assert.equal(await chat.getByText(original, { exact: true }).count(), 0);
    assert.equal(retryPosts, 1);
    assert.equal(sent.length, 1);

    await page.reload();
    await retry(outbox).waitFor();
    assert.equal(await outbox.getByText(newMessage, { exact: true }).count(), 1);
    assert.deepEqual(await outbox.locator('img').evaluateAll(images => images.map(image => image.alt)), files.map(file => file.name));
    await retry(outbox).dblclick();
    await inProgress.waitFor();
    assert.equal(await outbox.count(), 0);
    assert.equal(await chat.getByText(newMessage, { exact: true }).count(), 1);
    assert.equal(sent.length, 2);
    assert.equal(new Set(expectedFiles.map(file => file[2])).size, 5);
    assert.deepEqual(sent[1], { key: sent[0].key, modelId: model, text: newMessage, images: expectedFiles });
    assert.deepEqual(sent[0], sent[1]);
    assert.match(sent[0].key, /^[a-f0-9]{32}$/u);
    await page.reload();
    await inProgress.waitFor();
    assert.equal(sent.length, 2, 'Reloading a running turn must not send a new request.');
    assert.equal(new URL(page.url()).searchParams.get('project'), second.id);
    await followProjectLink(page, first.id);
    await inProgress.waitFor();
    assert.ok(await chat.getByText(original, { exact: true }).isVisible());
    assert.equal(await chat.getByText(newMessage, { exact: true }).count(), 0);
    return { historicalRetryPosts: retryPosts, restoredFiles: files.length, duplicates: 0, backgroundRetry: true };
  } finally {
    releaseRetry();
    await context.close();
  }
}
