import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { makeTurn, type PhotoModel, type DeskSupportReport } from '../../apps/web/src/approval3d-api.js';
import * as parameters from '../../apps/web/src/Approval3dParameters.js';
import { Approval3dSketch } from '../../apps/web/src/Approval3dSketch.js';
import { Approval3dAssembly } from '../../apps/web/src/Approval3dAssembly.js';
import { assemblyBlock } from '../../apps/web/src/approval3d-assembly-api.js';

type Revision = PhotoModel['revision'];
const actual = { width: 1386, height: 765, depth: 548, drawers: 0, doors: 0 };
const requirements = { ...actual, carcassThicknessMm: 17.5, handles: 0, openColumns: [2, 1] };
const base: Revision = {
  id: 'old', number: 2, note: '', answer: '', createdAt: '', actual, requirements,
  carcass: { thicknessMm: 17.5, panelCount: 6 },
  scene: { name: 'Эскиз', size: [actual.width, actual.height, actual.depth], parts: [], materials: {},
    motions: [], assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' } },
};
const unresolved: DeskSupportReport = { status: 'unresolved', side: 'right', pedestal: 'left',
  question: 'На что справа опирается столешница?' };
const proposed: DeskSupportReport = { ...unresolved, status: 'proposed', kind: 'metal' };
const project = (revision: Revision): PhotoModel =>
  ({ id: 'project', currentId: 'latest', name: '', updatedAt: '', revisions: [], revision });
const editor = (revision?: Revision) => renderToStaticMarkup(createElement(parameters.Editor, {
  revision, value: revision?.requirements ?? {}, onApply() {}, onClose() {},
}));

it('показывает предложение только в модели и задаёт один вопрос о свободной стороне', () => {
  const revision = { ...base, deskSupport: proposed };
  const html = editor(revision);
  assert.match(html, /name="deskSupport"/);
  assert.match(html, /value="" selected="">Уточнить позже/);
  assert.match(html, /с места сидящего/iu);
  assert.equal(html.split(proposed.question!).length, 2);
  assert.match(html, /В модели.*металлическая рама справа/iu);
  assert.doesNotMatch(html, /value="pedestals"|undefined/);
  const comparison = renderToStaticMarkup(createElement(parameters.Comparison, { revision }));
  assert.match(comparison, /Опирание справа не подтверждено/u);
  assert.match(comparison, /Опора столешницы.*Не задано.*Металлическая рама.*справа/iu);
  assert.doesNotMatch(editor(base), /name="deskSupport"/);
  assert.match(editor(), /Уточнить позже/);
  const legacy = editor({ ...base, deskSupport: { ...unresolved, question: undefined } });
  assert.match(legacy, /На что опирается столешница справа.*\?/u);
});

it('собирает выбор из формы, сохраняет остальные замеры и отправляет его от выбранной редакции', async () => {
  const revision = { ...base, deskSupport: proposed };
  const deskSupport = { kind: 'metal', side: 'right' } as const;
  const next = { ...requirements, deskSupport };
  assert.match(parameters.changedParameters(next, requirements), /металлическая рама справа/iu);
  assert.equal(parameters.changedParameters(next, { ...next, deskSupport: { ...deskSupport } }), '');
  const repeat = await makeTurn(project({ ...revision, requirements: next }), 'Замени опору на ножки', [], undefined,
    false, { ...next, deskSupport: { ...deskSupport } });
  assert.deepEqual(repeat.requirements, requirements);
  const data = new FormData();
  for (const [key, value] of Object.entries(requirements)) data.set(key, String(value));
  data.set('deskSupport', '');
  assert.deepEqual(parameters.readParameters(data, revision), { value: requirements });
  data.set('deskSupport', 'metal');
  const { value } = parameters.readParameters(data, revision);
  assert.deepEqual(value, next);
  for (const quick of [true, false]) {
    const turn = await makeTurn(project(revision), '', [], undefined, quick, value);
    assert.deepEqual(JSON.parse(JSON.stringify(turn)), { instruction: '', projectId: 'project',
      baseRevisionId: 'old', requirements: next, ...(quick && { quick: true }) });
  }
  data.set('deskSupport', 'panel');
  data.set('width', '1450');
  const saved = { ...revision, deskSupport: { ...proposed, status: 'confirmed' as const }, requirements: next };
  assert.match(editor(saved), /value="metal" selected=""/);
  assert.doesNotMatch(editor(saved), /На что справа/);
  assert.deepEqual(parameters.readParameters(data, saved), {
    value: { ...requirements, width: 1450, deskSupport: { kind: 'panel', side: 'right' } },
  });
});

it('до фото допускает выбор без стороны, затем привязывает его к тумбам выбранной редакции', () => {
  const data = new FormData();
  data.set('deskSupport', 'legs');
  assert.deepEqual(parameters.readParameters(data), { value: { deskSupport: { kind: 'legs' } } });
  const revision = { ...base, requirements: undefined };
  for (const [pedestal, side] of [['right', 'left'], ['left', 'right'], ['none', 'both']] as const) {
    assert.deepEqual(parameters.readParameters(data, { ...revision, deskSupport: { ...unresolved, pedestal, side } }),
      { value: { deskSupport: { kind: 'legs', side } } });
  }
  const pair: Revision = { ...revision, deskSupport: { status: 'proposed', kind: 'pedestals', side: 'both', pedestal: 'both' } };
  assert.doesNotMatch(editor(pair), /value="legs"|value="wall"/);
  assert.equal(parameters.readParameters(data, pair).error?.key, 'deskSupport');
  data.set('deskSupport', 'pedestals');
  assert.deepEqual(parameters.readParameters(data, pair), { value: { deskSupport: { kind: 'pedestals', side: 'both' } } });
});

it('предупреждает до скачивания эскиза и не разрешает сборку даже с прежним решением', () => {
  const decision = { id: 'decision', number: 1, revisionId: base.id, mode: 'parameters' as const,
    confirmed: true, measurements: actual, order: '', questions: [], createdAt: '' };
  const sketch = (revision: Revision) => renderToStaticMarkup(createElement(Approval3dSketch, {
    project: project(revision), disabled: false, onExpired() {},
  }));
  const assembly = (revision: Revision) => renderToStaticMarkup(createElement(Approval3dAssembly, {
    project: project(revision), current: decision, onUnavailable() {},
  }));
  assert.equal(assemblyBlock(base, decision), '');
  for (const deskSupport of [unresolved, proposed]) {
    const revision = { ...base, deskSupport };
    assert.match(assemblyBlock(revision, decision), /опирание справа не подтверждено/iu);
    assert.doesNotMatch(assembly(revision), /<details/);
    assert.match(sketch(revision), /Опирание справа не подтверждено.*Скачать эскиз B3D/su);
    assert.doesNotMatch(sketch(revision), /disabled=""/);
  }
  const confirmed: Revision = { ...base, deskSupport: { status: 'confirmed', kind: 'legs', side: 'left', pedestal: 'right' },
    requirements: { ...requirements, deskSupport: { kind: 'legs', side: 'left' } } };
  assert.equal(assemblyBlock(confirmed, decision), '');
  assert.match(assembly(confirmed), /<details/);
  assert.doesNotMatch(sketch(confirmed), /опирание .*не подтверждено/iu);
  assert.match(sketch(confirmed), /прочность/iu);
  assert.ok(assemblyBlock({ ...confirmed, requirements: { ...requirements, deskSupport: { kind: 'metal', side: 'left' } } }, decision));
  const wall: Revision = { ...confirmed, deskSupport: { ...confirmed.deskSupport!, kind: 'wall' },
    requirements: { ...requirements, deskSupport: { kind: 'wall', side: 'left' } } };
  assert.match(assemblyBlock(wall, decision), /к стене/iu);
  assert.match(sketch(wall), /к стене.*Скачать эскиз B3D/isu);
  assert.doesNotMatch(assembly(wall), /<details/);
  assert.doesNotMatch(editor(wall), /в модели крепление к стене/iu);
  const comparison = renderToStaticMarkup(createElement(parameters.Comparison, { revision: wall }));
  assert.match(comparison, /Крепление к стене слева<\/td><td>Крепление не показано/);
});

it('закрывает сборку до выбора образца для непроверяемой схемы, сохраняя эскиз и обычный корпус', () => {
  const revision: Revision = { ...base, deskSupportBlocked: true };
  const current = { id: 'decision', number: 1, revisionId: base.id, mode: 'parameters' as const,
    confirmed: true, measurements: actual, order: '', questions: [], createdAt: '' };
  const reason = assemblyBlock(revision, current);
  assert.match(reason, /нельзя проверить опирание/iu);
  assert.doesNotMatch(reason, /«Параметрах»|нет опор|опора отсутствует/iu);
  const assembly = renderToStaticMarkup(createElement(Approval3dAssembly, {
    project: project(revision), current, onUnavailable() {},
  }));
  assert.doesNotMatch(assembly, /<details|type="file"/);
  assert.doesNotMatch(editor(revision), /name="deskSupport"/);
  const sketch = renderToStaticMarkup(createElement(Approval3dSketch, {
    project: project(revision), disabled: false, onExpired() {},
  }));
  assert.match(sketch, /нельзя проверить опирание.*Скачать эскиз B3D/isu);
  assert.doesNotMatch(sketch, /disabled=""/);
  assert.equal(assemblyBlock(base, current), '');
});

it('различает четыре ножки стола и две ножки с одной стороны', () => {
  const deskSupport = { kind: 'legs', side: 'both' } as const;
  assert.match(parameters.changedParameters({ deskSupport }), /четыре ножки/iu);
  const html = editor({ ...base, deskSupport: { ...deskSupport, status: 'proposed', pedestal: 'none' } });
  assert.match(html, /В модели четыре ножки/iu);
  assert.match(html, /value="legs">Четыре ножки/u);
  assert.match(parameters.changedParameters({ deskSupport: { kind: 'legs', side: 'left' } }), /две ножки слева/iu);
});
