import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ImportMachiningNotice } from '../../apps/web/src/ImportMachiningNotice.js';
import type { Scene } from '../../apps/web/src/types.js';

function renderWarnings(importWarnings: Scene['importWarnings'], unresolvedB3dFasteners?: number) {
  const scene: Scene = { name: 'Панель', units: 'mm', modules: [], materials: [], panels: [], importWarnings, unresolvedB3dFasteners };
  return renderToStaticMarkup(createElement(ImportMachiningNotice, { scene }));
}

it('предупреждает о приблизительном открывании только для отмеченного поворота двери', () => {
  const scene: Scene = { name: 'Шкаф', units: 'mm', modules: [], materials: [], panels: [], motions: [
    { id: 'door', label: 'Дверь', kind: 'door', base: 0,
      tracks: [{ type: 'hinge', partIds: ['a'], axis: [0, 1, 0], pivot: [0, 0, 0], angleDegrees: 90 }] },
    { id: 'drawer', label: 'Ящик', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['b'], offset: [0, 0, 310] }] },
  ] };
  const view = (estimatedMotionIds?: string[]) => renderToStaticMarkup(createElement(ImportMachiningNotice, {
    scene: { ...scene, estimatedMotionIds },
  }));
  expect(view(['door'])).toContain('Открывание дверей показано приблизительно');
  expect(view(['door', 'drawer'])).toContain('Проверьте ход в БАЗИСе');
  expect(view()).toBe('');
  expect(view(['drawer', 'unknown'])).toBe('');
});

describe('предупреждения об импортированных обработках', () => {
  it('показывает кромочные записи отдельно от пазов на той же панели', () => {
    const markup = renderWarnings([
      { partId: 'b3d-1', code: 'UNSUPPORTED_B3D_MACHINING', count: 2 },
      { partId: 'b3d-1', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 16 },
    ]);
    expect(markup).toContain('Пропущенные обработки в 3D');
    expect(markup).toContain('2 обработки');
    expect(markup).toContain('16 записей кромки');
  });

  it('скрывает уведомление при пустом списке и недопустимых счётчиках', () => {
    expect(renderWarnings([])).toBe('');
    expect(renderWarnings([{ partId: 'b3d-1', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 0 }])).toBe('');
    expect(renderWarnings(undefined, -1)).toBe('');
    expect(renderWarnings(undefined, 1.5)).toBe('');
  });

  it('показывает пропущенный крепёж даже при отсутствии предупреждений об обработке', () => {
    const markup = renderWarnings(undefined, 10);
    expect(markup).toContain('Крепёж пропущен в 3D');
    expect(markup).toContain('10 позиций без подтверждённой геометрии.');
    expect(markup).not.toContain('Пропущенные обработки в 3D');
  });

  it('сохраняет отдельное предупреждение об обработке при пропущенном крепеже', () => {
    const markup = renderWarnings([{ partId: 'b3d-1', code: 'UNSUPPORTED_B3D_MACHINING', count: 5 }], 1);
    expect(markup).toContain('Пропущенные обработки в 3D');
    expect(markup).toContain('5 обработок');
    expect(markup).toContain('1 позиция без подтверждённой геометрии.');
  });
});
