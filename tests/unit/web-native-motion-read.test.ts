import { MantineProvider } from '@mantine/core';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ViewerTools } from '../../apps/web/src/ViewerTools.js';

type ToolProps = ComponentProps<typeof ViewerTools>;
const actionLabel = 'Добавить движения из БАЗИС';

function render({ nativeMotionRead, nativeCameraRead, section = 'motion' }:
  Pick<ToolProps, 'nativeMotionRead' | 'nativeCameraRead' | 'section'> = {}) {
  return renderToStaticMarkup(createElement(MantineProvider, null, createElement(ViewerTools, {
    nativeMotionRead, nativeCameraRead, section, explosion: 0, onExplosion: vi.fn(),
    motions: [], groups: [], targets: new Map(), onMotion: vi.fn(),
    rulerEnabled: false, rulerAvailable: false, onRuler: vi.fn(), authored: false,
  })));
}

it('предлагает чтение исходника только среди действий анимации, включая модель без движений', () => {
  const action = { status: 'ready' as const, disabled: false, read: vi.fn() };
  expect(render({ nativeMotionRead: action })).toContain(actionLabel);
  expect(render({ nativeMotionRead: action, section: 'view' })).not.toContain(actionLabel);
  expect(render()).not.toContain(actionLabel);
  expect(action.read).not.toHaveBeenCalled();
});

it('сохраняет доступное имя кнопки пока читается исходник', () => {
  const markup = render({ nativeMotionRead: { status: 'reading', disabled: true, read: vi.fn() } });
  const control = markup.match(/<button[^>]*aria-busy="true"[^>]*>[\s\S]*?<\/button>/u)?.[0];
  expect(control).toContain(actionLabel);
  expect(control).toContain('aria-disabled="true"');
  expect(control).not.toMatch(/\sdisabled(?:=|\s|>)/u);
});

it('показывает результат чтения вместо кнопки и оставляет секцию доступной для возврата фокуса', () => {
  const markup = render({ nativeMotionRead: { status: 'done' } });
  expect(markup).not.toContain(actionLabel);
  expect(markup).toMatch(/<p[^>]*role="status"[^>]*>Движения из БАЗИС прочитаны\.<\/p>/u);
  expect(markup).toMatch(/<section\b[^>]*tabindex="-1"/u);
});

const cameraLabel = 'Восстановить ракурс БАЗИС';

it('предлагает восстановление камеры только в виде и по действию владельца', () => {
  const nativeCameraRead = { status: 'ready' as const, disabled: false, read: vi.fn() };
  expect(render({ section: 'view', nativeCameraRead })).toContain(cameraLabel);
  expect(render({ section: 'motion', nativeCameraRead })).not.toContain(cameraLabel);
  expect(render({ section: 'ruler', nativeCameraRead })).not.toContain(cameraLabel);
  expect(render({ section: 'view' })).not.toContain(cameraLabel);
  expect(nativeCameraRead.read).not.toHaveBeenCalled();
});

it('сохраняет доступное имя камеры во время чтения и показывает ошибку с повтором', () => {
  const read = vi.fn();
  const busy = render({ section: 'view', nativeCameraRead: { status: 'reading', disabled: true, read } });
  const control = busy.match(/<button[^>]*aria-busy="true"[^>]*>[\s\S]*?<\/button>/u)?.[0];
  expect(control).toContain(cameraLabel);
  expect(control).toContain('aria-disabled="true"');
  expect(control).not.toMatch(/\sdisabled(?:=|\s|>)/u);
  const failed = render({ section: 'view', nativeCameraRead: { status: 'ready', disabled: false, read, error: 'Ошибка чтения.' } });
  expect(failed).toContain(cameraLabel);
  expect(failed).toMatch(/<p[^>]*role="alert"[^>]*>Ошибка чтения\.<\/p>/u);
});

it('сообщает об отсутствии ракурса и оставляет место возврата фокуса в панели вида', () => {
  const markup = render({ section: 'view', nativeCameraRead: { status: 'done' } });
  expect(markup).not.toContain(cameraLabel);
  expect(markup).toMatch(/<p[^>]*role="status"[^>]*>В исходном файле БАЗИС не найден сохранённый ракурс\.<\/p>/u);
  expect(markup).toMatch(/<div\b[^>]*tabindex="-1"/u);
});
