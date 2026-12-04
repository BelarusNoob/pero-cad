import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../apps/web/src/api.js';
import { ShellNavigation } from '../../apps/web/src/App.js';
import { AssemblerWorkspace, ChangeTemporaryPassword } from '../../apps/web/src/AssemblerWorkspace.js';
import { AuthForm } from '../../apps/web/src/AuthForm.js';

afterEach(() => vi.unstubAllGlobals());

it('отправляет временный и новый пароли в теле запросов управления сборщиками', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ authenticated: false }));
  const { signal } = new AbortController();
  vi.stubGlobal('fetch', fetch);

  await api.assemblers(signal);
  await api.createAssembler('assembler@example.test', 'temporary-example', signal);
  await api.setAssemblerTemporaryPassword('assembler/id', 'temporary-renewed', signal);
  const changed = await api.changeAccountPassword('temporary-renewed', 'permanent-example', signal);

  expect(fetch.mock.calls).toEqual([
    ['/api/web/assemblers', expect.objectContaining({ cache: 'no-store', signal })],
    ['/api/web/assemblers', expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ email: 'assembler@example.test', temporaryPassword: 'temporary-example' }) })],
    ['/api/web/assemblers/assembler%2Fid/temporary-password', expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ temporaryPassword: 'temporary-renewed' }) })],
    ['/api/web/account/password', expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ currentPassword: 'temporary-renewed', newPassword: 'permanent-example' }) })],
  ]);
  expect(changed.authenticated).toBe(false);
});

it('проверяет обязательную смену пароля перед рабочим местом сборщика', async () => {
  const app = await readFile(new URL('../../apps/web/src/App.tsx', import.meta.url), 'utf8');
  expect(app.includes("session?.role === 'assembler'")).toBe(true);
  expect(app).toMatch(/session\?\.mustChangePassword[\s\S]{0,280}<ChangeTemporaryPassword[\s\S]{0,280}<AssemblerWorkspace/);
});

it('даёт доступ к управлению сборщиками только мастеру', async () => {
  const app = await readFile(new URL('../../apps/web/src/App.tsx', import.meta.url), 'utf8');
  const nav = (master: boolean) => renderToStaticMarkup(createElement(MantineProvider, null, createElement(ShellNavigation, {
    master, sysadmin: !master, compact: false, onNavigate: () => undefined,
  })));
  expect(nav(true)).toContain('href="/?assemblers=1"');
  expect(nav(false)).not.toContain('href="/?assemblers=1"');
  expect(app).toMatch(/route\.assemblers\)[\s\S]{0,210}master[\s\S]{0,160}<Assemblers/);
});

it('показывает два поля пароля при обязательной смене', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ChangeTemporaryPassword, { busy: false, onChangePassword: async () => {} })));
  expect(html).toMatch(/<input\b(?=[^>]*name="currentPassword")(?=[^>]*autocomplete="current-password")[^>]*>/iu);
  expect(html).toMatch(/<input\b(?=[^>]*name="newPassword")(?=[^>]*autocomplete="new-password")(?=[^>]*minlength="12")[^>]*>/iu);
  expect(html).toContain('Сменить пароль');
  expect(html).not.toContain('Рабочее место сборщика');
});

it('возвращает отдельный вход после смены пароля и показывает пустое рабочее место после входа', () => {
  const signIn = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(AuthForm, { busy: false, registrationAvailable: false, passwordChanged: true, onSignIn: async () => {} })));
  expect(signIn).toContain('Пароль изменён. Войдите с новым паролем.');
  expect(signIn).toContain('Войти');
  const workspace = renderToStaticMarkup(createElement(MantineProvider, null, createElement(AssemblerWorkspace, {
    dark: false, trackRequest: () => () => true, onExpired: () => {}, onAssignment: () => {}, onAssignments: () => {},
    access: { mayRead: () => true, onListRead: vi.fn(), onAccessRead: vi.fn(), onAssetDenied: vi.fn() },
  })));
  expect(workspace).toContain('Рабочее место сборщика');
  expect(workspace).toContain('Загрузка назначений…');
});
