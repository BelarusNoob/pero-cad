import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ImportMachiningNotice } from '../../apps/web/src/ImportMachiningNotice.js';
import type { Scene } from '../../apps/web/src/types.js';

function renderWarnings(importWarnings: Scene['importWarnings'], unresolvedB3dFasteners?: number) {
  const scene: Scene = { name: 'Панель', units: 'mm', modules: [], materials: [], panels: [], importWarnings, unresolvedB3dFasteners };
  return renderToStaticMarkup(createElement(ImportMachiningNotice, { scene }));
}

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
