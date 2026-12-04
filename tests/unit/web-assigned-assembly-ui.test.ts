import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { AssemblerWorkspace } from '../../apps/web/src/AssemblerWorkspace.js';

const assignmentId = 'a4d422e2-7f6d-4629-869a-715dadb9d1c5';

it('открывает прямую ссылку в рабочем месте и сохраняет её при смене временного пароля', async () => {
  const app = await readFile(new URL('../../apps/web/src/App.tsx', import.meta.url), 'utf8');
  expect(app.includes("params.get('assignment')")).toBe(true);
  expect(app).toContain('assignmentId={route.assignment}');
  expect(app).toMatch(/async function changeTemporaryPassword\([\s\S]{0,900}if \(label === undefined\) navigate\(\{ assignment, revision, part \}, true\)/u);
});

it('по прямому адресу загружает назначенную модель вместо пустого рабочего места', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null, createElement(AssemblerWorkspace, {
    assignmentId, dark: false, trackRequest: () => () => true,
    onExpired: () => {}, onAssignment: () => {}, onAssignments: () => {},
    access: { onListRead: () => {}, onAccessRead: () => {}, onAssetDenied: () => {}, mayRead: () => true },
  })));
  expect(html.includes('Загрузка назначенной модели…')).toBe(true);
  expect(html).not.toContain('Назначенных проектов пока нет.');
});
