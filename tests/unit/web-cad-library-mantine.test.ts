import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CadImport } from '../../apps/web/src/CadImport.js';
import { CadPlanner } from '../../apps/web/src/CadPlanner.js';

const noop = () => {};
const track = () => () => true;

it('показывает готовую кнопку выбора файла и сохраняет доступное имя B3D/SKP', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null, createElement(CadImport, {
    account: null, dark: false, assignmentsEnabled: false, trackAssignmentRequest: track, trackReviewRequest: track,
    onHome: noop, onModels: noop, onProject: noop, onRevision: noop, onExpired: noop, onSketches: noop, onSketch: noop,
  })));
  expect(html.includes('Выбрать файл')).toBe(true);
  expect(html).toMatch(/<input\b(?=[^>]*type="file")(?=[^>]*aria-label="Файл B3D или SKP")[^>]*>/u);
});

it('использует готовое поле Mantine для имени проекта конструктора', () => {
  const html = renderToStaticMarkup(createElement(MantineProvider, null, createElement(CadPlanner, {
    account: null, dark: false, trackReviewRequest: track, onHome: noop, onLibrary: noop, onProject: noop, onExpired: noop,
  })));
  expect(html.includes('mantine-TextInput-input')).toBe(true);
  expect(html.includes('Название помещения')).toBe(true);
});
