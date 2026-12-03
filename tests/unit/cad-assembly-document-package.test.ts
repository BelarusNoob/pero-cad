import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { assemblyPackageUsesVolumes, buildAssemblyDocumentPackage,
  streamAssemblyDocumentPackage } from '../../apps/api/src/web/cad-assembly-document-package.js';
import { createAssemblyDocumentPlan } from '../../packages/web-model/src/assembly-documents.js';
import { DrawingFormatUnavailable } from '../../packages/web-model/src/drawing-formats.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { materialOptions, type Scene, type ScenePanel } from '../../packages/web-model/src/spec.js';

const revision = { id: '4979f03e-d45d-42e5-a5d7-1add081494f0', number: 12 };
const panel = (id: string, moduleId: string, name: string, x: number): ScenePanel => ({
  id, moduleId, name, materialId: 'board-oak', role: 'shelf', plane: 'xy',
  min: [x, 0, 0], max: [x + 600, 400, 18], edges: [], holes: [{ face: 'min', center: [100, 100], diameter: 8, depth: 10 }],
});
const scene: Scene = { name: 'Шкаф «Перо»', units: 'mm', modules: [{ id: 'case-a', name: 'Первое изделие' },
  { id: 'case-b', name: 'Другое изделие' }], materials: materialOptions(), bounds: { min: [0, 0, 0], max: [1400, 400, 18] },
  panels: [panel('other/shelf', 'case-b', 'Вне выбранной зоны', 800), panel('case/shelf', 'case-a', '=Полка "Перо"', 0)],
};
const scope = createAssemblyDocumentPlan(scene).scopes.find(item => item.key === 'module:case-a')!;
const scenario = () => ({ scene, glb: makeGlb(scene), scope, revision });

