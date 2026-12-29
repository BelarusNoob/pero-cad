import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { Approval3dKnowledge } from '../../apps/web/src/Approval3dKnowledge.js';
import { makeTurn, readModel } from '../../apps/web/src/approval3d-api.js';
import { isKnowledgeBrief, type KnowledgeBrief, type KnowledgeFittings } from '../../scripts/approval3d/knowledge-brief.js';
import type { MakerSummary } from '../../scripts/approval3d/knowledge-maker.js';

const drawer: MakerSummary = {
  brand: 'BOYARD', sourceClass: 'table', role: 'drawer', kind: 'runner', code: 'TEST01/425', nominal: 425,
  motion: { kind: 'extension', scope: 'drawer', travel: 386.25 }, meshes: 13, axisDefinitions: 29,
  limits: ['mountingUnverified'], variants: { heightCode: 84, plus: true, inner: true, sync: true },
};
const hinge: MakerSummary = {
  brand: 'HETTICH', sourceClass: 'marked', role: 'component', kind: 'hinge', code: '0000021',
  motion: { kind: 'rotation', scope: 'cup', angle: 105 }, meshes: 4, axisDefinitions: 6,
  limits: ['mountingUnverified', 'partial'],
};
const pair: MakerSummary = {
  brand: 'HETTICH', sourceClass: 'group', role: 'pair', kind: 'concealed', nominal: 380,
  meshes: 3, axisDefinitions: 17, limits: ['mountingUnverified', 'motionUnconfirmed', 'partial'],
};
const general: KnowledgeBrief['items'] = [{
  purpose: 'product', basis: 'family', scope: 'model', familyHint: 'Тумба', confidence: 'candidate',
  limits: ['mountingUnverified', 'sizeUnknown'],
}];
const suggested = { brand: false, code: false, nominal: false };

function render(fittings?: KnowledgeFittings, items: KnowledgeBrief['items'] = []) {
  const knowledge: KnowledgeBrief = {
    version: 1, releaseAllowed: false, items, ...(fittings && { fittings }),
    status: items.length ? 'supplied' : fittings?.status ?? 'noMatch',
  };
  assert.ok(isKnowledgeBrief(knowledge));
  return renderToStaticMarkup(createElement(Approval3dKnowledge, { knowledge }));
}

function single(item: MakerSummary) {
  return render({ status: 'supplied', items: [item], requested: [suggested] });
}

it('берёт фурнитуру из выбранной редакции без отдельного поиска и не отправляет её со следующей правкой', async () => {
  const revision = { id: 'a', number: 1, note: 'Комод', answer: 'Эскиз' };
  const scene = { size: [800, 700, 500], parts: [], materials: {}, motions: [] };
  const fittings = { status: 'supplied', items: [drawer], requested: [suggested] };
  const brief = { version: 1, releaseAllowed: false, status: 'supplied', items: [], fittings };
  let knowledge: unknown = brief;
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({ project: {
      id: 'project', currentId: 'a', name: 'Комод', revisions: [revision], revision: { ...revision, scene, knowledge },
    } });
  };
  try {
    const read = () => readModel('project', 'a', new AbortController().signal);
    const { project } = await read();
    assert.deepEqual(project.revision.knowledge, brief);
    assert.doesNotMatch(JSON.stringify(await makeTurn(project, 'Изменить ширину', [])), /TEST01|fittings/);
    assert.equal(requests, 1);
    for (const patch of [{ requested: [] }, { items: [{ ...drawer, id: 'лишнее' }] }]) {
      knowledge = { ...brief, fittings: { ...fittings, ...patch } };
      assert.equal((await read()).project.revision.knowledge, undefined);
    }
  } finally {
    globalThis.fetch = original;
  }
});

it('показывает один образец производителя без конструкции PERO, отделяет номинал от хода ящика', () => {
  const html = render({ status: 'supplied', items: [drawer], requested: [{ brand: true, code: true, nominal: true }] });
  assert.match(html, /<summary>.*Образцы PERO.*ИИ.*1.*фурнитур.*<\/summary>/iu);
  assert.equal(html.match(/data-maker-item/g)?.length, 1);
  assert.doesNotMatch(html, /data-knowledge-item|0 образц|guideLevel|heightCode|[·•]/u);
  assert.match(html, /BOYARD.*направляющ.*TEST01\/425/iu);
  assert.match(html, /задани.*марк.*артикул.*номинал/iu);
  assert.match(html, /номинал.*425 мм.*ход.*ящик.*386,25 мм/iu);
  assert.match(html, /анимаци/iu);
  assert.match(html, /H84\+.*внутренн.*синхронизац/iu);
  assert.doesNotMatch(html, /84 мм/);
  assert.match(html, /монтаж.*выпуск.*не подтвержден/iu);
  assert.match(html, /<details[^>]*>.*13.*29.*отверсти/iu);
});

