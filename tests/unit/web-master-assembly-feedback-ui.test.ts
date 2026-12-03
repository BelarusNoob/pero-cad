import { MantineProvider } from '@mantine/core';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { AssemblyFeedbackHistory, AssemblyProjectFeedback } from '../../packages/web-model/src/assembly-feedback-contract.js';

const author = { id: 'assembler-id', email: 'installer@example.test' };
const entry: AssemblyProjectFeedback['assignments'][number] = {
  assignmentId: 'old-assignment', author, ready: true, commentCount: 2,
};
const history: AssemblyFeedbackHistory = {
  assignmentId: entry.assignmentId, revisionId: 'selected-revision', nextBefore: null,
  ready: { operationId: 'ready', author, createdAt: '2026-12-03T08:30:00Z' },
  comments: [{ operationId: 'note', author, createdAt: '2026-12-03T07:15:00Z', text: 'Уточнить петлю.\n<наблюдение>' }],
};

it('показывает историю реакций отозванного назначения и состояние готовности', async () => {
  const { AssemblyFeedbackRow, AssemblyFeedbackTimeline } = await import('../../apps/web/src/AssemblyFeedbackSection.js');
  const row = renderToStaticMarkup(createElement(MantineProvider, null, createElement(AssemblyFeedbackRow, {
    entry, ended: 'Отозвано', opened: false, onToggle: () => undefined,
  })));
  expect(row).toContain('installer@example.test');
  expect(row).toContain('Отозвано');
  expect(row).toContain('Готовность отмечена');
  expect(row).toContain('2 замечания');
  expect(row).toContain('aria-label="История замечаний для installer@example.test"');
  expect(row).toContain('aria-expanded="false"');

  const timeline = renderToStaticMarkup(createElement(MantineProvider, null, createElement(AssemblyFeedbackTimeline, { history })));
  expect(timeline).toContain('Уточнить петлю.');
  expect(timeline).toContain('&lt;наблюдение&gt;');
  expect(timeline).toContain('dateTime="2026-12-03T07:15:00Z"');
  expect(timeline).toContain('dateTime="2026-12-03T08:30:00Z"');
  expect(timeline).not.toContain('<наблюдение>');
});

it('открывает отзывы внутри назначений с выбранной редакцией и проверкой актуальности', async () => {
  const file = await readFile(new URL('../../apps/web/src/ModelAssignments.tsx', import.meta.url), 'utf8');
  expect(file).toMatch(/<AssemblyFeedbackSection\b[^>]*\bprojectId=\{projectId\}[^>]*\brevisionId=\{revision\.id\}[^>]*\btrackRequest=\{trackRequest\}/u);
});
