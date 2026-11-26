import { describe, expect, it } from 'vitest';
import { measureSlatAppearance, refineSlatAppearance } from '../src/fast-appearance-slats.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { SourceNote } from '../src/reference-context.js';

const width = 400, height = 260;
const panel: [number, number, number, number] = [80, 20, 350, 240];
const mirror: [number, number, number, number] = [220, 75, 317, 215];

function raster(light: (x: number, y: number) => number) {
  return rgbRaster((x, y) => {
    const value = Math.round(light(x, y));
    return [value, value - 2, value - 8];
  });
}

function rgbRaster(pixel: (x: number, y: number) => number[]) {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 3);
  return { data, width, height };
}

const ribs = raster((x, y) => {
  if (x >= mirror[0] && x < mirror[2] && y >= mirror[1] && y < mirror[3]) return 215;
  return 85 + ((x + 3) % 12 < 5 ? 78 : 0) + .08 * x + .06 * y;
});

const body = 'board-egger-u702-st9-16', front = 'board-egger-h3157-st12-16';
const cabinetMaterial = 'Корпус: ЛДСП EGGER U702 ST9 «Кашемир серый».';
const facadeMaterial = 'Фасад: ЛДСП EGGER H3157 ST12 «Дуб Виченца».';
const card = (requirements: string[], image = 2): SourceNote => ({ image, role: 'specification', subject: 'Спецификация',
  transcribed: true, requirements, measured: [], layout: [], uncertainty: [] });
const commonCard = card([cabinetMaterial + ' Реечная панель и полка 1050 × 250 × 30 мм.', facadeMaterial]);
const furniture: FastPerception = {
  visualImage: 1, sources: [{ image: 1, role: 'appearance' }, { image: 2, role: 'specification' }],
  blocks: [{ id: 'case', kind: 'composition', bbox: [0, 0, 1000, 1000], faces: [{ kind: 'door', bbox: [10, 75, 173, 890] }] }],
  accessories: [
    { id: 'slats', parentId: 'case', kind: 'slats', bbox: [200, 77, 875, 923] },
    { id: 'shelf', parentId: 'slats', kind: 'shelf', bbox: [200, 350, 875, 366] },
    { id: 'outside-shelf', parentId: 'case', kind: 'shelf', bbox: [6, 930, 190, 984] },
  ],
};

const oak = [201, 172, 131], cashmere = [184, 173, 161];
function surfaces(slat: number[], door = oak) {
  return rgbRaster((x, y) => {
    if (x <= 72) return door;
    if (y >= 92 && y <= 95) return [228, 224, 219];
    const light = x % 12 < 5 ? 1 : .62;
    return slat.map(channel => Math.round(channel * light));
  });
}

describe('отделка настенной композиции', () => {
  it('относит видимую панель и связанную полку к корпусу при однозначном сравнении с дубовыми дверями', () => {
    const result = refineSlatAppearance(furniture, surfaces(cashmere), [], [commonCard]);
    expect(result.accessories.map(item => item.finish)).toEqual([body, body, undefined]);
    expect(result.blocks[0].faces[0]).not.toHaveProperty('finish');
    expect(furniture.accessories[0]).not.toHaveProperty('finish');
  });

  it('сохраняет подписанную отдельную отделку даже при отличающемся цвете на фото', () => {
    const signed = card([...commonCard.requirements, 'Реечная панель и настенная полка в декоре фасадов.']);
    const result = refineSlatAppearance(furniture, surfaces(cashmere), [], [signed]);
    expect(result.accessories.map(item => item.finish)).toEqual([front, front, undefined]);
    const dedicated = { ...furniture, accessories: furniture.accessories.map(item => item.id === 'slats' ? { ...item, finish: front } : item) };
    expect(refineSlatAppearance(dedicated, surfaces(cashmere), [], [commonCard]).accessories.map(item => item.finish))
      .toEqual([front, undefined, undefined]);
  });

  it('оставляет отделку открытой при совпадении оттенков, неверном освещении или непрочитанной подписи', () => {
    for (const example of [surfaces(oak), surfaces(cashmere, [129, 162, 209])]) {
      expect(refineSlatAppearance(furniture, example, [], [commonCard]).accessories.every(item => !item.finish)).toBe(true);
    }
    const unsigned = { ...commonCard, transcribed: undefined };
    expect(refineSlatAppearance(furniture, surfaces(cashmere), [], [unsigned]).accessories.every(item => !item.finish)).toBe(true);
  });

  it('не связывает полку и рейки по разным карточкам', () => {
    const cards = [card([cabinetMaterial + ' Реечная панель.', facadeMaterial]),
      card([cabinetMaterial + ' Настенная полка 1050 × 250 × 30 мм.'], 3)];
    expect(refineSlatAppearance(furniture, surfaces(cashmere), [], cards).accessories.map(item => item.finish))
      .toEqual([body, undefined, undefined]);
  });
});

