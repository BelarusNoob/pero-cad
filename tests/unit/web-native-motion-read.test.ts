import { MantineProvider } from '@mantine/core';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ViewerTools } from '../../apps/web/src/ViewerTools.js';

type ToolProps = ComponentProps<typeof ViewerTools>;
const actionLabel = 'Добавить движения из БАЗИС';

function render(nativeMotionRead?: ToolProps['nativeMotionRead'], section: ToolProps['section'] = 'motion') {
  return renderToStaticMarkup(createElement(MantineProvider, null, createElement(ViewerTools, {
    nativeMotionRead, section, explosion: 0, onExplosion: vi.fn(),
    motions: [], groups: [], targets: new Map(), onMotion: vi.fn(),
    rulerEnabled: false, rulerAvailable: false, onRuler: vi.fn(), authored: false,
  })));
}

it('предлагает чтение исходника только среди действий анимации, включая модель без движений', () => {
  const action = { status: 'ready' as const, disabled: false, read: vi.fn() };
  expect(render(action)).toContain(actionLabel);
  expect(render(action, 'view')).not.toContain(actionLabel);
  expect(render()).not.toContain(actionLabel);
  expect(action.read).not.toHaveBeenCalled();
});

it('сохраняет доступное имя кнопки пока читается исходник', () => {
  const markup = render({ status: 'reading', disabled: true, read: vi.fn() });
  const control = markup.match(/<button[^>]*aria-busy="true"[^>]*>[\s\S]*?<\/button>/u)?.[0];
  expect(control).toContain(actionLabel);
  expect(control).toContain('aria-disabled="true"');
  expect(control).not.toMatch(/\sdisabled(?:=|\s|>)/u);
});

it('показывает результат чтения вместо кнопки и оставляет секцию доступной для возврата фокуса', () => {
  const markup = render({ status: 'done' });
  expect(markup).not.toContain(actionLabel);
  expect(markup).toMatch(/<p[^>]*role="status"[^>]*>Движения из БАЗИС прочитаны\.<\/p>/u);
  expect(markup).toMatch(/<section\b[^>]*tabindex="-1"/u);
});
