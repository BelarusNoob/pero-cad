import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import type { ProductionReport } from '../../scripts/approval3d/production.js';
import { prepareProduction, canDownloadProduction, ProductionTemporaryError } from '../../apps/web/src/approval3d-production-api.js';
import { ProductionResult } from '../../apps/web/src/Approval3dProductionResult.js';
import { Approval3dSketch } from '../../apps/web/src/Approval3dSketch.js';

it('предлагает отдельную подготовку только для сохранённой редакции сотрудника и сохраняет эскиз в БАЗИСе', () => {
  const view = (name = '') => readFileSync(new URL('../../apps/web/src/Approval3d' + name + '.tsx', import.meta.url), 'utf8');
  assert.match(view(), /\{project && <Approval3dProduction\s/u);
  assert.match(view('Production'), /Подготовить к производству/u);
  assert.doesNotMatch(view('Guest'), /Approval3dProduction|Подготовить к производству/u);
  assert.match(view('Engineering'), /Подготовить к производству/u);
  assert.match(view('Engineering'), /<Approval3dSketch /u);
  assert.match(view('Sketch'), /Без крепежа[\s\S]*Скачать эскиз B3D/u);
});

const scene = compile({ name: 'Пробный корпус', size: [600, 800, 450], cabinets: [
  { id: 'cab', thickness: 16, size: [600, 800, 450], origin: [0, 0, 0], sections: [{ rows: [{ kind: 'open' }] }] },
] });
const dimensions = { width: 600, height: 800, depth: 450 };
const project = { id: randomUUID(), revision: { id: randomUUID(), number: 7, scene, cabinetCount: 1,
  actual: { ...dimensions, drawers: 0, doors: 0 }, carcass: { thicknessMm: 16, panelCount: 4 } } };
const bytes = new Uint8Array([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0, 1]);
const report: ProductionReport = {
  version: 1, kind: 'production-check', status: 'review', projectId: project.id, revisionId: project.revision.id,
  revisionNumber: 7, decisionId: null, releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false,
  dimensions, dimensionsProposed: true, drawers: 0, doors: 0, parts: scene.parts.length, carcassThicknessMm: 16,
  kit: { id: 'probe', label: 'Пробный узел', thicknessMm: 16, referenceSha256: 'a'.repeat(64),
    offsets: { startMm: 48, endMm: 54 }, hasMesh: true, throughDiameterMm: 7, edgeDiameterMm: 5, edgeDepthMm: 30,
    faceMaterial: 'ЛДСП', edgeMaterial: 'ЛДСП' },
  materials: { face: ['#abcdef'], edge: ['#abcdef'] },
  counts: { pairs: 4, mounts: 8, holes: 16 }, blocking: [], outstanding: ['Сверьте присадку и кромку.'],
  planSha256: 'b'.repeat(64), candidateSha256: createHash('sha256').update(bytes).digest('hex'),
};
const { kit, materials, planSha256, candidateSha256, ...base } = report;
const blocked: ProductionReport = { ...base, status: 'blocked', counts: { pairs: 0, mounts: 0, holes: 0 },
  blocking: ['Нет подходящего образца.'] };
const consent = { dimensions: true, sample: true, material: true, opening: false };
const signal = new AbortController().signal;
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' };
const filename = 'ПРОВЕРКА-с-крепежом-редакция-7.b3d';
const binary = {
  'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store',
  'Content-Disposition': `attachment; filename="PRODUCTION-CHECK-rev-7.b3d"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  'X-Pero-Production-Kind': 'production-check', 'X-Pero-Production-Revision': report.revisionId,
  'X-Pero-Production-Release': 'blocked', 'X-Pero-Production-Sha256': candidateSha256, 'X-Pero-Production-Plan': planSha256,
};

async function isolated(run: (respond: (next: () => Response) => void, calls: unknown[]) => Promise<void>) {
  const saved = globalThis.fetch;
  try {
    let reply = () => new Response(JSON.stringify(report), { headers });
    const calls: unknown[] = [];
    globalThis.fetch = async (path, init) => {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.mode, 'same-origin');
      calls.push({ path, data: JSON.parse(String(init?.body)) });
      return reply();
    };
    await run(next => { reply = next; }, calls);
  } finally { globalThis.fetch = saved; }
}

it('считает по выбранной редакции без требований, не скачивает до явной сверки и не спрашивает про отсутствующие механизмы',
  () => isolated(async (respond, calls) => {
    const preview = await prepareProduction(project, signal);
    const path = `/api/web/approval3d/projects/${project.id}/revisions/${report.revisionId}/production/`;
    assert.deepEqual(calls, [{ path: path + 'prepare', data: { version: 1 } }]);
    for (const key of ['dimensions', 'sample', 'material'])
      await assert.rejects(preview.download({ ...consent, [key]: false }, signal));
    for (const moving of [{ doors: 2 }, { drawers: 7, drawerDirection: 'front' as const }]) {
      assert.equal(canDownloadProduction({ ...report, ...moving }, consent), false);
      assert.equal(canDownloadProduction({ ...report, ...moving }, { ...consent, opening: true }), true);
    }
    assert.equal(calls.length, 1);
    respond(() => new Response(bytes, { headers: binary }));
    const file = await preview.download(consent, signal);
    assert.equal(file.name, filename);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
    assert.deepEqual(calls[1], { path: path + 'copy.b3d', data: { version: 1, confirmed: true, materialConfirmed: true,
      kitId: kit.id, planSha256, candidateSha256 } });
    respond(() => new Response(JSON.stringify(blocked), { headers }));
    const denied = await prepareProduction(project, signal);
    assert.deepEqual(denied.report, blocked);
    await assert.rejects(denied.download(consent, signal));
    assert.equal(calls.length, 3);
  }));

it('проверяет все четыре стыка каждого корпуса независимо от числа внутренних панелей',
  () => isolated(async respond => {
    const two = { ...project, revision: { ...project.revision, cabinetCount: 2,
      carcass: { thicknessMm: 16, panelCount: 12 } } };
    await assert.rejects(prepareProduction(two, signal));
    respond(() => new Response(JSON.stringify({ ...report, counts: { pairs: 8, mounts: 16, holes: 32 } }), { headers }));
    assert.equal((await prepareProduction(two, signal)).report.counts.pairs, 8);
    await assert.rejects(prepareProduction({ ...two, revision: { ...two.revision, cabinetCount: 1 } }, signal));
    await assert.rejects(prepareProduction({ ...two, revision: { ...two.revision, cabinetCount: undefined } }, signal));
  }));

it('сверяет свободное движение с редакцией и требует его подтверждения без вымышленного механизма',
  () => isolated(async respond => {
    const moving = structuredClone(project);
    moving.revision.scene.motions.push({ id: 'm', name: 'Полка', kind: 'slide', delta: [0, 80, 0] });
    const revision = { ...moving.revision, freeMotionCount: 1,
      actual: { ...moving.revision.actual, drawers: 1, drawerDirection: 'mixed' as const } };
    const free = { ...report, unclassified: { slides: 1, hinges: 0 } };
    respond(() => new Response(JSON.stringify(free), { headers }));
    const preview = await prepareProduction({ ...moving, revision }, signal);
    assert.equal(canDownloadProduction(preview.report, consent), false);
    const markup = renderToStaticMarkup(createElement(ProductionResult, {
      report: preview.report, busy: false, onDownload: () => {},
    }));
    assert.match(markup, /линейных движений 1/iu);
    assert.match(markup, /средней кнопкой мыши по подвижной детали/u);
    assert.doesNotMatch(markup, /ящик|створк|фасад|в разные стороны/iu);
    assert.equal(markup.match(/type="checkbox"/gu)?.length, 4);
    respond(() => new Response(JSON.stringify({ ...report, drawers: 1, drawerDirection: 'mixed' }), { headers }));
    await assert.rejects(prepareProduction({ ...moving, revision }, signal));
  }));

it('не засчитывает свободное движение в заданное число фасадов и направление ящиков',
  () => isolated(async respond => {
    const moving = structuredClone(project);
    moving.revision.scene.motions.push({ id: 'm', name: 'Полка', kind: 'slide', delta: [0, 0, 80] },
      { id: 'h', name: 'Деталь', kind: 'hinge', angle: 0.1, pivot: [0, 0, 0] });
    const revision = { ...moving.revision, freeMotionCount: 2,
      actual: { ...dimensions, drawers: 1, doors: 1, drawerDirection: 'front' as const } };
    const unclassified = { slides: 1, hinges: 1 };
    for (const requirements of [{ drawers: 1 }, { doors: 1 }, { drawerDirection: 'front' as const }]) {
      const current = { ...moving, revision: { ...revision, requirements } };
      respond(() => new Response(JSON.stringify({ ...report, unclassified }), { headers }));
      await assert.rejects(prepareProduction(current, signal));
      respond(() => new Response(JSON.stringify({ ...blocked, unclassified }), { headers }));
      assert.equal((await prepareProduction(current, signal)).report.status, 'blocked');
    }
    respond(() => new Response(JSON.stringify({ ...report, unclassified }), { headers }));
    const requirements = { drawers: 0, doors: 0 };
    assert.equal((await prepareProduction({ ...moving, revision: { ...revision, requirements } }, signal)).report.status, 'review');
  }));

it('отсекает подмену параметров, контекста, флагов и повреждённый или слишком большой отчёт',
  () => isolated(async respond => {
    for (const patch of [
      { projectId: randomUUID() }, { revisionId: randomUUID() }, { revisionNumber: 8 }, { parts: report.parts + 1 },
      { dimensions: { ...dimensions, width: 599 } }, { drawers: 1, drawerDirection: 'front' }, { doors: 1 },
      { releaseAllowed: true }, { physicalDrillingVerified: true }, { connectionsVerified: true },
      { counts: { pairs: 4, mounts: 8, holes: 15 } }, { kit: { ...kit, thicknessMm: 18 }, carcassThicknessMm: 18 },
      { blocking: ['Требуется сверка.'] }, { outstanding: [] }, { candidateSha256: '' }, { owner: 'test' },
    ]) {
      respond(() => new Response(JSON.stringify({ ...report, ...patch }), { headers }));
      await assert.rejects(prepareProduction(project, signal));
    }
    for (const body of [JSON.stringify(report).replace('{', '{"version":1,'), ' '.repeat(65537), new Uint8Array([255])]) {
      respond(() => new Response(body, { headers }));
      await assert.rejects(prepareProduction(project, signal));
    }
    for (const field of Object.keys(headers)) {
      respond(() => new Response(JSON.stringify(report), { headers: { ...headers, [field]: 'other' } }));
      await assert.rejects(prepareProduction(project, signal));
    }
  }));

it('проверяет все заголовки, формат, длину и хеш файла, отмену и устаревшие ответы',
  () => isolated(async (respond, calls) => {
    const current = structuredClone(project);
    const preview = await prepareProduction(current, signal);
    for (const field of Object.keys(binary)) {
      respond(() => new Response(bytes, { headers: { ...binary, [field]: 'other' } }));
      await assert.rejects(preview.download(consent, signal));
    }
    for (const size of ['0', '33554433']) {
      respond(() => new Response(bytes, { headers: { ...binary, 'Content-Length': size } }));
      await assert.rejects(preview.download(consent, signal));
    }
    respond(() => new Response(new Uint8Array([...bytes, 9]), { headers: binary }));
    await assert.rejects(preview.download(consent, signal));
    const cancel = new AbortController();
    respond(() => { cancel.abort(); return new Response(bytes, { headers: binary }); });
    await assert.rejects(preview.download(consent, cancel.signal));
    respond(() => { current.revision.number++; return new Response(bytes, { headers: binary }); });
    await assert.rejects(preview.download(consent, signal));
    const before = calls.length;
    current.revision.number--;
    preview.report.dimensions.width++;
    await assert.rejects(preview.download(consent, signal));
    assert.equal(calls.length, before);
  }));

it('отличает занятый экспортёр от смены условий, оставляя повтор только для временной ошибки',
  () => isolated(async respond => {
    const preview = await prepareProduction(project, signal);
    for (const status of [429, 503, 409]) {
      respond(() => new Response(null, { status, headers: status === 409 ? { 'X-Pero-Production-Busy': '1' } : {} }));
      await assert.rejects(preview.download(consent, signal), ProductionTemporaryError);
    }
    respond(() => new Response(bytes, { headers: binary }));
    assert.equal((await preview.download(consent, signal)).name, filename);
    respond(() => new Response(null, { status: 409 }));
    await assert.rejects(preview.download(consent, signal), /заново/u);
  }));

it('отклоняет чужой формат даже при верном SHA-256 и поздний ответ на отменённую подготовку',
  () => isolated(async respond => {
    const invalid = 'Чужой формат';
    const hash = createHash('sha256').update(invalid).digest('hex');
    respond(() => new Response(JSON.stringify({ ...report, candidateSha256: hash }), { headers }));
    const preview = await prepareProduction(project, signal);
    respond(() => new Response(invalid, { headers: { ...binary, 'X-Pero-Production-Sha256': hash } }));
    await assert.rejects(preview.download(consent, signal), /формат/iu);
    const cancel = new AbortController();
    respond(() => { cancel.abort(); return new Response(JSON.stringify(report), { headers }); });
    await assert.rejects(prepareProduction(project, cancel.signal), { name: 'AbortError' });
  }));

function sketch(model: typeof scene, freeMotionCount?: number) {
  const revision = { id: 'a', number: 1, note: '', answer: '', createdAt: '', scene: model,
    ...(freeMotionCount !== undefined && { freeMotionCount }) };
  return renderToStaticMarkup(createElement(Approval3dSketch, {
    project: { id: 'p', currentId: 'a', name: model.name, updatedAt: '', revision, revisions: [revision] },
    disabled: false, onExpired() {},
  }));
}

it('предлагает щёлкнуть по самой полке без фасада и ручек даже при отсутствии данных о корпусе', () => {
  const shelf = compile({ name: 'Полка', size: [400, 18, 200],
    motions: [{ id: 'm', name: 'Ход', kind: 'slide', delta: [0, 0, 80] }],
    parts: [{ id: 'shelf', name: 'Полка', material: 'oak', size: [400, 18, 200], min: [0, 0, 0], motion: 'm' }],
  });
  for (const html of [sketch(shelf), sketch(shelf, 1)]) {
    assert.match(html, /средней кнопкой мыши по подвижной детали/u);
    assert.doesNotMatch(html, /фасад|ручк/iu);
  }
});

it('поясняет проверку анимации в БАЗИС 10 для подвижных эскизов и доступных сборок', () => {
  const assembly = (value: ProductionReport) => renderToStaticMarkup(createElement(ProductionResult, {
    report: value, busy: false, onDownload: () => {},
  }));
  const door = compile({ name: 'Шкаф', size: [400, 800, 300],
    cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'door', hinge: 'left', handle: 'bar' }] }] }],
  });
  assert.match(sketch(door, 0), /свойствах групп/u);
  for (const html of [sketch(door, 0), assembly({ ...report, doors: 1 })]) {
    assert.match(html, /анимаци/iu);
    assert.match(html, /БАЗИС 10/u);
    assert.match(html, /средней кнопкой мыши по фасаду/u);
    assert.match(html, /ещё раз/u);
    assert.match(html, /ручк/iu);
    assert.match(html, /не подтверждает монтаж петель или направляющих/u);
    assert.match(html, /Анимация не подтверждает наличие механизма, отсутствие столкновений или готовность к производству/u);
    assert.doesNotMatch(html, /сдвиг двери|18 мм/u);
  }
  for (const html of [sketch(scene), assembly(report), assembly({ ...blocked, doors: 1 })]) {
    assert.doesNotMatch(html, /анимаци|средней кнопкой|воспроизводятся в БАЗИСе/iu);
  }
});

it('показывает реальный узел, неподтверждённые замеры и только относящиеся к изделию вопросы', () => {
  const view = (value: ProductionReport) => renderToStaticMarkup(createElement(ProductionResult, {
    report: value, busy: false, onDownload: () => {},
  }));
  const html = view(report);
  for (const word of ['Можно скачать для проверки', 'Пробный узел', 'ЛДСП', '16 мм', '48 мм', '54 мм',
    '30 мм', 'Глубина', 'Скачать проверочную сборку B3D', 'До выпуска', '<svg', 'readonly', 'disabled'])
    assert.ok(html.toLowerCase().includes(word.toLowerCase()), word);
  assert.equal(html.match(/type="checkbox"/gu)?.length, 3);
  assert.doesNotMatch(html, /checked=""|петл|направляющ|открыван|[\u2022\u00b7]/iu);
  const moving = view({ ...report, drawers: 7, drawerDirection: 'left', doors: 2,
    outstanding: ['Сверьте 7 пар направляющих и петли.'] });
  assert.equal(moving.match(/type="checkbox"/gu)?.length, 4);
  for (const word of ['влево', 'открыван', '7 пар направляющих', 'петли']) assert.ok(moving.includes(word));
  const denied = view(blocked);
  assert.match(denied, /Требуется уточнение/u);
  assert.match(denied, /Нет подходящего образца/u);
  assert.doesNotMatch(denied, /Скачать проверочную сборку|checkbox/u);
});