describe('измерение реек по видимому ритму', () => {
  it('держит истинный период по разным высотам и игнорирует размеченное зеркало', () => {
    const result = measureSlatAppearance(ribs, panel, [mirror], 2.5);
    expect(result).toBeDefined();
    expect(result!.pitchPx).toBeCloseTo(12, 0);
    expect(result!.slatPitchMm).toBeCloseTo(30, 0);
    expect(result!.slatWidthMm).toBeGreaterThan(11.5);
    expect(result!.minimumCount).toBeGreaterThan(4);
    expect(result!.slatWidthMm).toBeLessThan(13.5);
    expect(result!.bands).toBeGreaterThanOrEqual(5);
    expect(result).not.toHaveProperty('depthMm');
  });

  it('не превращает градиент, одиночную кромку и нейтральный шум в размер реек', () => {
    const plain = raster((x, y) => 74 + .10 * x + .12 * y + ((17 * x + 23 * y) % 11) + (x > 213 ? 19 : 0));
    expect(measureSlatAppearance(plain, panel, [mirror], 2.5)).toBeUndefined();
  });

  it('отклоняет независимо сдвинутые по фазе полосы, даже если у них одинаковый локальный шаг', () => {
    const unstable = raster((x, y) => 75 + ((x + Math.floor(y / 18) * 3) % 12 < 5 ? 74 : 0) + .10 * x);
    expect(measureSlatAppearance(unstable, panel, [], 2.5)).toBeUndefined();
  });

  it('обогащает только разметку с подписанным масштабом и сохраняет отдельно заданную глубину', () => {
    const layout: FastPerception = {
      visualImage: 1, sources: [{ image: 1, role: 'appearance' }],
      blocks: [{ id: 'case', kind: 'composition', bbox: [0, 0, 1000, 1000], faces: [] }],
      accessories: [{ id: 'ribbed', parentId: 'case', kind: 'slats', bbox: [200, 77, 875, 923], depthMm: 19 },
        { id: 'glass', parentId: 'ribbed', kind: 'mirror', bbox: [550, 288, 793, 827] }],
    };
    const view = { bounds: { left: 10, top: 20, right: 410, bottom: 280 }, widthMm: 1000, heightMm: 650 };
    expect(refineSlatAppearance(layout, ribs, []).accessories[0]).not.toHaveProperty('slatPitchMm');
    expect(refineSlatAppearance(layout, ribs, [{ ...view, heightMm: 400 }]).accessories[0]).not.toHaveProperty('slatPitchMm');
    const measured = refineSlatAppearance(layout, ribs, [view]);
    expect(measured.accessories[0]).toMatchObject({ id: 'ribbed', depthMm: 19, slatPitchMm: expect.any(Number), slatWidthMm: expect.any(Number) });
    expect(layout.accessories[0]).not.toHaveProperty('slatPitchMm');
    expect(measured.accessories[1]).toEqual(layout.accessories[1]);
  });
});
