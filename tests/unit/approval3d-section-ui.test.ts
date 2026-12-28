import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { makeTurn, type PhotoModel } from '../../apps/web/src/approval3d-api.js';
import { changedParameters, Comparison, Editor, readParameters } from '../../apps/web/src/Approval3dParameters.js';
import { readSketch } from '../../apps/web/src/approval3d-sketch.js';

type Revision = PhotoModel['revision'];
const id = '11111111-2222-4333-8444-555555555555';
const measurements = { width: 1400, depth: 470, handles: 0 };
const firstX = 510.05000000000007;
const saved = { kind: 'open' as const, row: 1, xMm: [701.5] };
const requirements = { ...measurements, sectionAxes: [saved] };
const group = [1, 2].map(row => ({ kind: 'drawers' as const, row, xMm: [firstX, 942] }));
const revision: Revision = {
  id, number: 2, note: '', answer: '', createdAt: '', requirements,
  scene: { name: 'Эскиз', size: [1400, 900, 470], parts: [], materials: {}, motions: [],
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'assumed', depth: 'confirmed' } },
  sectionAxes: [
    { ...saved, xMm: [701.500000000001], leftMm: 20, rightMm: 1380, status: 'confirmed', linkedRows: [1], pairSeams: [] },
    { kind: 'doors', row: 2, xMm: [700], leftMm: 20, rightMm: 1380, status: 'proposed', linkedRows: [2], pairSeams: [1] },
    ...group.map(row => ({ ...row, leftMm: 20, rightMm: 1380, status: 'proposed' as const, linkedRows: [1, 2], pairSeams: [] })),
  ],
};
const project: PhotoModel = { id, currentId: 'latest', name: '', updatedAt: '', revisions: [], revision };
const editor = (input?: Revision, value = input?.requirements ?? {}) => renderToStaticMarkup(createElement(Editor, {
  revision: input, value, onApply() {}, onClose() {},
}));
function form() {
  const data = new FormData();
  for (const [key, value] of Object.entries(measurements)) data.set(key, String(value));
  data.set('sectionRevision', id);
  data.set('axis-open-1-1', '701,5');
  data.set('axis-doors-2-1', '700');
  data.set('axis-drawers-1-1', '510,05000000000007');
  data.set('axis-drawers-1-2', '942');
  return data;
}

