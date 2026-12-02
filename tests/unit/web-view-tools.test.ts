import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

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
  const source = await readFile(new URL('../../apps/web/src/ViewerTools.tsx', import.meta.url), 'utf8').catch(() => '');
  expect(source.includes('Разнесение деталей')).toBe(true);
  expect(source).toContain('Сбросить разнесение');
  expect(source).toContain('Сохранить снимок PNG');
  expect(source).toMatch(/motion\.label/u);
});

it('сохраняет фокус на сбросе и кнопке снимка для закрытия панели по Escape', async () => {
  const source = await readFile(new URL('../../apps/web/src/ViewerTools.tsx', import.meta.url), 'utf8');
  expect(source.includes('disabled={explosion === 0}')).toBe(false);
  expect(source).toContain("aria-disabled={!canCapture || snapshot === 'capturing'}");
  expect(source).not.toContain("loading={snapshot === 'capturing'}");
});
