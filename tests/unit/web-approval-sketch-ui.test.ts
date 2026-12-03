import { afterEach, expect, it, vi } from 'vitest';
import type { ApprovalSketch } from '../../packages/web-model/src/approval-sketch-types.js';

const sketch: ApprovalSketch = {
  id: 'sketch-id', title: 'Верхний блок', source: { kind: 'model', projectId: 'project-id', revisionId: 'revision-id',
    revisionNumber: 3, title: 'Кухня' }, version: 2, updatedAt: '2026-12-03T08:00:00Z',
  projection: { views: [], materials: [] },
  draft: { title: 'Верхний блок', orderNumber: '24', sheets: [{ id: 'front', viewId: 'front', title: 'Спереди', marks: [], showAuto: true }] },
};

afterEach(() => vi.unstubAllGlobals());

it('передаёт точную редакцию источника и версию сохранения эскиза', async () => {
  const { createApprovalSketch, saveApprovalSketch } = await import('../../apps/web/src/approval-sketch-api.js');
  const fetch = vi.fn(async () => Response.json({ sketch }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const source = { kind: 'model' as const, projectId: 'project-id', revisionId: 'revision-id' };

  await expect(createApprovalSketch(source, signal)).resolves.toEqual(sketch);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/sketches',
    expect.objectContaining({ method: 'POST', signal, body: JSON.stringify(source) }));
  await expect(createApprovalSketch({ ...source, revisionId: 'different-revision' }, signal)).rejects.toMatchObject({ status: 409 });
  await expect(saveApprovalSketch(sketch.id, 1, sketch.draft, signal)).resolves.toEqual(sketch);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/sketches/sketch-id',
    expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ expectedVersion: 1, draft: sketch.draft }) }));
  await expect(saveApprovalSketch(sketch.id, 2, sketch.draft, signal)).rejects.toMatchObject({ status: 409 });
});

it('выгружает только PDF заданного эскиза, сохранённой версии и редакции', async () => {
  const { readApprovalSketchPdf } = await import('../../apps/web/src/approval-sketch-api.js');
  const fetch = vi.fn(async () => new Response('%PDF-test', { headers: {
    'Content-Type': 'application/pdf', 'X-Pero-Sketch-Id': sketch.id, 'X-Pero-Sketch-Version': '2', 'X-Pero-Revision-Id': 'revision-id',
  } }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const file = await readApprovalSketchPdf(sketch, ['front', 'top'], signal);
  expect(file.filename).toBe('sketch-v2.pdf');
  expect(await file.blob.text()).toBe('%PDF-test');
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/sketches/sketch-id/pdf?version=2&sheets=front%2Ctop',
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await readApprovalSketchPdf(sketch, undefined, signal);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/sketches/sketch-id/pdf?version=2', expect.objectContaining({ signal }));
  await expect(readApprovalSketchPdf({ ...sketch, version: 3 }, ['front'], signal)).rejects.toMatchObject({ status: 409 });
  const wrongRevision = { ...sketch, source: { ...sketch.source, kind: 'model' as const,
    projectId: 'project-id', revisionId: 'different', revisionNumber: 3, title: 'Кухня' } };
  await expect(readApprovalSketchPdf(wrongRevision, ['front'], signal)).rejects.toMatchObject({ status: 409 });
});

it('привязывает точку только внутри радиуса и не принимает вырожденный размер', async () => {
  const { pickSketchPoint, createSketchMark } = await import('../../apps/web/src/ApprovalSketchView.js');
  const view = { id: 'front' as const, title: 'Спереди', widthMm: 1000, heightMm: 650, paths: [],
    anchors: [[200, 125], [450, 470]] as [number, number][], autoDimensions: [] };
  expect(pickSketchPoint(view, [193.6, 125], 8)).toEqual([200, 125]);
  expect(pickSketchPoint(view, [166.46, 125], 8)).toEqual([166.5, 125]);
  expect(pickSketchPoint(view, [-30, 125], 35)).toBeUndefined();
  const fields = { from: [200, 125] as [number, number], to: [200, 470] as [number, number], offsetMm: 20, text: '' };
  expect(createSketchMark(view, 'horizontal', fields, 'dim')).toBeUndefined();
  expect(createSketchMark(view, 'vertical', fields, 'dim')).toEqual({ kind: 'dimension', id: 'dim', axis: 'vertical',
    from: fields.from, to: fields.to, offsetMm: 20 });
  expect(createSketchMark(view, 'callout', { ...fields, text: '  Стекло\nматовое  ' }, 'note')).toEqual({ kind: 'callout', id: 'note',
    from: fields.from, to: fields.to, text: 'Стекло\nматовое' });
});
