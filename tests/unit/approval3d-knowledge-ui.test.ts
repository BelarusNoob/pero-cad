import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { makeTurn, readModel, sendTurn } from '../../apps/web/src/approval3d-api.js';
import type { KnowledgeBrief, KnowledgeExample } from '../../scripts/approval3d/knowledge-brief.js';

const drawer: KnowledgeExample = {
  purpose: 'drawer', confidence: 'candidate', basis: 'construction', scope: 'assembly', familyHint: 'Ящик',
  dimensions: { basis: 'drawer', orientation: 'drawer', widthAxis: 'X', width: 410, height: 115, depth: 395 },
  drawer: { scheme: 3, wall: 16, bottom: 6, rise: 12, overlap: [4, 4], gaps: [13.5, null] },
  panels: { read: 5, truncated: true, groups: [
    { count: 2, thickness: 16, roleHint: 'side', stockHint: 'ЛДСП', machined: true },
    { count: 1, thickness: 6, roleHint: 'bottom', stockHint: 'ХДФ', machined: false },
  ] },
  limits: ['gapsUncertain', 'mountingUnverified'],
};
const hint: KnowledgeExample = {
  purpose: 'mechanism', confidence: 'hint', basis: 'label', scope: 'mechanism',
  mechanism: { kind: 'fold', basis: 'subgroupHint' }, limits: ['motionUnconfirmed', 'mountingUnverified'],
};
const supplied: KnowledgeBrief = {
  version: 1, status: 'supplied', releaseAllowed: false, items: [drawer, hint], unmatched: ['concealed', 'fold'],
};

async function readAndSend(knowledge: unknown, execution = 'unknown') {
  const first = { id: 'a', number: 1, note: 'Тумба', answer: 'Эскиз', createdAt: '', inference: { execution } };
  const last = { ...first, id: 'b', number: 2 };
  const project = {
    id: 'project', currentId: 'b', name: 'Тумба', revisions: [first, { ...last, knowledge: supplied }],
    revision: { ...first, knowledge, scene: { size: [800, 700, 500], parts: [], materials: {}, motions: [] } },
  };
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ project });
  try {
    const signal = new AbortController().signal;
    const opened = await readModel(project.id, 'a', signal);
    const file = execution === 'import' ? new File(['{"size":[800,700,500],"parts":[]}'], 'test.json') : undefined;
    const body = await makeTurn(undefined, 'Тумба', [], file);
    const sent = await sendTurn(body, '0'.repeat(32), signal);
    return [opened.project, sent.project];
  } finally {
    globalThis.fetch = original;
  }
}

it('сохраняет сводку выбранной редакции при получении и открытии, исключает примеси из истории и следующей отправки', async () => {
  for (const project of await readAndSend(supplied)) {
    assert.deepEqual(project.revision.knowledge, supplied);
    assert.ok(project.revisions.every(item => !Object.hasOwn(item, 'knowledge')));
    assert.doesNotMatch(JSON.stringify(await makeTurn(project, 'Добавить полку', [])), /knowledge|concealed/i);
  }
});

it('открывает проект без подсказок при подмене, импорте и правке без ИИ', async () => {
  const invalid = [undefined, null, { ...supplied, releaseAllowed: true }, { ...supplied, items: [] },
    { ...supplied, items: [{ ...drawer, file: 'лишнее' }] }, { ...supplied, items: [{ ...drawer, familyHint: 'лишнее' }] }];
  for (const value of invalid) {
    for (const project of await readAndSend(value)) assert.equal(project.revision.knowledge, undefined);
  }
  for (const execution of ['local', 'import']) {
    for (const project of await readAndSend(supplied, execution)) assert.equal(project.revision.knowledge, undefined);
  }
});

const model = {
  actual: { width: 820, height: 900, depth: 470, drawers: 2, doors: 0 },
  sources: { width: 'confirmed', height: 'assumed', depth: 'calculated' },
} as const;

async function render(knowledge?: KnowledgeBrief, compare = false) {
  const { Approval3dKnowledge } = await import('../../apps/web/src/Approval3dKnowledge.js');
  return renderToStaticMarkup(createElement(Approval3dKnowledge, { knowledge, ...(compare && model) }));
}

