import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';
import * as api from '../../apps/web/src/approval3d-api.js';
import { approvalProfiles, deepSeekId } from '../../scripts/approval3d/model-profiles.js';

const profiles = [...approvalProfiles];
const limit = { id: deepSeekId, maxOutputTokens: 234567, efforts: ['low', 'high', 'max'] } as const;

it('показывает максимум выбранной модели и доступные уровни в старой редакции обоих режимов', async () => {
  const { ModelPicker, initialModel, Inference } = await import('../../apps/web/src/Approval3dModels.js');
  for (const { id, effort } of profiles) {
    for (const quick of [false, true]) {
      const revision = { id: 'a', number: 1, note: 'Полка', answer: 'Полка', createdAt: '', quick,
        inference: { execution: 'provider', actual: id, profileId: id } } as const;
      const picker = { profiles, ...initialModel(profiles, revision), previous: id, disabled: false, onChange() {} };
      assert.doesNotMatch(renderToStaticMarkup(createElement(Inference, revision)), /уровень/);
      const pending = renderToStaticMarkup(createElement(ModelPicker, picker));
      assert.match(pending, /<label>Уровень рассуждения<select aria-label="Уровень рассуждения"/);
      assert.match(pending, /Низкий.*Высокий.*Максимальный/);
      assert.ok(pending.includes('value="' + (id === deepSeekId ? 'high' : effort) + '" selected'));
      assert.match(pending, /запросим максимум модели/iu);
      const ready = renderToStaticMarkup(createElement(ModelPicker, { ...picker,
        ...initialModel(profiles, { ...revision, reasoningEffort: 'max' }),
        limits: [{ ...limit, id, maxOutputTokens: 345678 }], retryLimits() {},
      }));
      assert.match(ready, /value="max" selected/);
      assert.match(ready, /class="photo-model-limit"[^>]*>Максимум ответа 345\s678 токенов/);
      assert.match(ready, /<button type="button"[^>]*aria-label="Обновить сведения о модели"/);
      const missing = renderToStaticMarkup(createElement(ModelPicker, { ...picker, limits: [], retryLimits() {} }));
      assert.match(missing, /Уровень рассуждения/);
      assert.match(missing, /Повторить/);
      assert.doesNotMatch(missing, /\d+ токенов/);
    }
  }
});

it('запрашивает пределы без кэша и отклоняет неподтверждённое число или профиль', async () => {
  const signal = new AbortController().signal;
  const original = globalThis.fetch;
  let data: unknown = { version: 1, items: [limit] };
  globalThis.fetch = async (path, init) => {
    assert.equal(path, '/api/web/approval3d/model-limits');
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.body, undefined);
    assert.equal(init?.signal, signal);
    return Response.json(data);
  };
  try {
    const read = () => api.listApprovalModelLimits(signal);
    assert.deepEqual(await read(), [limit]);
    const partial = { ...limit, efforts: ['low', 'high'] };
    data = { version: 1, items: [partial] };
    assert.deepEqual(await read(), [partial]);
    data = { version: 1, items: [] };
    assert.deepEqual(await read(), []);
    for (data of [{ version: 2, items: [limit] }, { version: 1, items: [limit, limit] },
      ...[{ id: 'other' }, { efforts: [] }, { efforts: ['low', 'max', 'max'] }, { efforts: ['high', 'other'] },
        ...[0, -1, 1.5, '100', null, 2 ** 53].map(maxOutputTokens => ({ maxOutputTokens })),
      ].map(fields => ({ version: 1, items: [{ ...limit, ...fields }] }))]) {
      await assert.rejects(read());
    }
  } finally {
    globalThis.fetch = original;
  }
});

it('не меняет сохранённый уровень при ограничениях каталога и не переносит максимум между моделями', async () => {
  const { ModelPicker, initialModel } = await import('../../apps/web/src/Approval3dModels.js');
  const glm = profiles.find(model => model.id === 'go:glm-5.3-flash')!;
  assert.deepEqual(initialModel([glm]), { selected: glm.id, reasoningEffort: 'low' });
  assert.deepEqual(initialModel([glm, ...profiles]), { selected: deepSeekId, reasoningEffort: 'high' });
  const render = (selected: api.ApprovalProfileId) => renderToStaticMarkup(createElement(ModelPicker, {
    profiles, selected, reasoningEffort: 'max', disabled: false, onChange() {},
    limits: [{ ...limit, efforts: ['low', 'high'] }], retryLimits() {},
  }));
  const saved = render(deepSeekId);
  assert.match(saved, /value="max"[^>]*disabled=""[^>]*selected=""/);
  assert.match(saved, /Выбранный уровень недоступен/);
  assert.match(saved, /aria-label="Обновить сведения о модели"/);
  const other = render(glm.id);
  assert.doesNotMatch(other, /234\s567|Выбранный уровень недоступен/);
  assert.match(other, /Уровень рассуждения/);
});

it('открывает актуальную страницу редактора вне кешированной навигации на корень', async () => {
  const app = Fastify();
  try {
    registerWebStatic(app, fileURLToPath(new URL('../../apps/web/', import.meta.url)));
    const root = await app.inject('/');
    const page = await app.inject('/api/web/furniture?approval3d=1');
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers.location, undefined);
    assert.equal(page.headers['cache-control'], 'no-cache');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.match(page.body, /id="root"/);
    assert.equal(page.body, root.body);
    assert.doesNotMatch(page.body, /(?:src|href)="(?!\/)/);
  } finally {
    await app.close();
  }
});
