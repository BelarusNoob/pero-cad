import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { changedParameters, Comparison, Editor, parseCarcassThickness } from '../../apps/web/src/Approval3dParameters.js';
import { makeTurn, type PhotoModel } from '../../apps/web/src/approval3d-api.js';

const revision: PhotoModel['revision'] = {
  id: 'selected-revision', number: 2, note: '', answer: '', createdAt: '',
  actual: { width: 600, height: 900, depth: 450, drawers: 0, doors: 0 },
  scene: { name: 'Шкаф', size: [600, 900, 450], parts: [], materials: {}, motions: [],
    assumptions: [], questions: [], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' } },
};
function form(selected?: PhotoModel['revision']) {
  return renderToStaticMarkup(createElement(Editor, {
    revision: selected, value: selected?.requirements ?? {}, onApply() {}, onClose() {},
  }));
}

describe('Толщина корпуса в параметрах изделия', () => {
  it('готовит правку одной толщины из выбранной редакции в обоих режимах', async () => {
    const saved = { width: 600, handles: 0 };
    const next = { ...saved, carcassThicknessMm: 16.125 };
    expect(changedParameters(next, saved)).toBe('Толщина корпуса 16,125 мм');
    expect(changedParameters(next, next)).toBe('');
    expect(changedParameters({ ...next, carcassThicknessMm: 18 }, next)).toBe('Толщина корпуса 18 мм');
    const project: PhotoModel = { id: 'project', currentId: 'latest', name: '', updatedAt: '', revisions: [],
      revision: { ...revision, requirements: saved } };
    for (const quick of [true, false]) {
      const turn = await makeTurn(project, '', [], undefined, quick, next);
      expect(JSON.parse(JSON.stringify(turn))).toEqual({ instruction: '', projectId: 'project',
        baseRevisionId: revision.id, requirements: next, ...(quick && { quick: true }) });
    }
  });

  it('принимает произвольный точный размер и сохраняет десятичные знаки', () => {
    expect(parseCarcassThickness(' 016,12500 ')).toBe(16.125);
    expect(parseCarcassThickness('18.0001', 18)).toBe(18.0001);
    expect(parseCarcassThickness('0,0000001')).toBe(1e-7);
    expect(parseCarcassThickness('1000000')).toBe(1_000_000);
    expect(parseCarcassThickness('  ')).toBeUndefined();
    expect(parseCarcassThickness('', 16.125)).toContain('16,125');
  });

  it('отклоняет ноль, ошибки записи и потерю точности при преобразовании в число', () => {
    for (const input of ['0', '0,0', '-16', '1,2.3', 'Infinity', 'NaN', '16 мм', '1000000.1', '16.0000000000000001']) {
      expect(parseCarcassThickness(input), input).toEqual(expect.any(String));
    }
  });

  it('показывает одно поле с примерами и восстанавливает только заданное значение', () => {
    const measured = { ...revision, carcass: { thicknessMm: 18, panelCount: 6 } };
    const html = form(measured);
    expect(html.match(/name="carcassThicknessMm"/g)).toHaveLength(1);
    expect(html).toContain('Толщина корпуса, мм');
    expect(html).toMatch(/16.*18/);
    expect(html).toMatch(/боковин.*пол.*фасад/i);
    expect(html).toMatch(/<input[^>]*name="carcassThicknessMm"[^>]*value=""/);
    expect(form({ ...measured, requirements: { carcassThicknessMm: 16.012345 } }))
      .toMatch(/<input[^>]*name="carcassThicknessMm"[^>]*value="16,012345"/);
    expect(form()).not.toContain('value="18"');
  });

  it('различает задание и доказанный размер, оставляет неизвестный факт неизвестным', () => {
    const compare = (data: Partial<PhotoModel['revision']>) =>
      renderToStaticMarkup(createElement(Comparison, { revision: { ...revision, ...data } }));
    const carcass = { thicknessMm: 16.012345, panelCount: 6 };
    const requirements = { carcassThicknessMm: 16.012345 };
    const measured = compare({ carcass });
    expect(measured).toContain('Задано</th><th>По модели');
    expect(measured).toContain('Толщина корпуса</th><td>Не задано</td><td>16,012345 мм</td>');
    expect(measured).not.toContain(revision.id);
    expect(compare({ requirements, carcass })).toContain('Толщина корпуса</th><td>16,012345 мм</td><td>16,012345 мм</td>');
    expect(compare({ requirements })).toContain('Толщина корпуса</th><td>16,012345 мм</td><td>Не определено</td>');
    expect(compare({ carcass: { ...carcass, panelCount: 0 } })).toContain('Не определено');
    expect(compare({ carcass: { ...carcass, thicknessMm: 0 } })).toContain('Не определено');
  });
});
