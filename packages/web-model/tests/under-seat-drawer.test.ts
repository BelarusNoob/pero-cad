import { expect, it } from 'vitest';
import { reconcilePhotoCaseworkLayout, underSeatDrawerAssumptions } from '../src/fast-casework-observation.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { fastPerceptionSchema, type FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';
import type { SourceNote } from '../src/reference-context.js';

const brief = 'Фасады под эмаль RAL. Открытая часть — шпон дуба. Выдвижные ящики: 1 шт — BOYARD СТАРТ.';

function illustration(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }],
    blocks: [{ id: 'hall', name: 'Прихожая', kind: 'cabinet', bbox: [70, 90, 910, 910],
      dimensions: { widthMm: 1260, heightMm: 2190, depthMm: 455 },
      faces: [
        { kind: 'door', bbox: [70, 90, 600, 910], count: 2, repeat: 'x', finish: 'front-enamel-ivory' },
        { kind: 'open', bbox: [602, 90, 910, 475], finish: 'front-oak-veneer-19' },
        { kind: 'open', bbox: [602, 475, 910, 762], finish: 'front-oak-veneer-19' },
      ],
    }], accessories: [
      { id: 'pad', parentId: 'hall', kind: 'seat', bbox: [597, 706, 906, 752] },
      { id: 'ledge', parentId: 'hall', kind: 'shelf', bbox: [609, 595, 900, 607] },
    ],
  };
}

it('строит один заказанный ящик в свободном проёме под видимым сиденьем, сохраняя отсек и материал', () => {
  const authored = illustration();
  const planned = reconcilePhotoCaseworkLayout(authored, brief);
  const block = planned.blocks[0], [doors, upper, lower, added] = block.faces;
  expect(doors).toEqual(authored.blocks[0].faces[0]);
  expect(upper).toEqual(authored.blocks[0].faces[1]);
  expect(lower.bbox).toEqual([602, 475, 910, 752]);
  expect(added).toEqual({ kind: 'drawer', bbox: [602, 752, 910, 910], finish: 'front-oak-veneer-19', proposal: { kind: 'under-seat', seatId: 'pad' } });
  expect(authored.blocks[0].faces).toHaveLength(3);
  expect(planned.accessories).toEqual(authored.accessories);
  expect(fastPerceptionSchema.parse(planned)).toEqual(planned);
  expect(reconcilePhotoCaseworkLayout(planned, brief)).toEqual(planned);
  expect(underSeatDrawerAssumptions(planned)).toEqual([expect.stringContaining('для эскиза')]);

  const { spec } = compileFastCasework({ layout: planned, brief });
  const scene = compileScene(spec);
  const drawers = scene.panels.filter(part => part.role === 'drawer-front');
  expect(drawers).toHaveLength(1);
  expect(drawers[0].materialId).toBe('front-oak-veneer-19');
  expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(1);
  expect(scene.panels.filter(part => part.role === 'front').every(part => part.max[0] < drawers[0].min[0])).toBe(true);
});

it.each(['под сиденьем есть закрытый фасад', 'под сиденьем есть открытая полка', 'нижняя грань непроверяема', 'проём ниже минимальной высоты', 'корпус слишком мелкий'])(
  'пропускает автоматическую конструкцию, если %s', obstruction => {
    const layout = illustration();
    const block = layout.blocks[0];
    if (obstruction === 'под сиденьем есть закрытый фасад') block.faces.push({ kind: 'flap', bbox: [603, 754, 906, 900] });
    if (obstruction === 'под сиденьем есть открытая полка') layout.accessories.push({ kind: 'shelf', id: 'low', parentId: 'hall', bbox: [603, 800, 902, 820] });
    if (obstruction === 'нижняя грань непроверяема') block.faces[0].bbox[3] = 760;
    if (obstruction === 'проём ниже минимальной высоты') block.observedClosureBottom = 765;
    if (obstruction === 'корпус слишком мелкий') block.dimensions!.depthMm = 63;
    expect(() => reconcilePhotoCaseworkLayout(layout, brief)).toThrow(/в ТЗ 1 выдвижных ящиков, на разметке 0/iu);
  });

it('оставляет настоящий ящик и отклоняет неопределённое место среди двух сидений', () => {
  const actual = illustration();
  actual.blocks[0].faces.push({ kind: 'drawer', bbox: [602, 752, 910, 910], finish: 'front-oak-veneer-19' });
  const retained = reconcilePhotoCaseworkLayout(actual, brief);
  expect(retained.blocks[0].faces.filter(face => face.kind === 'drawer')).toHaveLength(1);
  expect(underSeatDrawerAssumptions(retained)).toEqual([]);

  const ambiguous = illustration();
  ambiguous.accessories.push({ ...ambiguous.accessories[0], id: 'second-seat' });
  expect(() => reconcilePhotoCaseworkLayout(ambiguous, brief)).toThrow(/на разметке 0/u);
});

it('различает наружный ящик, внутренний ящик и явно указанный другой модуль', () => {
  const layout = illustration();
  const note: SourceNote = { image: 2, role: 'specification', subject: 'Комплектация', requirements: ['Ящик за дверью, внутри шкафа.'],
    measured: [], layout: [], uncertainty: [], transcribed: true };
  expect(reconcilePhotoCaseworkLayout(layout, brief, [note]).blocks[0].faces.some(face => face.kind === 'drawer')).toBe(false);
  expect(() => reconcilePhotoCaseworkLayout(layout, brief + ' Ящик расположен в левом модуле.')).toThrow(/на разметке 0/u);
  expect(underSeatDrawerAssumptions(reconcilePhotoCaseworkLayout(layout, brief + ' Ящик расположен в правой секции.'))).toHaveLength(1);
  const adjoining = illustration();
  adjoining.blocks.push({ id: 'cab', name: 'Отдельная тумба', kind: 'cabinet', bbox: [2, 500, 65, 900], faces: [] });
  expect(() => reconcilePhotoCaseworkLayout(adjoining, brief + ' Ящик предусмотрен в модуле cab.')).toThrow(/на разметке 0/u);
});

it('проверяет положение принятого эскиза повторно при проставлении физических размеров', () => {
  const unscaled = illustration();
  delete unscaled.blocks[0].dimensions;
  const pending = reconcilePhotoCaseworkLayout(unscaled, brief);
  expect(underSeatDrawerAssumptions(pending)).toHaveLength(1);
  pending.blocks[0].dimensions = { widthMm: 240, heightMm: 600, depthMm: 350 };
  expect(() => reconcilePhotoCaseworkLayout(pending, brief)).toThrow(/на разметке 0/u);
});
