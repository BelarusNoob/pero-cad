import { describe, expect, it } from 'vitest';
import { applyPhotoAccessoryMembershipReview, photoAccessoryMembership } from '../src/casework-accessory-membership.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { fastPerceptionSchema, type FastPerception } from '../src/fast-perception.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';

type Part = FastPerception['accessories'][number];

function cabinet(accessories: Part[], opened = false): FastPerception {
  return fastPerceptionSchema.parse({ visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [
    { id: 'body', kind: 'cabinet', name: 'Тумба', bbox: [240, 237, 730, 858],
      dimensions: { widthMm: 920, heightMm: 780, depthMm: 415 },
      mounting: { support: 'unknown', gap: [243, 821, 728, 862] },
      faces: [{ kind: opened ? 'open' : 'door', bbox: [245, 254, 723, 823], count: 1 }] },
  ], accessories });
}

const brief = 'Ширина 920 мм, высота 780 мм, глубина 415 мм.';
const roof: Part = { id: 'a', parentId: 'body', kind: 'panel', bbox: [239, 233, 730, 269],
  basis: 'Крышка корпуса. На ней стоит кофейник.' };
const floor: Part = { id: 'b', parentId: 'body', kind: 'panel', bbox: [245, 829, 727, 858],
  basis: 'Тёмная полоса у пола. Фактический цоколь не различим.' };
const separate: Part = { id: 'c', parentId: 'body', kind: 'shelf', bbox: [251, 165, 721, 198],
  basis: 'Отдельная настенная полка' };

describe('Принадлежность деталей к корпусу по исходному виду', () => {
  it('поглощает собственные крышку и полосу основания и исключает отдельный фон с его дочерними деталями', () => {
    const layout = cabinet([roof, floor, separate,
      { id: 'lamp', parentId: 'c', kind: 'light', bbox: [262, 177, 695, 187] }]);
    const prepared = photoAccessoryMembership(layout, brief);
    expect(prepared.layout.accessories).toEqual([]);
    expect(prepared.candidates).toEqual([]);
    const scene = compileScene(compileFastCasework({ layout, brief }).spec);
    expect(scene.panels.filter(part => part.role === 'top')).toHaveLength(1);
    expect(scene.bounds.max[2]).toBeCloseTo(415, 4);
    expect(scene.groups?.some(group => group.id === 'b' || group.id.startsWith('c-'))).toBeFalsy();
  });

  it('сохраняет отдельную заказанную настенную полку и её подписанные размеры', () => {
    const layout = cabinet([roof, floor, separate]);
    const notes: SourceNote[] = [{ image: 2, role: 'specification', transcribed: true, subject: 'Комплектация',
      requirements: ['Настенная полка 360 × 160 × 18 мм.'], layout: [], measured: [], uncertainty: [] }];
    expect(photoAccessoryMembership(layout, brief, notes).layout.accessories.map(item => item.id)).toEqual(['c']);
    const scene = compileScene(compileFastCasework({ layout, brief, notes }).spec);
    const shelf = scene.panels.find(part => part.name === 'Настенная полка')!;
    expect(shelf.max.map((n, i) => n - shelf.min[i])).toEqual([360, 18, 160]);
    expect(scene.panels.filter(part => part.role === 'top')).toHaveLength(1);
  });

  it('сохраняет заказанную облицовку и отдельную столешницу', () => {
    const lining: Part = { id: 'lining', kind: 'panel', parentId: 'body', bbox: [746, 255, 925, 800],
      basis: 'Декоративная панель на стене справа', thicknessMm: 16 };
    const scene = compileScene(compileFastCasework({ layout: cabinet([lining]),
      brief: brief + ' Установить декоративную настенную панель справа.' }).spec);
    expect(scene.panels.some(part => part.name.includes('Настенная панель') && part.max[2] - part.min[2] === 16)).toBe(true);
    const top = { ...roof, kind: 'shelf' as const, projection: 'projecting' as const, depthMm: 460 };
    expect(photoAccessoryMembership(cabinet([top]), brief + ' Установить отдельную столешницу.').layout.accessories).toEqual([top]);
  });

  it('оставляет неразрешённые детали физической проверке и сохраняет имеющуюся полку внутри ниши', () => {
    const doubtful: Part = { id: 'unclear', parentId: 'body', kind: 'panel', bbox: [282, 410, 690, 572] };
    const closed = cabinet([doubtful]);
    expect(photoAccessoryMembership(closed, brief).layout.accessories).toEqual([doubtful]);
    expect(() => compileFastCasework({ layout: closed, brief })).toThrow('выходит за заднюю плоскость');
    expect(photoAccessoryMembership(cabinet([doubtful], true), brief).layout.accessories).toEqual([doubtful]);
    const signed = { ...floor, depthMm: 16 };
    expect(photoAccessoryMembership(cabinet([signed]), brief).layout.accessories).toEqual([signed]);
  });

  it('исключает отдельную деталь под корпусом без заказа на монтаж', () => {
    const underbody: Part = { id: 'below', parentId: 'body', kind: 'panel', bbox: [245, 886, 725, 930],
      projection: 'projecting', count: 4 };
    const body = 'Сделай корпус и ящики тумбы. Низ корпуса на высоте 68 мм.';
    expect(photoAccessoryMembership(cabinet([underbody]), body).layout.accessories).toEqual([]);
    expect(photoAccessoryMembership(cabinet([underbody]), brief).layout.accessories).toEqual([underbody]);
    expect(photoAccessoryMembership(cabinet([underbody]), body + ' Добавь отдельную нижнюю панель под корпусом.')
      .layout.accessories).toEqual([underbody]);
    const touching: Part = { ...underbody, bbox: [245, 858, 725, 930] };
    expect(photoAccessoryMembership(cabinet([touching]), body).layout.accessories).toEqual([touching]);
  });

  it('из уточнения применяет только проверенные детали, сохраняя остальные поля, размеры и отделку', () => {
    const doubtful: Part = { id: 'detail', parentId: 'body', kind: 'panel', bbox: [278, 420, 689, 600],
      basis: 'Панель примыкает к корпусу', finish: 'board-oak' };
    const source = cabinet([doubtful]);
    const { candidates } = photoAccessoryMembership(source, brief);
    expect(candidates.map(item => item.id)).toEqual(['detail']);
    const checked: FastPerception = {
      ...cabinet([{
        ...doubtful, widthMm: 700, finish: 'front-graphite', basis: 'Отразилась посторонняя стена комнаты, фон.',
      }, { ...separate, id: 'invented' }]),
      blocks: [{ ...source.blocks[0], name: 'Изменённый корпус' }],
    };
    const next = applyPhotoAccessoryMembershipReview(source, checked, candidates, brief, []);
    expect(next.blocks).toBe(source.blocks);
    expect(next.accessories).toEqual([]);
  });
});
