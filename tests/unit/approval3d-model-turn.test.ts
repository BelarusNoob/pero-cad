import assert from 'node:assert/strict';
import { test } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { WebError } from '../../apps/api/src/web/types.js';

const chest = {
  kind: 'case', name: 'Комод', size: [1160, 820, 490], top: 'flush', handle: 'none',
  bands: [2, 3].map(across => ({ columns: [{ type: 'drawers', count: 1, across }] })),
};
const settings = {
  instruction: 'Построй комод с ящиками', images: [{ name: 'synthetic.png', mime: 'image/png', data: 'AA==' }],
  signal: new AbortController().signal, explicitProfile: true, compact: true,
};

test('при явном выборе не назначает прежнюю модель режима и не раскрывает имя снимка', async () => {
  for (const compact of [false, true]) {
    const calls: unknown[] = [];
    const result = await generateApproval({
      ...settings, compact, invoke: async call => {
        calls.push(call);
        return { role: 'assistant', content: JSON.stringify(chest) };
      },
    });
    assert.equal(result.scene.motions.length, 5);
    assert.equal(calls.length, 1);
    const prompt = JSON.stringify(calls);
    assert.match(prompt, /image\/png;base64/);
    assert.doesNotMatch(prompt, /synthetic\.png|goProfile|modelId/);
  }
});

test('различает предел токенов и размер спецификации без второй отправки', async () => {
  for (const [code, message] of [
    ['PROVIDER_OUTPUT_LIMIT', /токен/iu], ['PROVIDER_SPEC_LIMIT', /спецификац/iu],
  ] as const) {
    let calls = 0;
    await assert.rejects(generateApproval({
      ...settings, compact: false, invoke: async () => {
        calls++;
        throw Object.assign(new Error('mock'), { code });
      },
    }), { statusCode: 503, message });
    assert.equal(calls, 1);
  }
});

test('слишком большая спецификация старого клиента не запускает корректирующие отправки', async () => {
  let calls = 0;
  await assert.rejects(generateApproval({
    ...settings, compact: false, explicitProfile: false, invoke: async () => {
      calls++;
      return { role: 'assistant', content: 'я'.repeat(256 * 1024 + 1) };
    },
  }), { statusCode: 502, message: /спецификац.*512 КиБ/iu });
  assert.equal(calls, 1);
});

test('прекращает задание при отзыве прав на отправку без повторов и смены поставщика', async () => {
  let calls = 0;
  const revoked = new WebError(403, 'Доступ к проекту изменился.');
  await assert.rejects(generateApproval({
    ...settings, invoke: async () => { calls++; throw revoked; },
  }), error => error === revoked);
  assert.equal(calls, 1);
});

test('на точечную правку оттенка без нового фото отправляет только текст с палитрой и целью', async () => {
  const first = await generateApproval({
    ...settings, invoke: async () => ({ role: 'assistant', content: JSON.stringify(chest) }),
  });
  for (const [instruction, id] of [
    ['Перекрась правый верхний фасад в зелёный', 'unit.b1.s2.r1.face'],
    ['Измени отделку первой детали', first.scene.parts[0].id],
  ]) {
    const calls: unknown[] = [];
    const changed = await generateApproval({
      ...settings, previous: first.spec, recipe: first.recipe, hasNewImages: false,
      instruction,
      invoke: async call => {
        calls.push(call.messages);
        return { role: 'assistant', content: JSON.stringify({
          overrides: { [id]: { material: 'sage' } }, materials: { sage: { color: '#549140' } },
        }) };
      },
    });
    assert.equal(changed.scene.parts.find(part => part.id === id)?.material, 'sage');
    assert.equal(calls.length, 1);
    const prompt = JSON.stringify(calls);
    assert.match(prompt, /Палитра/);
    assert.doesNotMatch(prompt, /image_url|synthetic\.png|base64|Текущая редакция изделия/);
  }
});
