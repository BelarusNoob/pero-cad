import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

const webSource = (file: string) => readFile(new URL(`../../apps/web/src/${file}`, import.meta.url), 'utf8');

afterEach(() => vi.unstubAllGlobals());

it('открывает ведомость выбранной редакции только из рабочих мест владельца и сборщика', async () => {
  const [owner, assembler, guest] = await Promise.all(['CadImport.tsx', 'AssignedAssembly.tsx', 'CadReview.tsx'].map(webSource));
  expect(owner).toContain('Ведомость деталей');
  expect(owner).toMatch(/<ProductionSheetDialog[\s\S]{0,250}revisionId: selectedRevision\.id/u);
  expect(assembler).toContain('Ведомость деталей');
  expect(assembler).toMatch(/<ProductionSheetDialog[\s\S]{0,250}revisionId: access\.assignment\.revision\.id/u);
  expect(guest).not.toContain('ProductionSheetDialog');
});

it('запрашивает точную редакцию владельца и отвергает устаревший ответ по назначению', async () => {
  const { readProductionSheet } = await import('../../apps/web/src/production-sheet-api.js');
  const unavailable = {
    status: 'unavailable', unavailableReason: 'preview-only', panels: [], materials: [],
    nonPanelCount: 2, totals: { panelCount: 0, areaMm2: 0, edgeLengthMm: 0 },
  };
  const fetch = vi.fn(async () => Response.json({ revisionId: 'old', sheet: unavailable }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();

  await expect(readProductionSheet({ projectId: 'private/project', revisionId: 'old' }, signal)).resolves.toEqual(unavailable);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/old/production-sheet',
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(readProductionSheet({ assignmentId: 'work', revisionId: 'new' }, signal)).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenLastCalledWith('/api/web/assembly/assignments/work/production-sheet',
    expect.objectContaining({ signal, cache: 'no-store' }));
});

it('показывает контур и явно различает нулевую, неизвестную и недоступную площадь', async () => {
  const { ProductionSheetContent } = await import('../../apps/web/src/ProductionSheetDialog.js');
  const totals = { panelCount: 2, areaMm2: 1_000, edgeLengthMm: 0 };
  const panel = {
    partId: 'a', number: 'A-7', name: 'Фасад', moduleId: 'door', materialId: 'm', materialName: 'Берёза',
    widthMm: 20, heightMm: 50, thicknessMm: 19, areaMm2: 1_000,
    edgeLengthMm: 0, holeCount: 1, millingCount: 0, bent: false, warnings: [],
  };
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ProductionSheetContent, { sheet: {
      status: 'partial', totals, nonPanelCount: 1, materials: [{ ...totals, materialId: 'm', materialName: 'Берёза' }],
      panels: [{ ...panel, finishedAreaMm2: 0 }, {
        ...panel, partId: 'b', number: 'B-8', thicknessMm: 0, areaMm2: 0, warnings: ['Форма выборки неизвестна'],
      }],
    } })));
  expect(html).toContain('Подтверждена только часть производственных данных');
  expect(html).toContain('A-7');
  expect(html).toContain('Берёза');
  expect(html).toContain('20 × 50 × 19');
  expect(html).toContain('Площадь по контуру');
  expect(html).toContain('Площадь после операций');
  expect(html.match(/>0\s+мм²</gu)).toHaveLength(1);
  expect(html.match(/>1\s000\sмм² \(частично\)</gu)).toHaveLength(2);
  expect(html).toContain('20 × 50 × —');
  expect(html).toContain('Нет подтверждённых данных');
  expect(html).toContain('Форма выборки неизвестна');

  const partial = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ProductionSheetContent, { sheet: {
      status: 'partial', totals: { ...totals, panelCount: 1 }, nonPanelCount: 0,
      unresolvedB3dFasteners: 10, materials: [], panels: [panel],
    } })));
  expect(partial).toContain('Крепёж всего изделия без подтверждённой геометрии — 10 экз.');
  expect(partial).toContain('Сверьте с B3D операции, связанные с крепежом.');

  const preview = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(ProductionSheetContent, { sheet: {
      status: 'unavailable', unavailableReason: 'preview-only', panels: [], materials: [], nonPanelCount: 2,
      totals: { panelCount: 0, areaMm2: 0, edgeLengthMm: 0 },
    } })));
  expect(preview).toContain('Нет производственных данных');
  expect(preview).not.toContain('мм²');
});
