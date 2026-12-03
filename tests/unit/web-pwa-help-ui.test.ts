import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const install = vi.hoisted(() => ({
  usePwaInstall: vi.fn(),
  requestPwaInstall: vi.fn(),
}));

vi.mock('../../apps/web/src/pwa-install.js', () => install);

async function renderHelp(state: {
  platform: 'ios' | 'android' | 'desktop' | 'other'; installed: boolean; canPrompt: boolean;
  updateReady: boolean; worker: 'unavailable' | 'registering' | 'ready' | 'error';
}) {
  install.usePwaInstall.mockReturnValue(state);
  const { PwaHelp } = await import('../../apps/web/src/PwaHelp.js');
  return renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(PwaHelp, { onHome: vi.fn() })));
}

it('показывает инструкции для телефона и компьютера без системного запроса установки', async () => {
  const html = await renderHelp({ platform: 'ios', installed: false, canPrompt: false, updateReady: false, worker: 'ready' });
  expect(html).toContain('Справка и установка');
  expect(html).toContain('iPhone и iPad');
  expect(html).toContain('На экран «Домой»');
  expect(html).toContain('Открыть как веб‑приложение');
  expect(html).toContain('Добавить');
  expect(html).toContain('Android');
  expect(html).toContain('Добавить на главный экран');
  expect(html).toContain('Компьютер');
  expect(html).toContain('Установить страницу как приложение');
  expect(html).toContain('Без сети открывается интерфейс приложения.');
  expect(html).not.toContain('Установить PERO CAD');
  expect(install.requestPwaInstall).not.toHaveBeenCalled();
});

it('предлагает явную установку и сообщает об установленном приложении и ожидающем обновлении', async () => {
  const base = { platform: 'android' as const, updateReady: false, worker: 'ready' as const };
  const eligible = await renderHelp({ ...base, installed: false, canPrompt: true });
  expect(eligible).toContain('Установить PERO CAD');
  expect(install.requestPwaInstall).not.toHaveBeenCalled();
  const installed = await renderHelp({ ...base, installed: true, canPrompt: true, updateReady: true });
  expect(installed).toContain('PERO CAD уже установлено');
  expect(installed).toContain('Обновление применится после закрытия открытых окон PERO CAD.');
  expect(installed).not.toContain('Установить PERO CAD');
});

it('главная содержит обычную ссылку на встроенную справку', async () => {
  const { CadHome } = await import('../../apps/web/src/CadHome.js');
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(CadHome, { onMode: vi.fn(), onHelp: vi.fn(), plannerDisabled: true })));
  expect(html).toContain('href="/?help=1"');
  expect(html).toContain('Справка и установка');
});
