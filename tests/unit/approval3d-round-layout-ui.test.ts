import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PhotoModel } from '../../apps/web/src/approval3d-api.js';
import * as parameters from '../../apps/web/src/Approval3dParameters.js';

const revision: PhotoModel['revision'] = {
  id: 'preview', number: 4, note: '', answer: '', createdAt: '',
  actual: { width: 468, depth: 490, height: 715, drawers: 3, doors: 0, drawerDirection: 'front' },
  requirements: { width: 468, drawers: 3 },
  layout: { drawerRows: [1, 1, 1], doorRows: [], openCells: 0, handles: 3 },
  scene: { name: 'Эскиз', size: [468, 715, 468], parts: [], materials: {}, motions: [],
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'assumed', depth: 'calculated' } },
};
const radial = { ...revision, layout: { ...revision.layout, diameter: 468 } };

test('В параметрах круглого корпуса видны диаметр и полная глубина с ручками', () => {
  const view = renderToStaticMarkup(createElement(parameters.Comparison, { revision: radial }));
  assert.match(view, /Круглый корпус.*[Дд]иаметр.*468 мм/);
  assert.match(view, /Глубина с ручками.*Не задано.*490 мм/);
  const edit = renderToStaticMarkup(createElement(parameters.Editor, {
    revision: radial, value: revision.requirements!, onApply() {}, onClose() {},
  }));
  assert.match(edit, /Диаметр корпуса, мм.*name="width"/);
  assert.match(edit, /Глубина с ручками, мм.*name="depth"/);
  assert.doesNotMatch(edit, /толщину боковин/);
  const straight = renderToStaticMarkup(createElement(parameters.Comparison, { revision }));
  assert.doesNotMatch(straight, /Круглый корпус|Диаметр/);
});

test('Для тумбы с одной колонкой добавляет в черновик одно уточнение формы и сохраняет текст', () => {
  const prior = 'Сохрани светлую отделку.  ';
  const request = parameters.roundDraft(revision, prior);
  assert.ok(request?.startsWith(prior));
  assert.match(request!, /круглой.*сверху/);
  assert.equal(parameters.roundDraft(revision, request!), undefined);
  assert.equal(parameters.roundDraft(revision, 'а'.repeat(7999)), undefined);
  assert.equal(parameters.roundDraft(radial, ''), undefined);
  assert.equal(parameters.roundDraft({ ...revision, layout: { drawerRows: [2, 1] } }, ''), undefined);
  assert.equal(parameters.roundDraft({ ...revision, actual: { ...revision.actual!, doors: 1 } }, ''), undefined);
  assert.equal(parameters.roundDraft({ ...revision, requirements: { carcassThicknessMm: 15 } }, ''), undefined);
  const html = renderToStaticMarkup(createElement(parameters.Comparison, { revision, onRound() {} }));
  assert.match(html, /<button type="button"[^>]*>Добавить в чат «Круглый корпус»<\/button>/);
});
