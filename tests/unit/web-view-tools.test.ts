import { MantineProvider } from '@mantine/core';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import ModelView from '../../apps/web/src/ModelView.js';
import { viewerShortcut } from '../../apps/web/src/viewer-shortcuts.js';

it('распознаёт клавиши просмотра при двух раскладках и учитывает Shift', () => {
  expect(viewerShortcut({ code: 'KeyX', key: 'ч', shiftKey: false })).toBe('xray');
  expect(viewerShortcut({ code: '', key: 'Ь', shiftKey: false })).toBe('ruler');
  expect(viewerShortcut({ code: 'KeyH', key: 'h', shiftKey: false })).toBe('hide');
  expect(viewerShortcut({ code: '', key: 'Р', shiftKey: true })).toBe('restore');
  expect(viewerShortcut({ code: 'KeyD', key: 'в', shiftKey: false })).toBe('fronts');
  expect(viewerShortcut({ code: 'KeyB', key: 'и', shiftKey: false })).toBe('backs');
  expect(viewerShortcut({ code: 'KeyL', key: 'д', shiftKey: false })).toBe('fasteners');
  expect(viewerShortcut({ code: 'KeyA', key: 'ф', shiftKey: false })).toBe('motions');
  expect(viewerShortcut({ code: 'KeyX', key: 'X', shiftKey: true })).toBeUndefined();
  expect(viewerShortcut({ code: '', key: 'Escape', shiftKey: false })).toBeUndefined();
});

it('добавляет рентген в общую группу кнопок просмотра', () => {
  vi.stubGlobal('window', { location: { search: '' } });
  try {
    const markup = renderToStaticMarkup(createElement(MantineProvider, null, createElement(ModelView, {
      dark: false,
      revision: { id: 'revision', number: 1, scene: {
        name: 'Шкаф', units: 'mm', modules: [{ id: 'm', name: 'Шкаф' }], materials: [],
        panels: [{ id: 'p', moduleId: 'm', materialId: 'board', name: 'Полка', plane: 'xy', min: [0, 0, 0], max: [400, 250, 18] }],
      } },
    })));
    const shading = markup.match(/role="group" aria-label="Отображение панелей">(.*?)<\/div>/su)?.[1] ?? '';
    const buttons = [...shading.matchAll(/<button\b(?=[^>]*type="button")(?=[^>]*aria-pressed="(true|false)")[^>]*>([^<]+)<\/button>/gu)]
      .map(([, pressed, label]) => [label, pressed]);
    expect(buttons).toEqual([
      ['Каркас', 'false'], ['Белые панели', 'false'], ['Закрашенные панели', 'true'], ['Рентген', 'false'],
    ]);
  } finally { vi.unstubAllGlobals(); }
});

it.each([true, false])('открывает инструменты сцены с одной вспомогательной точкой, компактный режим %s', compactWorkspace => {
  vi.stubGlobal('window', { location: { search: '' } });
  try {
    const scene = {
      name: 'Эскиз', units: 'mm' as const, modules: [], materials: [], panels: [],
      auxiliaryObjects: [{ id: 'point', kind: 'point' as const, positionMm: [100, 200, 300] as [number, number, number] }],
    };
    const markup = renderToStaticMarkup(createElement(MantineProvider, null, createElement(ModelView, {
      compactWorkspace, dark: false, revision: { id: 'revision', number: 1, scene },
    })));
    expect(markup).toContain('class="viewport-host"');
    expect(markup).toContain(compactWorkspace ? 'aria-label="Меню инструментов 3D"' : 'aria-label="Инструменты 3D"');
    expect(markup).not.toContain('aria-label="Структура модели"');
    expect(markup).not.toContain('aria-label="Группы деталей"');
  } finally { vi.unstubAllGlobals(); }
});

it('показывает инструменты просмотра и защищает комментарий от разнесённой позы', async () => {
  const source = await readFile(new URL('../../apps/web/src/ModelView.tsx', import.meta.url), 'utf8');
  expect(source.includes('<ViewerTools')).toBe(true);
  expect(source).toContain('Инструменты 3D');
  expect(source).toMatch(/resetExplosion\(instance\);\s*const focused = instance\.setReviewCamera/u);
  expect(source).toMatch(/resetExplosion\(instance\);\s*const camera = instance\.reviewCamera\(\)/u);
  expect(source).toContain('instance.capturePng()');
});

it('группирует подтверждённые движения по общему предку без выдуманных движений', async () => {
  const { motionGroups } = await import('../../apps/web/src/viewer-tools.js');
  const parts = [
    { id: 'a', groupId: 'door' },
    { id: 'b', groupId: 'drawer' },
    { id: 'static', groupId: 'drawer' },
    { id: 'outer', groupId: 'other' },
  ];
  const groups = [
    { id: 'cabinet', name: 'Тумба' },
    { id: 'door', name: 'Фасад', parentId: 'cabinet' },
    { id: 'drawer', name: 'Ящик', parentId: 'cabinet' },
    { id: 'other', name: 'Стенка' },
  ];
  const motions = [
    { id: 'hinge', tracks: [{ partIds: ['a'] }] },
    { id: 'slide', tracks: [{ partIds: ['b'] }] },
    { id: 'outside', tracks: [{ partIds: ['outer'] }] },
    { id: 'unknown', tracks: [{ partIds: ['missing'] }] },
  ];
  expect(motionGroups(motions, parts, groups)).toEqual([{ id: 'cabinet', name: 'Тумба', motionIds: ['hinge', 'slide'] }]);
});

it('предлагает шкалу, сброс, снимок и названия подтверждённых движений', async () => {
  const [tools, model] = await Promise.all([
    readFile(new URL('../../apps/web/src/ViewerTools.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../apps/web/src/ModelView.tsx', import.meta.url), 'utf8'),
  ]);
  expect(tools).toContain('Разнесение деталей');
  expect(tools).toContain('Сбросить разнесение');
  expect(model).toContain('Сохранить снимок PNG');
  expect(tools).toMatch(/motion\.label/u);
});

it('сохраняет фокус на сбросе и кнопке снимка для закрытия панели по Escape', async () => {
  const [tools, model] = await Promise.all([
    readFile(new URL('../../apps/web/src/ViewerTools.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../apps/web/src/ModelView.tsx', import.meta.url), 'utf8'),
  ]);
  expect(tools).not.toContain('disabled={explosion === 0}');
  expect(model).toContain("'aria-disabled': !canCapture || snapshot === 'capturing'");
  expect(model).not.toContain("loading={snapshot === 'capturing'}");
});
