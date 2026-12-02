import { describe, expect, it } from 'vitest';
import type { PanelDrawing } from '../src/part-drawing-types.js';
import { renderPartDrawingSvg } from '../src/part-drawing-svg.js';

const revision = { id: 'controlled-revision', number: 2 };

function drawing(): PanelDrawing {
  return {
    entry: { partId: 'native-panel', number: '014', name: 'Панель <Торец> & паз', materialName: 'Плита «Ясень»',
      sizeMm: [600, 400, 18], bent: false, edges: [{ index: 0, lengthMm: 600 }] },
    view: 'face-a', title: 'Пласть A', widthMm: 600, heightMm: 400,
    paths: [
      { kind: 'outline', segments: [
        { type: 'line', start: [0, 0], end: [600, 0] },
        { type: 'line', start: [600, 0], end: [600, 375] },
        { type: 'arc', start: [600, 375], end: [575, 400], center: [575, 375], clockwise: false },
        { type: 'line', start: [575, 400], end: [0, 400] },
        { type: 'line', start: [0, 400], end: [0, 0] },
      ] },
      { kind: 'cutout', segments: [{ type: 'circle', center: [450, 180], radius: 25 }] },
      { kind: 'milling', operation: 2, segments: [{ type: 'line', start: [40, 80], end: [40, 20] }] },
    ],
    holes: [{ operation: 1, center: [255, 240], diameterMm: 20, through: true }],
    operations: [
      { number: 1, kind: 'hole', face: 'A', depthMm: 18, diameterMm: 20, through: true },
      { number: 2, kind: 'milling', face: 'A', depthMm: 5, profile: [[-8, 0], [8, 0], [3, 5], [-8, 5]] },
    ],
    notes: ['Контрольная выборка глубиной 5 мм.'],
  };
}

describe('векторный лист детали', () => {
  it('показывает точную дугу и окружности, привязывает две операции и нумерует редакцию', () => {
    const svg = renderPartDrawingSvg(drawing(), revision);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('data-revision-id="controlled-revision"');
    expect(svg).toContain('Редакция 02');
    expect(svg).toContain('Пласть A');
    expect(svg).toContain('600 мм');
    expect(svg).toContain('400 мм');
    expect(svg).toMatch(/A\s*[\d.]+\s+[\d.]+\s+0\s+0\s+0\s+[\d.]+\s+[\d.]+/u);
    expect(svg).toMatch(/<circle[^>]+data-path-kind="cutout"/u);
    expect(svg).toMatch(/<circle[^>]+data-operation="1"/u);
    expect(svg).toMatch(/<path[^>]+data-operation="2"/u);
    expect(svg).toContain('Ø20 мм');
    expect(svg).toContain('Сквозное');
    expect(svg).toContain('18 мм');
    expect(svg).toContain('Центр U 255 мм · V 240 мм');
    expect(svg).toContain('Начало U 40 мм · V 80 мм');
    expect(svg).toContain('R25 мм');
    expect(svg).toContain('Профиль');
    expect(svg).toContain('5 мм');
  });

  it('экранирует исходные надписи и не скрывает числовые точки профиля', () => {
    const svg = renderPartDrawingSvg(drawing(), revision);
    expect(svg).toContain('Панель &lt;Торец&gt; &amp; паз');
    expect(svg).toContain('Плита «Ясень»');
    expect(svg).toContain('(-8; 0)');
    expect(svg).toContain('(3; 5)');
    expect(svg).not.toContain('<Торец>');
  });

  it('подписывает сквозную фрезеровку как общую для обеих пластей', () => {
    const model = drawing();
    model.operations[1] = { ...model.operations[1], through: true };
    const svg = renderPartDrawingSvg(model, revision);
    expect(svg).toContain('Сквозная фрезеровка · Общая для обеих пластей');
  });
});