describe('производственный комплект редакции', () => {
  it('пишет сборочные форматы, подтверждённые чертежи детали и ведомость с проверяемыми хешами', async () => {
    const files = unzipSync(await buildAssemblyDocumentPackage({ ...scenario(), format: 'zip' }));
    const paths = Object.keys(files).sort();
    expect(paths).toEqual([
      'assembly/001.png', 'assembly/001.svg', 'assembly/assembly.pdf', 'manifest.json',
      'parts/0002/edge-001.svg', 'parts/0002/edge-002.svg', 'parts/0002/edge-003.svg', 'parts/0002/edge-004.svg',
      'parts/0002/face-a.svg', 'parts/0002/face-b.svg', 'parts/0002/machining.svg', 'production-sheet.csv',
    ]);
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
    expect(manifest).toMatchObject({ format: 'pero-cad-assembly-documents', version: 1,
      revisionId: revision.id, number: 12, scope: { key: scope.key, kind: scope.kind, title: scope.title } });
    expect(manifest.files).toHaveLength(paths.length - 1);
    expect(manifest.files.map(({ path }: { path: string }) => path).sort()).toEqual(paths.filter(path => path !== 'manifest.json'));
    for (const { path, sha256, size } of manifest.files) {
      expect(createHash('sha256').update(files[path]).digest('hex')).toBe(sha256);
      expect(files[path].length).toBe(size);
      expect(size).toBeGreaterThan(0);
    }
    const csv = Buffer.from(files['production-sheet.csv']).toString('utf8');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=Полка ""Перо"""');
    expect(csv.split('\r\n', 1)[0].split(';').at(-1)).toBe('"Примечания"');
    expect(csv).not.toMatch(/Вне выбранной зоны|Цена|BYN/u);
    expect(Buffer.from(files['assembly/001.png']).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect((await PDFDocument.load(files['assembly/assembly.pdf'])).getPageCount()).toBe(1);
  });

  it('пишет длину нарезки кромки отдельно от контура и оставляет неизвестную ячейку пустой', async () => {
    const edge = (segmentIndex: number) => ({ contourIndex: 0, segmentIndex, materialId: 'edge-oak', thickness: 1, width: 22 });
    const panelWithCut = { ...panel('known', 'case-a', 'Подтверждённая кромка', 0), max: [400, 250, 18],
      openCutList: { allowanceMm: [5, 0, 0], edgeDecrementMm: [1, 1], grained: true },
      edges: [0, 1].map(segmentIndex => ({ ...edge(segmentIndex), cutLengthIncreaseMm: 2 })) } satisfies ScenePanel;
    const legacy = { ...panel('legacy', 'case-a', 'Прежняя редакция', 800), edges: [edge(0)] };
    const model = { ...scene, panels: [panelWithCut, legacy] };
    const [product] = createAssemblyDocumentPlan(model).scopes;
    const files = unzipSync(await buildAssemblyDocumentPackage({ scene: model, glb: makeGlb(model), scope: product, revision, format: 'zip' }));
    const [header, known, unconfirmed] = Buffer.from(files['production-sheet.csv']).toString('utf8').split('\r\n');
    expect(header.split(';').at(-1)).toBe('"Кромка для нарезки (мм)"');
    expect(known.split(';')[8]).toBe('650');
    expect(known.split(';').at(-1)).toBe('654');
    expect(unconfirmed.split(';').at(-1)).toBe('');
  });

  it('выдаёт сборку и основные виды без отдельных страниц торцов в сводном PDF', async () => {
    const pdf = await PDFDocument.load(await buildAssemblyDocumentPackage({ ...scenario(), format: 'pdf' }));
    expect(pdf.getPageCount()).toBe(4);
  });

  it('фиксирует неполный состав изделия в ZIP и сохраняет контур без неподтверждённой чистой площади', async () => {
    const files = unzipSync(await buildAssemblyDocumentPackage({
      ...scenario(), scene: { ...scene, unresolvedB3dFasteners: 10 }, format: 'zip',
    }));
    const decoder = new TextDecoder();
    const manifest = JSON.parse(decoder.decode(files['manifest.json']));
    expect(manifest.productionSheet).toMatchObject({ status: 'partial', unresolvedB3dFasteners: 10 });
    expect(decoder.decode(files['assembly/001.svg'])).toContain('Крепёж всего изделия без подтверждённой геометрии — 10 экз.');
    const check = 'Сверьте отверстия под крепёж с исходным B3D.';
    expect(decoder.decode(files['parts/0002/machining.svg'])).toContain(check);
    const csv = decoder.decode(files['production-sheet.csv']);
    expect(csv).toContain(';600;400;18;240000;;0;1;0;');
    expect(csv).toContain(check);
  });

  it('не возвращает комплект без подтверждённой геометрии сборочного вида', async () => {
    await expect(buildAssemblyDocumentPackage({ ...scenario(), glb: Buffer.alloc(0), format: 'pdf' }))
      .rejects.toBeInstanceOf(DrawingFormatUnavailable);
  });

  it('передаёт весь крупный комплект с томами PDF и проверяемым манифестом', async () => {
    const panels = Array.from({ length: 75 }, (_, index) => panel(`part-${index}`, 'case-a', `Панель ${index + 1}`, index * 700));
    const large: Scene = { ...scene, modules: [scene.modules[0]], panels, bounds: { min: [0, 0, 0], max: [52_400, 400, 18] } };
    const [product] = createAssemblyDocumentPlan(large).scopes;
    const assertCurrent = async () => {};
    expect(assemblyPackageUsesVolumes(product, new Set(panels.map(part => part.id)))).toBe(true);
    const archive = streamAssemblyDocumentPackage({ scene: large, glb: makeGlb(large), scope: product, revision }, assertCurrent);
    const files = unzipSync(await buffer(archive));
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
    expect(manifest.detailPanels).toEqual({ included: 75, inScope: 75 });
    expect(manifest.omitted).toEqual([]);
    expect(manifest.pdfVolumes).toEqual([
      { path: 'pdf/volume-001.pdf', startPage: 1, endPage: 224 },
      { path: 'pdf/volume-002.pdf', startPage: 225, endPage: 226 },
    ]);
    for (const { path, startPage, endPage } of manifest.pdfVolumes) {
      expect((await PDFDocument.load(files[path])).getPageCount()).toBe(endPage - startPage + 1);
    }
    expect(files['parts/0075/edge-004.svg']).toBeDefined();
    expect(manifest.files).toHaveLength(Object.keys(files).length - 1);
    for (const { path, sha256, size } of manifest.files) {
      expect(createHash('sha256').update(files[path]).digest('hex')).toBe(sha256);
      expect(files[path]).toHaveLength(size);
    }
  }, 120_000);
});