it('сопоставляет полные размеры образца только с габаритами изделия, объясняет глубину и выделяет отличия', async () => {
  const product: KnowledgeExample = {
    purpose: 'product', confidence: 'candidate', basis: 'dimensions', scope: 'assembly', familyHint: 'Комод',
    dimensions: { basis: 'panels', orientation: 'front', widthAxis: 'X', width: 815, height: 900, depth: 444 },
    limits: ['sizeDiffers', 'mountingUnverified'], differences: ['width', 'depth'],
  };
  const brief: KnowledgeBrief = { version: 1, releaseAllowed: false, status: 'supplied', items: [product, drawer, hint] };
  const html = await render(brief, true);
  assert.equal(html.match(/<table/g)?.length, 1);
  assert.match(html, /мм.*В модели.*В образце.*Ширина.*820.*<strong>815.*Высота.*≈900.*Глубина.*470.*<strong>444/iu);
  assert.match(html, /ручк.*без фурнитур/iu);
  assert.doesNotMatch(html, /оси [XZ]|<strong>900/iu);
  assert.doesNotMatch(await render(brief), /<table/);
  for (const patch of [{ orientation: 'assumed' }, { basis: 'component' }, { basis: 'partial' }, { width: 0 }] as const) {
    const item = { ...product, dimensions: { ...product.dimensions!, ...patch } };
    assert.doesNotMatch(await render({ ...brief, items: [item] }, true), /<table/);
  }
});

it('показывает в свёрнутой сводке число образцов и вопрос, в деталях отделяет промеры короба от подсказки', async () => {
  const html = await render(supplied);
  assert.match(html, /<details[^>]+data-approval-knowledge[^>]*><summary[^>]*>.*Образцы PERO.*ИИ.*2.*фурнитур.*?<\/summary>/iu);
  assert.doesNotMatch(html, /<details[^>]+ open|concealed|subgroupHint|motionUnconfirmed|[·•]/);
  const [, box, label] = html.split(/data-knowledge-item/);
  assert.equal(html.split(/data-knowledge-item/).length, 3);
  assert.match(box, /пример.*короб.*конструкц/iu);
  assert.match(box, /410.*115.*395.*мм.*без дна/iu);
  assert.match(box, /16.*6.*12.*4.*13,5.*неизвест/iu);
  assert.match(box, /панел.*5.*часть.*толщин.*боковин.*ЛДСП.*ХДФ/iu);
  assert.match(label, /подсказка.*складн.*названи.*вложенн.*движен/iu);
  assert.doesNotMatch(label, /13,5|395|ЛДСП/);
  assert.match(html, /скрыт/iu);
  assert.match(html, /монтаж.*выпуск.*не подтвержден/iu);
});

it('различает габариты изделия, гипотезу по фото и ход узла, поясняет неполные данные', async () => {
  const html = await render({ version: 1, releaseAllowed: false, status: 'supplied', items: [
    { purpose: 'product', confidence: 'candidate', basis: 'dimensions', scope: 'model', familyHint: 'Шкаф',
      dimensions: { basis: 'partial', orientation: 'assumed', widthAxis: 'X', width: 903, height: 1900, depth: 600 },
      limits: ['sizeDiffers', 'orientationUnknown', 'partial', 'countUnconfirmed', 'mountingUnverified'], differences: ['width'] },
    { purpose: 'example', confidence: 'hint', basis: 'overview', scope: 'model', familyHint: 'Стол',
      limits: ['sizeUnknown', 'mountingUnverified'] },
    { purpose: 'mechanism', confidence: 'candidate', basis: 'motion', scope: 'assembly',
      mechanism: { kind: 'slide', basis: 'motion' }, motion: { kind: 'sliding', travel: 381.25 },
      limits: ['mountingUnverified', 'sizeDiffers'], differences: ['travel'] },
  ] });
  assert.match(html, /шкаф.*размер.*903.*части панелей.*ориентац.*отлича.*ширин.*количеств/iu);
  assert.match(html, /стол.*гипотез.*фото.*габарит/iu);
  assert.match(html, /сдвиг.*381,25.*мм.*отлича.*ход/iu);
});

it('показывает направление оси, знак угла и записи об установках отдельно от движения', async () => {
  const items = (['upper', 'lower', 'side'] as const).map((kind, i): KnowledgeExample => ({
    purpose: 'mechanism', confidence: 'candidate', basis: 'motion', scope: 'assembly',
    mechanism: { kind: (['lift', 'drop', 'hinge'] as const)[i], basis: 'motionFitHint' },
    motion: { kind, angle: -90 + i }, placements: 3, axisDefinitions: 12, limits: ['mountingUnverified'],
  }));
  const html = await render({ version: 1, releaseAllowed: false, status: 'supplied', items });
  const parts = html.split(/data-knowledge-item/).slice(1);
  assert.equal(parts.length, items.length);
  [/верхн/iu, /нижн/iu, /боков/iu].forEach((direction, i) => {
    assert.match(parts[i], direction);
    assert.ok(parts[i].includes(String(-90 + i) + '°'));
    assert.match(parts[i], /размещен.*3.*сверлен.*12.*отверсти/iu);
  });
});

it('различает пустой поиск, недоступную библиотеку и редакцию без поиска', async () => {
  assert.equal(await render(), '');
  for (const [status, message] of [['noMatch', /не найден/iu], ['unavailable', /недоступ/iu]] as const) {
    const html = await render({ version: 1, releaseAllowed: false, status, items: [] });
    assert.match(html, message);
    assert.doesNotMatch(html, /data-knowledge-item/iu);
  }
});
