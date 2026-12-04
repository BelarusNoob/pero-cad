import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { offlineBundleFormat } from '../../packages/web-model/src/assembly-offline-contract.js';
import type { OfflinePackageRecord } from '../../packages/web-model/src/assembly-offline-contract.js';
import type { PanelDrawingEntry } from '../../packages/web-model/src/part-drawing-types.js';
import type { AssemblyDocumentPlan } from '../../packages/web-model/src/assembly-document-types.js';
import type { ProductionSheet } from '../../packages/web-model/src/production-sheet-types.js';
import type { PwaInstallSnapshot } from '../../apps/web/src/pwa-install.js';

const local = vi.hoisted(() => ({ readOfflineFile: vi.fn() }));
const install = vi.hoisted(() => ({ usePwaInstall: vi.fn<() => PwaInstallSnapshot>() }));
vi.mock('../../apps/web/src/offline-assembly.js', () => local);
vi.mock('../../apps/web/src/pwa-install.js', () => install);

const record: OfflinePackageRecord = {
  id: 'memory-package', accountKey: 'a'.repeat(64), downloadedAt: 123,
  manifest: { format: offlineBundleFormat, assignment: { id: 'a', projectId: 'p', projectName: 'Кухня',
    revision: { id: 'r', number: 2 }, assignedAt: '2026-12-03T08:00:00Z' }, files: [
    { path: 'drawings/1/edge-3.svg', mime: 'image/svg+xml', bytes: 42, chunkSha256: [] },
    { path: 'assembly/1/1.svg', mime: 'image/svg+xml', bytes: 42, chunkSha256: [] },
  ] },
};
const parts: PanelDrawingEntry[] = [{ partId: 'left', number: '1', name: 'Левая', materialName: 'Фанера', sizeMm: [800, 570, 18], bent: false, edges: [] },
  { partId: 'right', number: '2', name: 'Правая', materialName: 'Фанера', sizeMm: [800, 570, 18], bent: false, edges: [{ index: 3, lengthMm: 800 }] }];
const plan: AssemblyDocumentPlan = { orderNote: 'Сборка', scopes: [
  { key: 'product', kind: 'product', title: 'Изделие', partIds: ['left', 'right'], views: [{ key: 'overview', title: 'Общий вид', partIds: ['left', 'right'] }] },
  { key: 'module:side', kind: 'module', title: 'Панели', partIds: ['right'], views: [
    { key: 'overview', title: 'Общий вид', partIds: ['right'] }, { key: 'step-2', title: 'Шаг 2', partIds: ['right'] },
  ] },
] };
const sheet: ProductionSheet = { status: 'ready', totals: { panelCount: 2, areaMm2: 912000, edgeLengthMm: 800 },
  materials: [], panels: [], nonPanelCount: 0 };
const target = { kind: 'offline' as const, record, assignmentId: 'a', revisionId: 'r' };
const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' });
const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' });

