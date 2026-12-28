import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { assemblyGroups, pairLabels, AssemblyChoices, mm } from '../../apps/web/src/Approval3dAssemblyChoices.js';
import { AssemblyResult } from '../../apps/web/src/Approval3dAssemblyResult.js';
import type { AssemblyPair, AssemblyReport, AssemblySample } from '../../apps/web/src/approval3d-assembly-api.js';

const scene = compile({ name: 'Этажи', size: [430, 940, 360],
  cabinets: ['upper', 'lower'].map((id, i) => ({ id, size: [430, 470, 360], origin: [0, (1 - i) * 470, 0],
    thickness: 18, sections: [{ rows: [{ kind: 'open' }] }] })) });
const material = { faceMaterial: 'ЛДСП', edgeMaterial: 'Сверьте в БАЗИСе' };
const sample: AssemblySample = { ownerUid: 5, faceUid: 1, edgeUid: 2, fastId: 7, entry: [42.125, 19, 0],
  hasMesh: true, faceMm: 18, edgeMm: 18, throughDiameterMm: 8, edgeDiameterMm: 5, edgeDepthMm: 22,
  secondaryStart: 'face', ...material };
const pairs: AssemblyPair[] = ['upper', 'lower'].map((id, i) => ({ cabinetId: id,
  faceId: id + '.right', edgeId: id + '.base', faceUid: 1 + i * 2, edgeUid: 2 + i * 2,
  faceRole: 'right', edgeRole: 'base', lengthMm: 356, ...material }));

it('группирует одну запись по осям и плитам, сохраняет выбор конкретной позиции', () => {
  const other = { ...sample, ownerUid: 6, entry: [4, 20, 1] as [number, number, number] };
  const groups = assemblyGroups([sample, other, { ...sample, fastId: 8, ownerUid: 7 },
    { ...sample, ownerUid: 8, edgeDepthMm: 21 }, { ...sample, ownerUid: 9, secondaryStart: 'edge' }]);
  assert.deepEqual(groups.map(group => group.map(s => s.ownerUid)), [[5, 6], [7], [8], [9]]);
});

it('определяет ярус по реальной высоте и показывает отсутствие сетки без автоматического выбора стыков', () => {
  const labels = pairLabels(scene, pairs);
  assert.match(labels[0].place, /Ярус 2 из 2/u);
  assert.match(labels[1].place, /Ярус 1 из 2 снизу/u);
  const hidden = { ...sample, hasMesh: false };
  const markup = renderToStaticMarkup(createElement(AssemblyChoices, {
    samples: [hidden], labels, thickness: 18,
    fields: { sample: hidden, pairs: [], start: '', end: '' }, change: () => {},
  }));
  for (const word of ['Правая боковина и дно', 'Выбрать все', 'Отступ сзади, мм', 'Отступ спереди, мм',
    '42,125', 'наружной пласти', '22 мм', 'сетки', 'ЛДСП']) assert.ok(markup.includes(word), word);
  assert.doesNotMatch(markup, /checked=""|value="0"|ownerUid|FastID|[\u2022\u00b7]/iu);
});

it('показывает значимые дроби, не создаёт лишний ярус из погрешности положения', () => {
  assert.equal(mm(115.00000000000003), '115 мм');
  assert.equal(mm(77.123456789), '77,123456789 мм');
  const beside = structuredClone(scene);
  const base = beside.parts.find(p => p.id === 'upper.base')!;
  base.center[1] -= 470 - 1e-13;
  base.center[0] += 500;
  const labels = pairLabels(beside, pairs);
  assert.doesNotMatch(labels[0].place, /Ярус/u);
  assert.match(labels[1].place, /Корпус 1 из 2/u);
});

it('связывает форму крепежа и редактор с одним ключом решения без дублирования соседних узлов React', async () => {
  const source = await readFile(new URL('../../apps/web/src/Approval3dEngineering.tsx', import.meta.url), 'utf8');
  // Два соседних узла с одинаковым ключом оставляли в окне копии формы при обновлении истории.
  assert.equal(source.match(/key=\{current\?\.id\}/gu)?.length, 1);
  assert.match(source, /<fieldset key=\{current\?\.id\}[^>]*>\s*\{!edit && !review && !busy && <Approval3dAssembly /u);
});

it('в таблице сохраняет десятичный отступ даже рядом с целым числом', () => {
  const startMm = 99.99999999999997;
  const report: AssemblyReport = {
    version: 1, kind: 'approval-assembly', status: 'incomplete', decisionId: 'd', revisionId: 'r',
    referenceSha256: 'a'.repeat(64), sketchSha256: 'b'.repeat(64), parts: scene.parts.length,
    motions: 0, dimensions: { width: 430, height: 940, depth: 360 }, carcassThicknessMm: 18,
    releaseAllowed: false, connectionsVerified: false, physicalDrillingVerified: false,
    materialCompatibilityVerified: false, samples: [sample], pairs, issues: ['Проверьте стык.'],
    limitations: ['Сверьте материал.'],
    placements: [{ ownerUid: 10, faceUid: 1, edgeUid: 2, sample, entry: [430, 479, startMm] }],
  };
  const markup = renderToStaticMarkup(createElement(AssemblyResult, { scene, report,
    selection: { sample, pairs: [pairs[0]], choices: report, offsets: { startMm } } }));
  assert.match(markup, /Сзади 99,99999999999997 мм/u);
});
