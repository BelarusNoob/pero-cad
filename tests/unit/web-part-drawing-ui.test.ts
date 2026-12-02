import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

const webSource = (file: string) => readFile(new URL(`../../apps/web/src/${file}`, import.meta.url), 'utf8');

afterEach(() => vi.unstubAllGlobals());

it('показывает чертежи владельцу и сборщику, а гостю только при разрешении публикации', async () => {
  const [owner, assembler, guest] = await Promise.all(['CadImport.tsx', 'AssignedAssembly.tsx', 'CadReview.tsx'].map(webSource));
  expect(owner.includes('<PartDrawingDialog')).toBe(true);
  expect(assembler.includes('<PartDrawingDialog')).toBe(true);
  expect(guest).toContain('!embedded && (page.documents.allowOriginal || page.documents.allowDrawings)');
  expect(guest).toMatch(/page\.documents\.allowDrawings && page\.drawingGrant && <ReviewDrawings/u);
});

it('читает чертёж с точной редакцией, публикацией и номером выбранного торца', async () => {
  const { readPartDrawing, readPartDrawingList } = await import('../../apps/web/src/part-drawing-api.js');
  const { signal } = new AbortController();
  const publish = { reviewId: 'published', token: 'test-bearing', mode: 'review' as const, signal, onAccessFailure: vi.fn() };
  const part = { partId: 'part/edge', number: 'A-7', name: 'Фасад', materialName: 'Берёза', sizeMm: [20, 50, 19] as [number, number, number],
    bent: false, edges: [{ index: 0, lengthMm: 20 }] };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const fetch = vi.fn(async () => Response.json({ revisionId: 'old', parts: [part] }));
  vi.stubGlobal('fetch', fetch);
  const owner = { kind: 'owner' as const, projectId: 'private/project', revisionId: 'old' };
  const assembler = { kind: 'assembly' as const, assignmentId: 'work', revisionId: 'new' };
  const guest = { kind: 'review' as const, publication: publish, revisionId: 'old' };

  await expect(readPartDrawingList(owner, signal)).resolves.toEqual([part]);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/private%2Fproject/revisions/old/drawings',
    expect.objectContaining({ cache: 'no-store', signal }));
  await expect(readPartDrawingList(assembler, signal)).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenLastCalledWith('/api/web/assembly/assignments/work/drawings', expect.anything());
  const selection = { part, view: 'edge' as const, edge: 0 };
  fetch.mockResolvedValueOnce(new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'X-Pero-Revision-Id': 'old' } }));
  const drawing = await readPartDrawing(guest, selection, signal);
  expect(await drawing.blob.text()).toBe(svg);
  expect(drawing.filename).toBe('detail-A-7-edge.svg');
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/review/drawings/part%2Fedge?view=edge&edge=0',
    expect.objectContaining({ cache: 'no-store', credentials: 'omit', headers: {
      Authorization: 'Bearer test-bearing', 'X-PERO-Review-Id': 'published',
    } }));
  fetch.mockResolvedValueOnce(new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'X-Pero-Revision-Id': 'new' } }));
  await expect(readPartDrawing(guest, selection, signal)).rejects.toMatchObject({ status: 409 });
  fetch.mockResolvedValueOnce(new Response(svg, { headers: { 'Content-Type': 'text/html', 'X-Pero-Revision-Id': 'old' } }));
  await expect(readPartDrawing(guest, selection, signal)).rejects.toMatchObject({ status: 502 });
  const calls = fetch.mock.calls.length;
  await expect(readPartDrawingList({ ...guest, publication: { ...publish, mode: 'embed' } }, signal)).rejects.toMatchObject({ status: 403 });
  expect(fetch).toHaveBeenCalledTimes(calls);
});

it('немедленно отменяет разрешение на просмотр чертежей при отзыве и смене публикации', async () => {
  const { createReviewDrawingGate } = await import('../../apps/web/src/part-drawing-api.js');
  const publication = new AbortController();
  const gate = createReviewDrawingGate(publication.signal);
  const original = gate.setAllowed(true);
  const withdrawn = vi.fn();
  original?.signal.addEventListener('abort', withdrawn);
  expect(gate.setAllowed(true)).toBe(original);
  expect(gate.setAllowed(false)).toBeUndefined();
  expect(original?.signal.aborted).toBe(true);
  expect(withdrawn).toHaveBeenCalledOnce();

  const renewed = gate.setAllowed(true);
  expect(renewed?.generation).not.toBe(original?.generation);
  expect(renewed?.signal.aborted).toBe(false);
  publication.abort();
  expect(renewed?.signal.aborted).toBe(true);
  expect(gate.setAllowed(true)).toBeUndefined();
});