it('показывает шкалу модели, вид шва и общие перегородки без автоматического выбора', () => {
  assert.doesNotMatch(editor(), /name="axis-/);
  const html = editor(revision);
  assert.match(html, /name="sectionRevision"[^>]+value="11111111/);
  assert.match(html, /name="axis-drawers-1-1"[^>]+value="510,05000000000007"/);
  assert.match(html, /class="photo-axis-overlay"[^>]+>510,05</);
  assert.match(html, /Ряды 1, 2/iu);
  assert.match(html, /без перегородки/iu);
  assert.match(html, /Перегородка 1/);
  assert.match(html, /name="confirm-drawers-1"/);
  assert.doesNotMatch(html, /checked=""|name="axis-drawers-2/);
  const comparison = renderToStaticMarkup(createElement(Comparison, { revision }));
  assert.match(comparison, /photo-axis-report/);
  assert.match(comparison, /Подтверждено/);
  assert.match(comparison, /Предложение/);
  assert.match(comparison, /510,05/);
  assert.match(comparison, /431,95/);
  assert.match(comparison, /left:50%/);
});

it('сохраняет точное X из модели, прежние замеры и отправляет только выбранную группу из истории', async () => {
  const data = form();
  assert.deepEqual(readParameters(data, revision), { value: requirements });
  data.set('confirm-drawers-1', 'on');
  assert.deepEqual(readParameters(data, revision).value?.sectionAxes, [saved, ...group]);
  data.set('axis-drawers-1-2', '952.123456789');
  data.set('carcassThicknessMm', '16,5');
  data.set('width', '1500');
  const rows = group.map(row => ({ ...row, xMm: [firstX, 952.123456789] }));
  const changes = { ...measurements, width: 1500, carcassThicknessMm: 16.5 };
  const { value } = readParameters(data, revision);
  assert.deepEqual(value, { ...changes, sectionAxes: [saved, ...rows] });
  assert.match(editor(revision, value), /name="confirm-drawers-1"[^>]+checked=""/);
  assert.match(changedParameters(value, requirements), /Ящики.*952,123456789/i);
  assert.equal(changedParameters(requirements, requirements), '');
  const turn = await makeTurn(project, '', [], undefined, true, value);
  assert.deepEqual(turn.requirements, { ...changes, sectionAxes: rows });
  assert.equal(turn.baseRevisionId, revision.id);
});

it('не отправляет прежний замер при замене числа в чате, но сохраняет введённый конфликт', async () => {
  const text = 'Оси ниш ряда 1 слева в мм 750';
  const chat = await makeTurn(project, text, [], undefined, false, requirements);
  assert.deepEqual(chat.requirements, measurements);
  const replacement = { ...requirements, sectionAxes: [{ ...saved, xMm: [701.50001] }] };
  const conflict = await makeTurn(project, text, [], undefined, false, replacement);
  assert.deepEqual(conflict.requirements, replacement);
  assert.ok(changedParameters(replacement, requirements));
});

it('требует подтвердить правку, проверяет координаты, ширину и привязку к редакции', () => {
  const data = form();
  data.set('axis-drawers-1-2', '940');
  assert.equal(readParameters(data, revision).error?.key, 'confirm-drawers-1');
  data.set('confirm-drawers-1', 'on');
  for (const bad of ['', 'NaN', 'Infinity', '1e3', '920.00000000000000001', '900 910', '510,05', '500', '1380']) {
    data.set('axis-drawers-1-2', bad);
    assert.equal(readParameters(data, revision).error?.key, 'axis-drawers-1-2', bad);
  }
  data.set('axis-drawers-1-2', '970');
  assert.ok(readParameters(data, { ...revision, id: 'other' }).error);
  data.delete('width');
  const assumed: Revision = { ...revision, requirements: undefined, scene: { ...revision.scene,
    dimensionSources: { ...revision.scene.dimensionSources, width: 'assumed' } } };
  data.set('axis-open-1-1', '701,500000000001');
  assert.equal(readParameters(data, assumed).error?.key, 'width');
  data.set('width', '1400');
  assert.ok(readParameters(data, assumed).value);
});

it('не принимает отметку ширины из файла за замер сотрудника и позволяет внести его вместе с осями', () => {
  const imported: Revision = { ...revision, requirements: undefined,
    sectionAxes: revision.sectionAxes?.map(row => ({ ...row, status: 'proposed' })) };
  const data = form();
  data.delete('width');
  data.set('axis-open-1-1', '701,500000000001');
  assert.ok(readParameters(data, imported).value);
  data.set('confirm-drawers-1', 'on');
  const error = readParameters(data, imported).error;
  assert.equal(error?.key, 'width');
  assert.match(error.message, /Подтвердите ширину изделия/);
  assert.match(editor(imported), /Подтвердите ширину изделия/);
  assert.doesNotMatch(editor(imported), /name="width"[^>]+value="1400"/);
  data.set('width', '1400');
  const { value } = readParameters(data, imported);
  assert.deepEqual(value, { ...measurements, sectionAxes: group });
  assert.deepEqual(readParameters(data, imported), { value });
});

it('показывает правку поверх шкалы всего изделия, пока размеры и порядок осей допустимы', () => {
  const change = (x: number, width = 1400) => editor(revision, {
    ...measurements, width, sectionAxes: [{ ...saved, xMm: [x] }],
  });
  const html = change(525);
  assert.match(html, /data-state="editing">Правка/);
  assert.match(html, /left:37\.5%/);
  assert.match(html, /По модели 701,5 мм/);
  assert.match(html, /наружные грани боковин.*20.*1380/iu);
  assert.match(html, /свес/iu);
  assert.doesNotMatch(html, />Подтверждено</);
  const resized = change(525, 1500);
  assert.doesNotMatch(resized, /left:37\.5%/);
  assert.match(resized, /сохранённ.*ширин/iu);
  assert.match(change(8), /сохранённ.*координат/iu);
  const offCenter = editor(revision, { ...measurements, sectionAxes: [saved, { kind: 'doors', row: 2, xMm: [700.00001] }] });
  assert.match(offCenter, /середин.*пар/iu);
  assert.doesNotMatch(offCenter, /left:50\.0000/);
});

it('сокращает трети на экране и отличает нетронутое поле от нового точного ввода', () => {
  const xMm = [20 + 1360 / 3, 20 + 2720 / 3];
  const thirds: Revision = { ...revision, sectionAxes: revision.sectionAxes?.map(row =>
    row.kind === 'drawers' ? { ...row, xMm } : row) };
  const html = editor(thirds);
  assert.match(html, /≈\s*473,333/);
  assert.match(html, /≈\s*926,667/);
  assert.match(html, /name="axis-drawers-1-1"[^>]+value="473,3333333333333"/);
  assert.match(html, /class="photo-axis-overlay" aria-hidden="true">≈ 473,333</);
  assert.doesNotMatch(html, /name="rounded-axis-/);
  const table = renderToStaticMarkup(createElement(Comparison, { revision: thirds }));
  assert.match(table, /≈\s*453,333/);
  assert.match(table, /473,3333333333333/);
  const data = form();
  data.set('confirm-drawers-1', 'on');
  for (const [i, x] of xMm.entries()) data.set(`axis-drawers-1-${i + 1}`, String(x).replace('.', ','));
  const exact = readParameters(data, thirds).value;
  assert.deepEqual(exact?.sectionAxes?.slice(1), group.map(row => ({ ...row, xMm })));
  assert.match(editor(thirds, exact), /name="axis-drawers-1-1"[^>]+value="473,3333333333333"/);
  assert.ok(exact);
  const pending = changedParameters(exact, requirements, thirds.sectionAxes);
  assert.match(pending, /≈473,333 ≈926,667/);
  assert.doesNotMatch(pending, /3333333/);
  data.set('axis-drawers-1-1', '473,333');
  assert.deepEqual(readParameters(data, thirds).value?.sectionAxes?.[1].xMm, [473.333, xMm[1]]);
  data.set('axis-drawers-1-1', '473,3321234567');
  assert.deepEqual(readParameters(data, thirds).value?.sectionAxes?.[1].xMm, [473.3321234567, xMm[1]]);
  data.set('axis-drawers-1-1', '926,6668');
  assert.equal(readParameters(data, thirds).error?.key, 'axis-drawers-1-2');
});

it('не отбрасывает точный замер сотрудника и позволяет заменить его целым числом', async () => {
  const x = 512.000000000022;
  const data = form();
  data.set('confirm-open-1', 'on');
  data.set('axis-open-1-1', '512,000000000022');
  const next = readParameters(data, revision).value!;
  assert.deepEqual(next.sectionAxes, [{ ...saved, xMm: [x] }]);
  assert.match(changedParameters(next, requirements, revision.sectionAxes), /512,000000000022/);
  const updated = { ...revision, requirements: next,
    sectionAxes: revision.sectionAxes?.map(row => row.kind === 'open' ? { ...row, xMm: [x] } : row) };
  const html = editor(updated);
  assert.match(html, /name="axis-open-1-1"[^>]+value="512,000000000022"/);
  assert.match(html, /aria-label="Ниши, полоса 1, перегородка 1, мм"/);
  assert.match(html, /class="photo-axis-overlay" aria-hidden="true">≈ 512</);
  assert.match(renderToStaticMarkup(createElement(Comparison, { revision: updated })), /512,000000000022/);
  assert.deepEqual(readParameters(data, updated).value, next);
  data.set('axis-open-1-1', '512');
  const value = readParameters(data, updated).value!;
  const turn = await makeTurn({ ...project, revision: updated }, '', [], undefined, false, value);
  assert.deepEqual(turn.requirements?.sectionAxes, [{ ...saved, xMm: [512] }]);
});

it('сверяет количество подтверждённых рядов в ответе эскиза вместе с редакцией и файлом', async () => {
  const body = Uint8Array.from([66, 90, 56, 53, 1, 0, 0, 255, 0, 3]);
  const headers = new Headers({
    'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
    'Content-Disposition': 'attachment; filename="SKETCH-rev-2.b3d"; filename*=UTF-8\'\'' + encodeURIComponent('ЭСКИЗ-редакция-2.b3d'),
    'X-Pero-Sketch-Kind': 'approval-sketch', 'X-Pero-Sketch-Revision': id,
    'X-Pero-Sketch-Parts': '0', 'X-Pero-Sketch-Motions': '0',
    'X-Pero-Sketch-Warnings': 'incomplete=0,radii=0,extruded=0,turned=0',
    'X-Pero-Sketch-Sha256': createHash('sha256').update(body).digest('hex'),
  });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { headers });
  const signal = new AbortController().signal;
  try {
    await readSketch({ ...project, revision: { ...revision, requirements: undefined, sectionAxes: undefined } }, signal);
    await assert.rejects(readSketch(project, signal), /редакции/);
    headers.set('X-Pero-Sketch-Sections', '2');
    await assert.rejects(readSketch(project, signal), /редакции/);
    headers.set('X-Pero-Sketch-Sections', '1');
    assert.equal((await readSketch(project, signal)).file.size, body.length);
  } finally {
    globalThis.fetch = original;
  }
});
