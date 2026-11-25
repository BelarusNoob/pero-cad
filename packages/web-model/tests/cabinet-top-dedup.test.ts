import { expect, it } from 'vitest';
import { reconcilePhotoCaseworkLayout } from '../src/fast-casework-observation.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import type { SourceNote } from '../src/reference-context.js';

const brief = 'Четыре выдвижных ящика. Фасады — шпон дуба.';

function casework(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{
    id: 'dresser', name: 'Комод', kind: 'cabinet', bbox: [288, 472, 715, 968],
    dimensions: { widthMm: 1115, heightMm: 1340, depthMm: 400 },
    faces: [506, 569, 686, 804].map((top, index) => ({ kind: 'drawer', bbox: [324, top, 682, [569, 686, 804, 968][index]], finish: 'шпон дуба' })),
  }], accessories: [{ id: 'upper-band', kind: 'shelf', parentId: 'dresser', bbox: [281, 467, 716, 499], finish: 'шпон дуба' }] };
}

it('сохраняет крышку и согласованный габарит, если визуальная полоса дублирует верх корпуса', () => {
  const original = casework();
  const revised = reconcilePhotoCaseworkLayout(original, brief);
  expect(revised.accessories).toEqual([]);
  expect(revised.blocks).toEqual(original.blocks);
  expect(original.accessories).toHaveLength(1);
  const { scene } = compileWebModel(compileFastCasework({ layout: original, brief }).spec);
  expect(scene.bounds.max.map((value, axis) => value - scene.bounds.min[axis])).toEqual([1115, 1340, 400]);
  expect(scene.panels.filter(panel => panel.role === 'top')).toHaveLength(1);
  expect(scene.panels.filter(panel => panel.role === 'shelf')).toHaveLength(0);
  expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(4);
});

it.each([
  ['полка над корпусом', [288, 420, 714, 435]], ['полка сбоку', [727, 467, 969, 488]],
  ['видимый широкий свес', [265, 467, 738, 499]], ['тонкая полка целиком над крышкой', [281, 454, 716, 472]],
] as const)('сохраняет самостоятельную форму — %s', (_, box) => {
  const layout = casework();
  layout.accessories[0].bbox = [...box];
  expect(reconcilePhotoCaseworkLayout(layout, brief).accessories).toEqual(layout.accessories);
});

it.each([
  'Отдельная настенная полка 1110 × 220 × 20 мм.', 'Крышка со свесом 16 мм.',
  'Столешница из дерева.', 'Перемести полку вверх на 100 мм.',
])('сохраняет явно заданную отдельно деталь или операцию — %s', instruction => {
  const layout = casework();
  const note: SourceNote = { image: 2, role: 'specification', subject: 'Комплектация', requirements: [instruction],
    measured: [], uncertainty: [], layout: [], transcribed: true };
  expect(reconcilePhotoCaseworkLayout(layout, brief, [note]).accessories).toEqual(layout.accessories);
});

it('сохраняет полку с собственной подписанной глубиной или установленной на ней деталью', () => {
  const dimensioned = casework();
  dimensioned.accessories[0].depthMm = 215;
  expect(reconcilePhotoCaseworkLayout(dimensioned, brief).accessories).toEqual(dimensioned.accessories);
  const mount = casework();
  mount.accessories.push({ id: 'strip', kind: 'light', parentId: 'upper-band', bbox: [291, 473, 701, 482] });
  expect(reconcilePhotoCaseworkLayout(mount, brief).accessories).toEqual(mount.accessories);
});

it('различает исключённую при заказе полку и отдельно заданный свес крышки', () => {
  const layout = casework();
  expect(reconcilePhotoCaseworkLayout(layout, brief + ' Не добавляй ножки, настенную полку или столешницу.').accessories).toEqual([]);
  expect(reconcilePhotoCaseworkLayout(layout, brief + ' Без настенной полки, крышка со свесом 16 мм.').accessories).toEqual(layout.accessories);
});
