import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CadHome } from '../../apps/web/src/CadHome.js';
import { Chat } from '../../apps/web/src/Chat.js';
import { ProjectList } from '../../apps/web/src/ProjectList.js';
import type { Project } from '../../apps/web/src/types.js';

it('показывает статус разработки на доступной системному администратору карточке', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null, createElement(CadHome, {
    plannerDisabled: false, onMode: () => {},
  })));
  expect(html.match(/<button\b[^>]*aria-labelledby="mode-planner-title"[^>]*>/iu)?.[0]).not.toContain('disabled=""');
  expect(html).toContain('Создать проект');
  expect(html.includes('В разработке')).toBe(true);
});

it('проверяет роль системного администратора до монтирования конструктора по прямому адресу', async () => {
  const app = await readFile(new URL('../../apps/web/src/App.tsx', import.meta.url), 'utf8');
  expect(app.includes("session?.role === 'sysadmin'")).toBe(true);
  expect(app).toMatch(/route\.planner && !sysadmin[\s\S]{0,490}Конструктор недоступен[\s\S]{0,490}<CadPlanner/);
});

it('оставляет чтение переписки обычного приглашения без создания и полей изменения', async () => {
  const project: Project = {
    id: 'legacy-fixture', name: 'Архивный проект', updatedAt: '2026-12-01T10:00:00Z', status: 'clarify', revisions: [],
    messages: [{ id: 'question', role: 'assistant', text: 'Укажите глубину шкафа.',
      dimensionPrompt: { missing: ['depth'], canEstimate: false } }],
  };
  const noAction = () => {};
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ProjectList, { projects: [project], active: project.id, loading: false, accountBusy: false, demoAvailable: true,
      account: null, onOpen: noAction, onDemo: noAction, onHome: noAction }),
    createElement(Chat, { project, readOnly: true, accountBusy: false, onSend: async () => {}, onRetry: async () => {},
      onRestoreDraft: noAction, onWorkDone: noAction, onSelectRevision: noAction, onRevision: noAction }),
  ));
  expect(html).toContain('Архивный проект');
  expect(html).toContain('Укажите глубину шкафа.');
  expect(html).toContain('Открыть пример');
  expect(html.includes('Новый проект')).toBe(false);
  expect(html).not.toContain('class="composer');
  expect(html).not.toContain('Ввести размер');
  const workspace = await readFile(new URL('../../apps/web/src/Workspace.tsx', import.meta.url), 'utf8');
  expect(workspace).toMatch(/<ModelView [\s\S]{0,150}allowLegacyMaterials=\{!readOnly\}/u);
});
