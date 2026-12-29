import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { makeTurn, readModel, sendTurn, type PhotoModel } from '../../apps/web/src/approval3d-api.js';
import { changedParameters, Comparison, Editor, readParameters } from '../../apps/web/src/Approval3dParameters.js';

type Revision = PhotoModel['revision'];
const revision: Revision = {
  id: 'previous', number: 2, note: '', answer: '', createdAt: '', quick: true,
  actual: { width: 850, depth: 510, height: 740, drawers: 3, doors: 0 },
  canEditDrawerBox: true, requirements: { width: 850, handles: 3 },
  scene: { name: 'Комод', size: [850, 740, 510], parts: [], materials: {}, motions: [],
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'assumed', depth: 'assumed' } },
};
const inset = {
  bottom: 'insetRear' as const, wallMm: 15.5, bottomMm: 10, gapMm: 9.25, riseMm: 12, depthMm: 420, travelMm: 345,
};
const saved = { ...revision.requirements, drawerBox: inset };
const current = { ...revision, requirements: saved };
const project: PhotoModel = { id: 'cabinet', currentId: 'latest', name: '', updatedAt: '', revisions: [], revision: current };

function form() {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    width: '850', handles: '3', drawerBoxRevision: revision.id, drawerBoxEnabled: 'on', drawerBoxBottom: 'insetRear',
    drawerWallMm: '15,5', drawerBottomMm: '10', drawerGapMm: '9.25', drawerRiseMm: '12',
    drawerDepthMm: '420', drawerTravelMm: '345', drawerHeightMm: '',
  })) data.set(key, value);
  return data;
}

it('передаёт замеры всех коробов в выбранную редакцию, сохраняя ручки и режим проекта', async () => {
  const { value } = readParameters(form(), revision);
  assert.deepEqual(value, { width: 850, handles: 3, drawerBox: inset });
  const turn = await makeTurn({ ...project, revision }, '', [], undefined, true, value);
  assert.ok('baseRevisionId' in turn);
  assert.equal(turn.baseRevisionId, revision.id);
  assert.equal(turn.quick, true);
  assert.equal(turn.instruction, '');
  assert.deepEqual(turn.requirements, value);
});

it('не повторяет настройку при правке через чат и не теряет явное изменение хода в форме', async () => {
  const command = 'Все ящики: стенки 15 мм, дно накладное 9 мм, зазор сбоку 11 мм, глубина короба 410 мм, ход 330 мм';
  const chat = await makeTurn(project, command, [], undefined, true, { ...saved, drawerBox: { ...inset } });
  assert.deepEqual(chat.requirements, revision.requirements);
  assert.equal(chat.instruction, command);
  assert.equal(changedParameters(saved, saved), '');
  const draft = { ...saved, drawerBox: { ...inset, travelMm: 355 } };
  const conflict = await makeTurn(project, command, [], undefined, true, draft);
  assert.deepEqual(conflict.requirements, draft);
  assert.match(changedParameters(draft, saved), /всех ящиков.*стенки 15,5 мм.*вкладное 10 мм.*подъём дна 12 мм.*9,25 мм.*420 мм.*355 мм/i);
  const data = form();
  data.delete('drawerBoxEnabled');
  data.set('drawerTravelMm', '355');
  const cleared = readParameters(data, current).value;
  assert.ok(cleared);
  assert.equal(changedParameters(cleared, saved), '');
  assert.deepEqual((await makeTurn(project, 'Измени цвет фасада', [], undefined, true, cleared)).requirements, revision.requirements);
  assert.equal(current.requirements.drawerBox.travelMm, 345);
});

const editor = (input?: Revision, value = input?.requirements ?? {}) => renderToStaticMarkup(createElement(Editor, {
  revision: input, value, onApply() {}, onClose() {},
}));

