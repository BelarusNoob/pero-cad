import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ImportMachiningNotice } from '../../apps/web/src/ImportMachiningNotice.js';
import type { Scene } from '../../apps/web/src/types.js';

function renderWarnings(importWarnings: Scene['importWarnings']) {
  const scene: Scene = { name: 'Панель', units: 'mm', modules: [], materials: [], panels: [], importWarnings };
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
  });
});
