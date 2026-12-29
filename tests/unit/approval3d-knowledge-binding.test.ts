import { test } from 'vitest';
import assert from 'node:assert/strict';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { bindKnowledge } from '../../apps/api/src/web/approval3d-knowledge-binding.js';
import type { KnowledgeCard } from '../../apps/api/src/web/approval3d-knowledge-index.js';

function card(depth: number, id: string): KnowledgeCard {
  return { id: id.repeat(24), s: [0, 0, 1, 0, 11, [0]], h: [0, 0, 0, 0], r: 0, b: [1, 600, 750, depth] };
}

async function draft(instruction: string, requirements = {}, compact = false) {
  const cards = [card(220, 'a'), card(450, 'b'), card(420, 'c')];
  const knowledge = bindKnowledge('employee:sample', {
    mode: 'pilot', allowed: () => true, read: async () => ({ mode: 'pilot', cards }),
  });
  let prompt = '';
  const model = await generateApproval({
    knowledge, instruction, requirements, changedRequirements: requirements, compact,
    images: [{ name: 'Фото', mime: 'image/png', data: 'AA==' }], signal: new AbortController().signal,
    invoke: async call => {
      prompt = JSON.stringify(call.messages);
      const design = { name: 'Тумба', size: [600, 750, 450] };
      const result = compact
        ? { ...design, kind: 'case', handle: 'bar', bands: [{ columns: [{ type: 'drawers', count: 2 }] }] }
        : { spec: { ...design, cabinets: [{ id: 'box', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }] } };
      return { role: 'assistant', content: JSON.stringify(result) };
    },
  });
  const sample = knowledge.selection()?.brief.items.find(item => item.purpose === 'product');
  return { model, sample, prompt };
}

test('полная глубина формы влияет на подбор и не подменяет замер по панелям', async () => {
  const { model, sample, prompt } = await draft('Построй тумбу', { width: 600, height: 750, depth: 450 });
  assert.equal(sample?.dimensions?.depth, 450);
  assert.equal(model.spec.confirmedOverallDepth, 450);
  assert.notEqual(model.scene.dimensionSources.depth, 'confirmed');
  assert.match(prompt, /без фурнитуры/iu);
});

test('подбор по полной глубине из текста работает и без быстрого режима', async () => {
  const { sample, prompt } = await draft('Построй тумбу, полная глубина с ручками 450 мм');
  assert.equal(sample?.dimensions?.depth, 450);
  assert.match(prompt, /с ручками[^.]*ориентир/iu);
});

test('для подбора по панелям приоритет у замера без ручек, в модели сохранён и полный габарит', async () => {
  const { sample, model } = await draft('Построй тумбу. Глубина без ручек 420 мм, с ручками 450 мм', {}, true);
  assert.equal(sample?.dimensions?.depth, 420);
  assert.equal(model.scene.size[2], 420);
  assert.equal(model.spec.confirmedOverallDepth, 450);
});

test('расстояние до фасадов служит ориентиром подбора при неизвестном свесе', async () => {
  const { sample, model, prompt } = await draft('Построй тумбу. Глубина до фасадов 420 мм', {}, true);
  assert.equal(sample?.dimensions?.depth, 420);
  assert.equal(model.spec.confirmedFrontDepth, 420);
  assert.match(prompt, /до фасадов[^.]*ориентир/iu);
});

test('просьба покрасить при создании не отключает подбор по первому фото', async () => {
  const { sample } = await draft('Построй тумбу и покрась её в белый');
  assert.equal(sample?.familyHint, 'Тумба');
});