it('разделяет конструкцию, маркировку петли и пару без артикула, не переносит значения между примерами', () => {
  const html = render({ status: 'supplied', items: [hinge, pair], unresolved: true,
    requested: [suggested, { ...suggested, nominal: true }] }, general);
  assert.equal(html.match(/data-knowledge-item/g)?.length, 1);
  assert.match(html, /тумба/iu);
  assert.match(html, /част.*услов|не все.*услов/iu);
  const items = html.match(/<section[^>]*data-maker-item[^>]*>.*?<\/section>/g) ?? [];
  assert.equal(items.length, 2);
  assert.match(items[0], /петл.*0000021.*маркировк/iu);
  assert.match(items[0], /марк.*артикул.*сравн/iu);
  assert.match(items[0], /чашк.*105°/iu);
  assert.doesNotMatch(items[0], /380|угол двери 105/iu);
  assert.match(items[1], /скрыт.*направляющ.*артикул.*не/iu);
  assert.match(items[1], /пар.*380 мм.*ход.*не подтвержд/iu);
  assert.doesNotMatch(items[1], /0000021|105°|ход[^<]{0,20}380/iu);
});

it('сохраняет нулевую высоту планки и отличает её от исполнения без планки', () => {
  const sample: MakerSummary = { ...hinge, brand: 'BOYARD', role: 'assembly', sourceClass: 'table', code: 'TEST22' };
  const zero = single({ ...sample, variants: { plateHeight: 0 } });
  assert.match(zero, /планк.*0 мм/iu);
  assert.doesNotMatch(zero, /без планки/iu);
  assert.match(single({ ...sample, variants: { noPlate: true } }), /без .*планк/iu);
});

it('не достраивает длину по ходу пары или траекторию подъёмника по назначению', () => {
  const html = single({
    brand: 'BOYARD', sourceClass: 'table', role: 'pair', kind: 'runner', code: 'TEST7/490',
    motion: { kind: 'extension', scope: 'pair', travel: 412 }, meshes: 6, axisDefinitions: 8,
    limits: ['mountingUnverified'],
  });
  assert.match(html, /номинал.*не указан.*ход пары.*412 мм/iu);
  assert.doesNotMatch(html, /490 мм|ход ящика/iu);
  const lift = single({ brand: 'BOYARD', sourceClass: 'table', role: 'assembly', kind: 'lift', code: 'TEST18',
    meshes: 2, axisDefinitions: 8, limits: ['mountingUnverified', 'motionUnconfirmed'] });
  assert.match(lift, /подъёмник.*траектори.*не подтвержд/iu);
  assert.doesNotMatch(lift, /номинал|°/iu);
});

it('показывает сторону или закрытое положение и не считает нулевые счётчики доказательством отсутствия деталей', () => {
  const lock: MakerSummary = {
    brand: 'BOYARD', sourceClass: 'table', role: 'component', kind: 'lock', code: 'TEST14',
    variants: { side: 'left' }, meshes: 0, axisDefinitions: 0,
    limits: ['mountingUnverified', 'motionUnconfirmed', 'partial'],
  };
  const html = single(lock);
  assert.match(html, /левое исполнение/iu);
  assert.doesNotMatch(html, /не менее 0|отверстий 0/iu);
  assert.match(single({ ...lock, kind: 'hook', variants: { closed: true } }), /закрытое положение/iu);
});

it('поясняет нехватку данных о варианте без вывода об отсутствии изделия в каталоге', () => {
  for (const items of [[], [pair]]) {
    const fittings: KnowledgeFittings = {
      status: items.length ? 'supplied' : 'noMatch', items, requested: items.map(() => suggested),
      requirementsUnverified: true,
    };
    const html = render(fittings);
    assert.match(html, /не все параметр.*провер.*уточните исполнение/iu);
    assert.doesNotMatch(html, /не найд|TEST01|0000021/iu);
    assert.equal(html.match(/data-maker-item/g)?.length ?? 0, items.length);
  }
});

it('различает отказ каталога и отсутствие подходящей фурнитуры, не теряет обычные примеры', () => {
  for (const [status, message] of [['noMatch', /не найд/iu], ['unavailable', /недоступ/iu]] as const) {
    for (const items of [[], general]) {
      const html = render({ status, items: [], requested: [] }, items);
      assert.match(html, /фурнитур/iu);
      assert.match(html, message);
      assert.doesNotMatch(html, /data-maker-item|BOYARD|HETTICH/u);
      assert.equal(html.match(/data-knowledge-item/g)?.length ?? 0, items.length);
    }
  }
  const offline = render({ status: 'unavailable', items: [], requested: [] });
  assert.match(offline.split('</summary>')[0], /фурнитур.*недоступ/iu);
  assert.doesNotMatch(offline, /не найден/iu);
  assert.doesNotMatch(render(undefined, general), /data-maker-item|каталог фурнитуры/iu);
});