it('показывает настройки только для доступной редакции, при открытии не подставляет чужие замеры', () => {
  assert.doesNotMatch(editor(), /data-drawer-box/);
  assert.doesNotMatch(editor({ ...revision, canEditDrawerBox: undefined }), /data-drawer-box/);
  const first = editor(revision);
  assert.match(first, /data-drawer-box.*Короба ящиков/);
  assert.match(first, /name="drawerBoxEnabled"/);
  assert.doesNotMatch(first, /checked=""|name="drawerWallMm"/);
  assert.match(first, /Все ящики: стенки/);
  const report = renderToStaticMarkup(createElement(Comparison, { revision: current }));
  assert.match(report, /Короба ящиков.*вкладное 10 мм.*зазор сбоку 9,25 мм.*ход 345 мм/);
  assert.doesNotMatch(editor(current), /checked=""/);
  const draft = editor(current, { ...saved, drawerBox: { ...inset, heightMm: 110 } });
  assert.match(draft, /name="drawerBoxEnabled"[^>]+checked=""/);
  assert.match(draft, /name="drawerBoxBottom".*value="insetRear" selected=""/);
  assert.match(draft, /name="drawerWallMm"[^>]+value="15,5"/);
  assert.match(draft, /name="drawerHeightMm"[^>]+value="110"/);
  assert.match(draft, /Подъём дна, мм/);
  assert.match(draft, /без пазов/iu);
  assert.match(draft, /направляющ/iu);
});

it('проверяет обязательные замеры, сочетания размеров и привязку к выбранной редакции', () => {
  for (const [name, raw] of [
    ['drawerBoxBottom', ''], ['drawerBoxBottom', 'grooved'], ['drawerBottomMm', ''], ['drawerWallMm', '-1'],
    ['drawerGapMm', '0'], ['drawerRiseMm', '0'], ['drawerDepthMm', '1e2'], ['drawerTravelMm', '420,01'],
    ['drawerHeightMm', '22'], ['drawerHeightMm', '100.000000000000000001'], ['drawerWallMm', 'Infinity'],
  ]) {
    const data = form();
    data.set(name, raw);
    const error = readParameters(data, revision).error;
    assert.ok(error);
    assert.equal(error.key, name, raw);
    assert.match(error.message, /[а-я]/iu);
  }
  assert.equal(readParameters(form(), { ...revision, id: 'later' }).error?.key, 'drawerBoxEnabled');
  assert.equal(readParameters(form(), { ...revision, canEditDrawerBox: undefined }).error?.key, 'drawerBoxEnabled');
  const mixed = form();
  mixed.set('width', '900');
  assert.equal(readParameters(mixed, revision).error?.key, 'drawerBoxEnabled');
});

it('отправляет накладное дно с нулевым подъёмом и явной высотой, не наследуя подъём вкладного', () => {
  const data = form();
  data.set('drawerBoxBottom', 'overlay');
  data.delete('drawerRiseMm');
  data.set('drawerHeightMm', '99,25');
  const { value } = readParameters(data, current);
  assert.ok(value);
  assert.deepEqual(value.drawerBox, { ...inset, bottom: 'overlay', riseMm: 0, heightMm: 99.25 });
  assert.match(changedParameters(value, saved), /накладное.*высота боковины 99,25 мм/);
  assert.doesNotMatch(editor(current, value), /name="drawerRiseMm"/);
  data.set('drawerRiseMm', '12');
  assert.equal(readParameters(data, current).error?.key, 'drawerBoxBottom');
});

it('не отправляет черновик коробов в новое изделие или редакцию без доступной правки', async () => {
  const other = { ...project, revision: { ...revision, canEditDrawerBox: undefined } };
  for (const target of [undefined, other]) {
    await assert.rejects(makeTurn(target, '', [], undefined, true, saved), /редакци/iu);
  }
});

it('не принимает ответ с потерянными или изменёнными замерами за успех', async () => {
  const updated = { ...current, id: 'latest', number: 3 };
  const turn = await makeTurn({ ...project, revision }, '', [], undefined, true, saved);
  const original = globalThis.fetch;
  const signal = new AbortController().signal;
  const submit = () => sendTurn(turn, '0'.repeat(32), signal);
  let requirements: Revision['requirements'] = updated.requirements;
  globalThis.fetch = async () => Response.json({
    project: { ...project, revision: { ...updated, requirements }, revisions: [revision, updated] },
  });
  try {
    assert.deepEqual((await submit()).project.revision.requirements, saved);
    requirements = { ...saved, drawerBox: { ...inset, depthMm: 425 } };
    await assert.rejects(submit(), /короб/iu);
    requirements = { ...saved, drawerBox: { ...inset, riseMm: 0 } };
    await assert.rejects(readModel(project.id, 'latest', signal), /редакци/iu);
    requirements = { ...saved, drawerBox: undefined };
    await assert.rejects(submit(), /короб/iu);
  } finally {
    globalThis.fetch = original;
  }
});
