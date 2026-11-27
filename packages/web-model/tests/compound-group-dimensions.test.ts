import { describe, expect, it } from 'vitest';
import { readCompoundGroupDimensions } from '../src/compound-group-dimensions.js';
import type { CompoundPhotoNode, CompoundPhotoPerception } from '../src/compound-photo-perception.js';

type Relation = CompoundPhotoPerception['assembly']['relations'][number];
function observed(id: string, name: string, x: number, y: number, kind: CompoundPhotoNode['kind'] = 'casework'): CompoundPhotoNode {
  return { id, name, kind, finish: { kind: 'board' }, planes: [{ face: kind === 'casework' ? 'front' : 'top',
    quad: [[x, y], [x + 100, y - 3], [x + 100, y + 75], [x, y + 78]],
  }] };
}
const contact = (lowerId: string, upperId: string, axis: 'x' | 'y' | 'z'): Relation => ({ kind: 'contact', lowerId, upperId, axis });
const ground = (nodeId: string): Relation => ({ kind: 'ground', nodeId });
function photo(nodes: CompoundPhotoNode[], relations: Relation[]): CompoundPhotoPerception {
  return { kind: 'compound', subject: 'Мебельная композиция', sources: [{ image: 1, role: 'appearance' }],
    assembly: { image: 1, nodes, relations } };
}

const source = photo([
  observed('left-upper', 'Навесной куб, верхний ряд, слева', 40, 80),
  observed('right-upper', 'Навесной куб, верхний ряд, справа', 140, 77),
  observed('mid-upper', 'Навесной куб, средний ряд', 40, 158),
  observed('end-upper', 'Навесной куб, нижний ряд', 40, 236),
  observed('loose', 'Куб у стены', 700, 455),
  observed('separate-console', 'Отдельная тумба у другой стены', 800, 360),
  observed('lower-a', 'Левая секция тумбы', 30, 450),
  observed('lower-b', 'Правая секция тумбы', 130, 447),
  observed('lower-cap', 'Крышка нижнего ряда', 30, 420, 'worktop'),
], [
  contact('left-upper', 'right-upper', 'x'), contact('mid-upper', 'left-upper', 'y'), contact('end-upper', 'mid-upper', 'y'),
  ground('loose'), ground('separate-console'), ground('lower-a'), ground('lower-b'), contact('lower-a', 'lower-b', 'x'),
  contact('lower-a', 'lower-cap', 'y'), contact('lower-b', 'lower-cap', 'y'),
]);

describe('written dimensions of casework groups', () => {
  it('binds a ground row envelope and identical mounted-unit sizes to their own observations', () => {
    const brief = 'Воссоздай мебель по фото. Нижний ряд 1640 мм в ширину, 375 мм в высоту, глубина корпуса 390 мм и с фасадами 410 мм. Верхние кубы 320 × 450 × 370 мм.';
    expect(readCompoundGroupDimensions(source, brief)).toEqual([
      { kind: 'row', label: 'Нижний ряд', quote: 'Нижний ряд 1640 мм в ширину, 375 мм в высоту, глубина корпуса 390 мм и с фасадами 410 мм',
        nodeIds: ['lower-a', 'lower-b'], orderedNodeIds: ['lower-a', 'lower-b'], spanNodeId: 'lower-cap', widthMm: 1640, heightMm: 375,
        bodyDepthMm: 390, closedDepthMm: 410 },
      { kind: 'per-unit', label: 'Верхние кубы', quote: 'Верхние кубы 320 × 450 × 370 мм',
        nodeIds: ['left-upper', 'right-upper', 'mid-upper', 'end-upper'], widthMm: 320, heightMm: 450, depthMm: 370 },
    ]);
  });

  it('keeps separate depth datums through reordered qualifiers and inherited units', () => {
    const [row] = readCompoundGroupDimensions(source, 'Ширина нижнего ряда 164 см, высота 37,5 см, глубина с закрытым фасадом 41 см, глубина корпуса 39 см.');
    expect(row).toMatchObject({ kind: 'row', widthMm: 1640, heightMm: 375, bodyDepthMm: 390, closedDepthMm: 410 });
    const [compact] = readCompoundGroupDimensions(source, 'Нижний ряд шириной 164 см, глубина 41 см с фасадами и 39 без фасадов.');
    expect(compact).toMatchObject({ kind: 'row', widthMm: 1640, bodyDepthMm: 390, closedDepthMm: 410 });
    expect(readCompoundGroupDimensions(source, 'Нижний ряд 1640 мм в ширину, глубина корпуса 420 мм и с фасадами 410 мм.')).toEqual([]);
  });

  it('preserves dimensions and tuple order for independently named repeated modules', () => {
    const sameType = photo([
      observed('north-1', 'Модуль «S1», первый', 20, 70), observed('north-2', 'Модуль «S1», второй', 125, 80),
      observed('south-1', 'Модуль «S2», первый', 20, 380), observed('south-2', 'Модуль «S2», второй', 125, 390),
    ], []);
    const groups = readCompoundGroupDimensions(sameType,
      'Модули «S1» 34,5 × 37 × 44 см (Ш×Г×В); модули «S2» W420 × H500 × D360 mm.');
    expect(groups).toMatchObject([
      { kind: 'per-unit', nodeIds: ['north-1', 'north-2'], widthMm: 345, heightMm: 440, depthMm: 370 },
      { kind: 'per-unit', nodeIds: ['south-1', 'south-2'], widthMm: 420, heightMm: 500, depthMm: 360 },
    ]);
  });

  it('assigns a named disconnected row without importing adjacent objects', () => {
    const rooms = photo([
      observed('a', 'Секция «Спокойствие», первая', 40, 245), observed('b', 'Секция «Спокойствие», вторая', 151, 245),
      observed('c', 'Секция «Линия», первая', 260, 245), observed('d', 'Секция «Линия», вторая', 360, 245),
    ], [contact('b', 'c', 'x'), contact('c', 'd', 'x')]);
    const [group] = readCompoundGroupDimensions(rooms, 'Группа «Спокойствие» 1200 × 650 × 460 мм.');
    expect(group).toMatchObject({ kind: 'row', nodeIds: ['a', 'b'], widthMm: 1200, heightMm: 650, closedDepthMm: 460 });
    expect(group.kind === 'row' && group.orderedNodeIds).toBeUndefined();
  });

  it('leaves approximate sizes and ambiguous or positional references unassigned', () => {
    expect(readCompoundGroupDimensions(source, 'Ряд 1500 мм в ширину.')).toEqual([]);
    expect(readCompoundGroupDimensions(source, 'Ваза на нижнем ряду 1500 мм в ширину.')).toEqual([]);
    expect(readCompoundGroupDimensions(source, 'Верхние кубы примерно 320 × 450 × 370 мм.')).toEqual([]);
    expect(readCompoundGroupDimensions(source, 'Группа «Другая» 1500 × 400 × 460 мм.')).toEqual([]);
  });
});
