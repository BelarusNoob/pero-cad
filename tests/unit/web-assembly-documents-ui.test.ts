import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { AssemblyDocumentPlan } from '../../packages/web-model/src/assembly-document-types.js';

const webSource = (file: string) => readFile(new URL(`../../apps/web/src/${file}`, import.meta.url), 'utf8');

afterEach(() => vi.unstubAllGlobals());

it('показывает сборочные виды в кабинете и в разрешённой гостевой публикации', async () => {
  const [owner, assembler, guest] = await Promise.all(['CadImport.tsx', 'AssignedAssembly.tsx', 'CadReview.tsx'].map(webSource));
  expect(owner.includes('<AssemblyDocumentsDialog')).toBe(true);
  expect(assembler.includes('<AssemblyDocumentsDialog')).toBe(true);
  expect(guest).toContain('!embedded && (page.documents.allowOriginal || page.documents.allowDrawings)');
  expect(guest).toContain('page.documents.allowDrawings && page.drawingGrant && <ReviewDrawings');
  expect(guest.includes('<AssemblyDocumentsDialog')).toBe(true);
});

it('запрашивает точные сборочный вид и комплект, проверяя публикацию, редакцию и MIME', async () => {
  const { readAssemblyDocumentsPlan, readAssemblyDocumentsFile } = await import('../../apps/web/src/assembly-documents-api.js');
  const signal = new AbortController().signal;
  const plan: AssemblyDocumentPlan = { scopes: [{ key: 'product', kind: 'product', title: 'Тумба', partIds: ['p'], views: [] }],
    orderNote: 'Порядок монтажа не подтверждён.' };
  const owner = { kind: 'owner' as const, projectId: 'private/project', revisionId: 'old' };
  const assignment = { kind: 'assembly' as const, assignmentId: 'work', revisionId: 'old' };
  const guest = { kind: 'review' as const, revisionId: 'old', publication: {
    reviewId: 'published', token: 'test-bearing', mode: 'review' as const, signal, onAccessFailure: vi.fn(),
  } };
  const fetch = vi.fn(async () => Response.json({ revisionId: 'old', plan }));
  vi.stubGlobal('fetch', fetch);
  await expect(readAssemblyDocumentsPlan(owner, signal)).resolves.toEqual(plan);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/old/assembly-documents',
    expect.objectContaining({ cache: 'no-store', signal }));

  fetch.mockResolvedValueOnce(new Response('image', { headers: { 'Content-Type': 'image/png', 'X-Pero-Revision-Id': 'old' } }));
  const image = await readAssemblyDocumentsFile(guest, { kind: 'view', scopeKey: 'module/one', viewKey: 'view/2', format: 'png' }, signal);
  expect(image.filename).toBe('assembly-module-one-view-2.png');
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/review/assembly-documents/view?scope=module%2Fone&view=view%2F2&format=png',
    expect.objectContaining({ credentials: 'omit', headers: { Authorization: 'Bearer test-bearing', 'X-PERO-Review-Id': 'published' } }));

  const pack = { kind: 'package' as const, scopeKey: 'module/one', revisionNumber: 2, format: 'zip' as const };
  fetch.mockResolvedValueOnce(new Response('archive', { headers: { 'Content-Type': 'application/zip', 'X-Pero-Revision-Id': 'new' } }));
  await expect(readAssemblyDocumentsFile(assignment, pack, signal)).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenLastCalledWith('/api/web/assembly/assignments/work/assembly-documents/package?scope=module%2Fone&format=zip', expect.anything());
  fetch.mockResolvedValueOnce(new Response('archive', { headers: { 'Content-Type': 'application/pdf', 'X-Pero-Revision-Id': 'old' } }));
  await expect(readAssemblyDocumentsFile(assignment, pack, signal)).rejects.toMatchObject({ status: 502 });
});

it('сохраняет SVG-просмотр детали и скачивает PDF тем же доступом с явным форматом', async () => {
  const { readPartDrawing } = await import('../../apps/web/src/part-drawing-api.js');
  const signal = new AbortController().signal;
  const part = { partId: 'p', number: 'A-7', name: 'Фасад', materialName: 'Берёза', sizeMm: [20, 50, 19] as [number, number, number],
    bent: false, edges: [{ index: 0, lengthMm: 20 }] };
  const target = { kind: 'assembly' as const, assignmentId: 'work', revisionId: 'pinned' };
  const fetch = vi.fn(async () => new Response('%PDF-test', { headers: { 'Content-Type': 'application/pdf', 'X-Pero-Revision-Id': 'pinned' } }));
  vi.stubGlobal('fetch', fetch);

  const file = await readPartDrawing(target, { part, view: 'edge', edge: 0 }, signal, 'pdf');
  expect(file.filename).toBe('detail-A-7-edge.pdf');
  expect(fetch).toHaveBeenCalledWith('/api/web/assembly/assignments/work/drawings/p?view=edge&edge=0&format=pdf', expect.anything());
});
