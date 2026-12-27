import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../apps/web/src/api.js';
import { AuthForm, ConfirmEmail } from '../../apps/web/src/AuthForm.js';
import { CadHome } from '../../apps/web/src/CadHome.js';

afterEach(() => vi.unstubAllGlobals());

it('передаёт адрес, пароли и коды в теле запроса и сохраняет вход по приглашению', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ accepted: true }));
  vi.stubGlobal('fetch', fetch);

  await api.requestRegistration('master@example.test', 'Мастерская');
  await api.confirmRegistration('example-confirmation', 'пример-пароля');
  await api.signInWithPassword('master@example.test', 'пример-пароля');
  await api.signIn('example-invitation');

  expect(fetch.mock.calls).toEqual([
    ['/api/web/registration', expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'master@example.test', organizationName: 'Мастерская' }) })],
    ['/api/web/registration/confirm', expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'example-confirmation', password: 'пример-пароля' }) })],
    ['/api/web/session', expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'master@example.test', password: 'пример-пароля' }) })],
    ['/api/web/session', expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'example-invitation' }) })],
  ]);
});

it.each([true, false])('по умолчанию открывает вход по почте при регистрации %s', registrationAvailable => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(AuthForm, { busy: false, registrationAvailable, onSignIn: async () => {} })));
  expect(html).toMatch(/<input\b(?=[^>]*type="email")(?=[^>]*name="email")[^>]*>/iu);
  expect(html).toMatch(/<input\b(?=[^>]*type="password")(?=[^>]*autocomplete="current-password")[^>]*>/iu);
  expect(html).toContain('Вход по приглашению');
  expect(html.includes('Зарегистрировать организацию')).toBe(registrationAvailable);
  expect(html).not.toContain('Код приглашения');
});

it('показывает форму установки нового пароля без кода подтверждения в разметке', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ConfirmEmail, { token: 'example-confirmation', onHome: () => {}, onSignIn: () => {} })));
  expect(html).toMatch(/<input\b(?=[^>]*minlength="12")(?=[^>]*autocomplete="new-password")[^>]*>/iu);
  expect(html).toContain('Подтвердить почту');
  expect(html).not.toContain('example-confirmation');
});

it('отключает кнопку конструктора на главной странице мастера', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(CadHome, { plannerDisabled: true, onMode: () => {} })));
  expect(html.match(/<button\b[^>]*aria-labelledby="mode-planner-title"[^>]*>/iu)?.[0]).toContain('disabled=""');
  expect(html).toContain('Конструктор');
  expect(html).toContain('В разработке');
});

it('открывает подтверждение по фрагменту и убирает его из адресной строки', async () => {
  const source = await readFile(new URL('../../apps/web/src/main.tsx', import.meta.url), 'utf8');
  expect(source).toContain("'confirm-email'");
  expect(source).toContain('history.replaceState');
  expect(source).toMatch(/<App [^>]*confirmationToken=/);
});

it('мастер видит недоступный конструктор без отдельного раздела архивных проектов', async () => {
  const source = await readFile(new URL('../../apps/web/src/App.tsx', import.meta.url), 'utf8');
  expect(source).toContain("session?.role === 'master'");
  expect(source).toContain('Конструктор в разработке');
  expect(source).toMatch(/route\.planner && !sysadmin\)[\s\S]{0,160}Конструктор недоступен/);
  expect(source.includes('Архив проектов')).toBe(false);
  expect(source.includes("href: '/?archive=1'")).toBe(false);
});