function setShellState(worker: PwaInstallSnapshot['worker']) {
  install.usePwaInstall.mockReturnValue({ platform: 'android', installed: false, canPrompt: false, updateReady: false, worker });
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('загружает офлайн-ведомость, чертёж по номеру в индексе и сборочный вид без HTTP', async () => {
  const { readProductionSheet } = await import('../../apps/web/src/production-sheet-api.js');
  const { readPartDrawingList, readPartDrawing } = await import('../../apps/web/src/part-drawing-api.js');
  const { readAssemblyDocumentsPlan, readAssemblyDocumentsFile } = await import('../../apps/web/src/assembly-documents-api.js');
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  local.readOfflineFile.mockImplementation(async (_record: OfflinePackageRecord, path: string) => {
    if (path === 'production-sheet.json') return json({ revisionId: 'r', sheet });
    if (path === 'drawings/index.json') return json({ revisionId: 'r', parts });
    if (path === 'assembly/index.json') return json({ revisionId: 'r', plan });
    return svg;
  });
  const { signal } = new AbortController();
  await expect(readProductionSheet({ assignmentId: 'a', revisionId: 'r', offline: record }, signal)).resolves.toEqual(sheet);
  await expect(readPartDrawingList(target, signal)).resolves.toEqual(parts);
  await expect(readPartDrawing(target, { part: parts[1], view: 'edge', edge: 3 }, signal)).resolves
    .toMatchObject({ blob: svg, filename: 'detail-2-edge.svg' });
  expect(local.readOfflineFile).toHaveBeenLastCalledWith(record, 'drawings/1/edge-3.svg', signal);
  await expect(readAssemblyDocumentsPlan(target, signal)).resolves.toEqual(plan);
  await expect(readAssemblyDocumentsFile(target, { kind: 'view', scopeKey: 'module:side', viewKey: 'step-2', format: 'svg' }, signal))
    .resolves.toMatchObject({ blob: svg, filename: 'assembly-module-side-step-2.svg' });
  expect(local.readOfflineFile).toHaveBeenLastCalledWith(record, 'assembly/1/1.svg', signal);
  expect(fetch).not.toHaveBeenCalled();
});

it('проверяет назначение и закреплённую редакцию и закрывает сетевые выгрузки', async () => {
  const { readPartDrawingList, readPartDrawing } = await import('../../apps/web/src/part-drawing-api.js');
  const { readAssemblyDocumentsFile } = await import('../../apps/web/src/assembly-documents-api.js');
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  await expect(readPartDrawingList({ ...target, assignmentId: 'other' }, signal)).rejects.toMatchObject({ status: 409 });
  await expect(readPartDrawingList({ ...target, revisionId: 'other' }, signal)).rejects.toMatchObject({ status: 409 });
  await expect(readPartDrawing(target, { part: parts[1], view: 'face-b' }, signal, 'pdf')).rejects.toThrow(/подключени/u);
  await expect(readAssemblyDocumentsFile(target, { kind: 'package', scopeKey: 'product', revisionNumber: 2, format: 'zip' }, signal)).rejects.toThrow(/подключени/u);
  expect(local.readOfflineFile).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  local.readOfflineFile.mockResolvedValueOnce(json({ revisionId: 'other', parts }));
  await expect(readPartDrawingList(target, signal)).rejects.toMatchObject({ status: 409 });
});

it('показывает сохранённую редакцию и закрывает другую закреплённую ссылку', async () => {
  setShellState('ready');
  const { AssemblerWorkspace } = await import('../../apps/web/src/AssemblerWorkspace.js');
  const render = (expectedRevisionId: string, mayRead = () => true) => renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(AssemblerWorkspace, {
      assignmentId: 'a', expectedRevisionId, dark: false, trackRequest: () => () => true,
      onExpired: vi.fn(), onAssignment: vi.fn(), onAssignments: vi.fn(), offline: { active: true, packages: [record], suppressed: [] },
      access: { mayRead, onListRead: vi.fn(), onAccessRead: vi.fn(), onAssetDenied: vi.fn() },
    })));
  const exact = render('r');
  expect(exact).toContain('data-offline-active="r"');
  expect(exact).toContain('data-offline-ready="r"');
  expect(render('r', () => false)).not.toContain('data-offline-active');
  expect(exact).toContain('Офлайн-редакция 02');
  expect(exact).toContain('Чертежи деталей');
  const other = render('r-later');
  expect(other).toContain('Редакция из ссылки недоступна офлайн.');
  expect(other).not.toContain('data-offline-active');
  expect(other).not.toContain('Чертежи деталей');
});

it.each([
  ['registering', 'Редакция 02 скачана. Готовим запуск без сети…'],
  ['error', 'Редакция 02 скачана. Запуск без сети недоступен.'],
  ['unavailable', 'Редакция 02 скачана. Запуск без сети недоступен.'],
] as const)('показывает скачанную редакцию и состояние оболочки %s без отметки офлайн-готовности', async (worker, message) => {
  setShellState(worker);
  const { OfflineAssignmentStatus } = await import('../../apps/web/src/AssignedAssembly.js');
  const assignment = { ...record.manifest.assignment, revision: { id: 'r-new', number: 3 } };
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(OfflineAssignmentStatus, {
      assignment, record, progress: { assignmentId: assignment.id, revisionId: assignment.revision.id, receivedBytes: 50, totalBytes: 100 },
    })));
  expect(html).not.toContain('data-offline-ready');
  expect(html).toContain(message);
  expect(html).toContain('50 %');
});
