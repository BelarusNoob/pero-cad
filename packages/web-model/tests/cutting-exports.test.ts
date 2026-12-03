import { describe, expect, it } from 'vitest';
import { renderCuttingCsv, renderCuttingDxf } from '../src/cutting-exports.js';
import type { CuttingDraft, CuttingPart, CuttingSource } from '../src/cutting-types.js';

const first: CuttingPart = { partId: 'side', number: '1', name: '= HYPERLINK("test")', materialId: 'oak',
  materialName: 'Дуб; тёплый', widthMm: 600, heightMm: 500, thicknessMm: 18, blankOnly: true };
const second: CuttingPart = { ...first, partId: 'face', number: '2', name: 'Фасад', blankOnly: false };
const source: CuttingSource = { parts: [first, second], previewOnly: false, excluded: [], notes: ['Контрольная заметка.'] };

const draft: CuttingDraft = { version: 3,
  settings: { kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 50, grainByPart: { side: 'u' }, stock: [
    { id: 'board', kind: 'sheet', label: 'Лист\nцеха', materialId: 'oak', thicknessMm: 18, widthMm: 1400,
      heightMm: 514, quantity: 1, grain: 'x' },
  ] },
  plan: { unplacedPartIds: ['face'], sheets: [{ stockId: 'board', copy: 1, offcutsConfirmed: true,
    usable: { xMm: 5, yMm: 5, widthMm: 1390, heightMm: 504 },
    placements: [{ partId: 'side', stockId: 'board', copy: 1, xMm: 5, yMm: 5, widthMm: 604, heightMm: 504, rotation: 0 }],
    offcuts: [{ xMm: 612, yMm: 5, widthMm: 783, heightMm: 504 }],
  }] },
};

type Group = [string, string];

function dxfGroups(file: Buffer) {
  const lines = file.toString('utf8').trimEnd().split('\r\n');
  expect(lines.length % 2).toBe(0);
  return lines.flatMap((line, index): Group[] => index % 2 ? [] : [[line, lines[index + 1]]]);
}

describe('Экспорт карты раскроя', () => {
  it('пишет числа в миллиметрах, подтверждённый остаток и неразмещённую деталь без опасной формулы в CSV', () => {
    const bytes = renderCuttingCsv(source, draft);
    expect(bytes.subarray(0, 3).toString('hex')).toBe('efbbbf');
    const csv = bytes.toString('utf8');
    expect(csv).toContain('"Ширина (мм)"');
    expect(csv).toContain('"Дуб; тёплый"');
    expect(csv).toContain(`"'= HYPERLINK(""test"")"`);
    expect(csv).toMatch(/"Заготовка";3;[^\r]*;18;5;5;604;504;0;3;2;5;/u);
    expect(csv).toMatch(/"Подтверждённый остаток";3;[^\r]*;18;612;5;783;504;/u);
    expect(csv).toMatch(/"Неразмещённая деталь";3;[^\r]*"Фасад"/u);
    expect(csv).toContain('Контрольная заметка.');
  });

  it('пишет отдельные закрытые полилинии листа, рабочей зоны, заготовки и остатка и подписывает неразмещённое', () => {
    const groups = dxfGroups(renderCuttingDxf(source, draft));
    const units = groups.findIndex(([code, value]) => code === '9' && value === '$INSUNITS');
    expect(groups[units + 1]).toEqual(['70', '4']);
    const polygons = groups.flatMap(([code, value], index) => {
      if (code !== '0' || value !== 'LWPOLYLINE') return [];
      const end = groups.findIndex(([next], offset) => offset > index && next === '0');
      const data = groups.slice(index + 1, end);
      expect(data).toContainEqual(['70', '1']);
      expect(data).toContainEqual(['90', '4']);
      return [{ layer: data.find(([id]) => id === '8')?.[1],
        x: data.filter(([id]) => id === '10').map(([, amount]) => Number(amount)),
        y: data.filter(([id]) => id === '20').map(([, amount]) => Number(amount)),
      }];
    });
    expect(polygons.map(polygon => polygon.layer)).toEqual(['LIST', 'RABOCHAYA_ZONA', 'ZAGOTOVKI', 'OSTATKI']);
    expect(polygons[2]).toMatchObject({ x: [5, 609, 609, 5], y: [-5, -5, -509, -509] });
    expect(polygons[3]).toMatchObject({ x: [612, 1395, 1395, 612] });
    expect(groups).toContainEqual(['1', 'Материал — Дуб; тёплый']);
    expect(groups).toContainEqual(['1', 'Код материала — oak']);
    expect(groups).toContainEqual(['1', 'Текстура листа по X']);
    expect(groups).toContainEqual(['1', '№ 1 · U · 0° · фигурная деталь']);
    expect(groups).toContainEqual(['1', 'Неразмещённые детали: 1']);
    expect(groups.some(([code, value]) => code === '1' && value.includes('Фасад'))).toBe(true);
    expect(groups.at(-1)).toEqual(['0', 'EOF']);
  });

  it('сохраняет код и направление листа при длинном названии материала', () => {
    const materialName = 'Образец ' + 'Д'.repeat(165) + ' хвост';
    const named = { ...source, parts: source.parts.map(part => ({ ...part, materialName })) };
    const labels = dxfGroups(renderCuttingDxf(named, draft)).filter(([code]) => code === '1').map(([, value]) => value);
    expect(labels).toContain('Код материала — oak');
    expect(labels).toContain('Текстура листа по X');
    expect(labels.some(label => label.endsWith(' хвост'))).toBe(true);
  });

  it('сохраняет конец длинного номера заготовки, направление и угол поворота', () => {
    const number = 'Д'.repeat(108) + 'КОНЕЦ-1';
    const numbered = { ...source, parts: [{ ...first, number }, second] };
    const labels = dxfGroups(renderCuttingDxf(numbered, draft)).filter(([code]) => code === '1').map(([, value]) => value);
    expect(labels.some(label => label.includes('КОНЕЦ-1 · U · 0°'))).toBe(true);
  });

  it('передаёт направление из исходной детали при пустых ручных настройках', () => {
    const imported: CuttingSource = { ...source, parts: [{ ...first, grain: 'u' }, second] };
    const defaultDraft = { ...draft, settings: { ...draft.settings, grainByPart: {} } };
    expect(renderCuttingCsv(imported, defaultDraft).toString('utf8')).toContain('Текстура детали по ширине');
    expect(dxfGroups(renderCuttingDxf(imported, defaultDraft))).toContainEqual(['1', '№ 1 · U · 0° · фигурная деталь']);
  });
});
