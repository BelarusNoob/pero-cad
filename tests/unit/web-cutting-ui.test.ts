import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CuttingPart, CuttingPlanSheet, CuttingReply, CuttingSettings, CuttingStock } from '../../packages/web-model/src/cutting-types.js';

const target = { projectId: 'private/project', revisionId: 'chosen' };
const board: CuttingStock = {
  id: 'stock', label: 'Лист 1', kind: 'sheet', materialId: 'm', thicknessMm: 18,
  widthMm: 1400, heightMm: 514, quantity: 1, grain: 'x',
};
const part: CuttingPart = {
  partId: 'f', number: '12', name: 'Фигурная полка', materialId: 'm', materialName: 'Берёза',
  widthMm: 600, heightMm: 500, thicknessMm: 18, blankOnly: true,
};
const sheet: CuttingPlanSheet = {
  stockId: 'stock', copy: 1, usable: { xMm: 5, yMm: 5, widthMm: 1390, heightMm: 504 },
  placements: [{ partId: 'f', stockId: 'stock', copy: 1, xMm: 5, yMm: 5, rotation: 0, widthMm: 604, heightMm: 504 }],
  offcuts: [{ xMm: 612, yMm: 5, widthMm: 783, heightMm: 504 }], offcutsConfirmed: true,
};
const settings: CuttingSettings = { kerfMm: 3, allowanceMm: 2, trimMm: 5, minOffcutMm: 100, stock: [board], grainByPart: { f: 'u' } };
const reply: CuttingReply = { revisionId: 'chosen', source: { parts: [part], excluded: [], previewOnly: false, notes: [] },
  draft: { version: 3, settings, plan: { sheets: [sheet], unplacedPartIds: [] } } };

afterEach(() => vi.unstubAllGlobals());

it('передаёт версию карты и точную редакцию, сохраняя пустую ручную раскладку', async () => {
  const { readCutting, saveCutting } = await import('../../apps/web/src/cutting-api.js');
  const fetch = vi.fn(async () => Response.json(reply));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  await expect(readCutting(target, signal)).resolves.toEqual(reply);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/chosen/cutting',
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(saveCutting(target, { expectedVersion: 2, settings, placements: [] }, signal)).resolves.toEqual(reply);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/chosen/cutting',
    expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ expectedVersion: 2, settings, placements: [] }) }));
  await expect(readCutting({ ...target, revisionId: 'different' }, signal)).rejects.toMatchObject({ status: 409 });
});

it('скачивает только файл сохранённой версии и проверяет заголовки ответа', async () => {
  const { readCuttingFile } = await import('../../apps/web/src/cutting-api.js');
  const fetch = vi.fn(async () => new Response('деталь;ширина', { headers: {
    'Content-Type': 'text/csv; charset=utf-8', 'X-Pero-Revision-Id': 'chosen', 'X-Pero-Cutting-Version': '3',
  } }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const file = await readCuttingFile(target, 'csv', 3, 5, signal);
  expect(file.filename).toBe('cutting-rev-05-v3.csv');
  expect(await file.blob.text()).toBe('деталь;ширина');
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/chosen/cutting/export?format=csv&version=3',
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(readCuttingFile(target, 'csv', 4, 5, signal)).rejects.toMatchObject({ status: 409 });
});

it('показывает габарит фигурной заготовки, подтверждённый остаток и ручное размещение', async () => {
  const { CuttingLayout } = await import('../../apps/web/src/CuttingLayout.js');
  const input = {
    source: reply.source, settings, plan: reply.draft!.plan, editable: true,
    onChange: () => undefined, onError: () => undefined,
  };
  const render = (plan: NonNullable<CuttingReply['draft']>['plan']) => renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(CuttingLayout, { ...input, plan })));
  const html = render(input.plan);
  expect(html).toContain('Карта раскроя');
  expect(html).toContain('Заготовка № 12');
  expect(html).toContain('Фигурная деталь · габаритная заготовка');
  expect(html).toContain('Остатки листа');
  expect(html).toContain('783 × 504 мм');
  expect(html).toContain('Сместить по X, мм');
  expect(html).toContain('Применить положение');

  const manual = render({ sheets: [{ ...sheet, offcutsConfirmed: false, offcuts: [] }], unplacedPartIds: [] });
  expect(manual).toContain('Остатки не подтверждены');
  expect(manual).not.toContain('783 × 504 мм');
});
