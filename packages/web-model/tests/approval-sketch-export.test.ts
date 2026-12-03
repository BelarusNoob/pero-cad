import { PDFDocument } from 'pdf-lib';
import { expect, it } from 'vitest';
import { renderApprovalSketchPdf, renderApprovalSketchSvg } from '../src/approval-sketch-export.js';
import type { ApprovalSketch, SketchView } from '../src/approval-sketch-types.js';

const front: SketchView = { id: 'front', title: 'Фронт', widthMm: 800, heightMm: 600, anchors: [[80, 100], [400, 160]],
  paths: [{ d: 'M80 100H400V160H80Z', fill: '#e5ddd2' }], autoDimensions: [
    { id: 'auto-width', kind: 'dimension', axis: 'horizontal', from: [80, 100], to: [400, 160], offsetMm: 20 },
  ] };
const top = { ...front, id: 'top' as const, title: 'План', paths: [{ d: 'M40 120H430V180H40Z', fill: '#d8d1c5' }] };
const sketch: ApprovalSketch = {
  id: 'sketch', title: 'Шкаф', version: 3, updatedAt: '2026-12-03T00:00:00Z',
  source: { kind: 'model', projectId: 'project', revisionId: 'revision', revisionNumber: 2, title: 'Контрольный шкаф' },
  projection: { views: [front, top], materials: [{ id: 'wood', name: 'Шпон', count: 2 }] },
  draft: { title: 'Шкаф', orderNumber: 'П-42', sheets: [
    { id: 'front', title: 'Лист фасада', viewId: 'front', showAuto: true, marks: [
      { id: 'note', kind: 'callout', from: [400, 160], to: [470, 200], text: 'Уточнить <ширину> & материал' },
      { id: 'manual-height', kind: 'dimension', axis: 'vertical', from: [80, 100], to: [400, 160], offsetMm: 25 },
    ] },
    { id: 'top', title: 'Лист плана', viewId: 'top', showAuto: false, marks: [] },
  ] },
};

it('рисует габариты, разность по выбранной оси и безопасный текст в физических координатах', () => {
  const svg = renderApprovalSketchSvg(front, sketch.draft.sheets[0]);
  expect(svg).toContain('viewBox="0 0 800 600"');
  expect(svg).toContain('M80 100H400V160H80Z');
  expect(svg).toContain('320 мм');
  expect(svg).toContain('60 мм');
  expect(svg).toContain('Уточнить &lt;ширину&gt; &amp; материал');
  expect(renderApprovalSketchSvg(top, sketch.draft.sheets[1])).not.toContain('320 мм');
});

it('собирает все или выбранные листы в альбомный A3', async () => {
  const all = await PDFDocument.load(await renderApprovalSketchPdf(sketch));
  expect(all.getTitle()).toBe('Шкаф');
  expect(all.getPageCount()).toBe(2);
  for (const page of all.getPages()) {
    expect(page.getWidth()).toBeCloseTo(1190.55, 1);
    expect(page.getHeight()).toBeCloseTo(841.89, 1);
  }
  const one = await PDFDocument.load(await renderApprovalSketchPdf(sketch, ['top']));
  expect(one.getPageCount()).toBe(1);
  await expect(renderApprovalSketchPdf(sketch, ['unknown'])).rejects.toThrow('Лист эскиза не найден.');
});
