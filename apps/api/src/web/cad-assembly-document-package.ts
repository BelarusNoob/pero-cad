import { createHash } from 'node:crypto';
import { zipSync, type Zippable } from 'fflate';
import { createAssemblyDocumentRenderer } from '../../../../packages/web-model/src/assembly-documents.js';
import type { AssemblyDocumentScope, AssemblyDocumentView, AssemblyPackageFormat } from '../../../../packages/web-model/src/assembly-document-types.js';
import { unresolvedFastenersNote, verifyB3dFastenerHoles } from '../../../../packages/web-model/src/b3d-fastener-coverage.js';
import { writeCsv } from '../../../../packages/web-model/src/csv.js';
import { DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf,
  renderDrawingsPdfVolumes } from '../../../../packages/web-model/src/drawing-formats.js';
import { createPartDrawing, listPanelDrawings } from '../../../../packages/web-model/src/part-drawing.js';
import { renderPartDrawingSvg } from '../../../../packages/web-model/src/part-drawing-svg.js';
import type { PanelDrawingView } from '../../../../packages/web-model/src/part-drawing-types.js';
import { calculateProductionSheet } from '../../../../packages/web-model/src/production-sheet.js';
import type { ProductionSheet } from '../../../../packages/web-model/src/production-sheet-types.js';
import type { Scene } from './types.js';
import { streamZip, type ZipMember } from './zip-stream.js';

type PackageInput = { scene: Scene; glb: Buffer; scope: AssemblyDocumentScope;
  revision: { id: string; number: number }; format: AssemblyPackageFormat };
type ArchiveEntry = { path: string; size: number; sha256: string };

const maxScopePanels = 72;
const maxAssemblyViews = 48;
const maxZipBytes = 72 * 1024 * 1024;
const maxZipFiles = 1_024;
const maxStreamBytes = 512 * 1024 * 1024;
const maxStreamFiles = 32_768;
const mainViews = ['face-a', 'face-b', 'machining'] as const;

function productionCsv(sheet: ProductionSheet) {
  const header = ['Номер', 'Деталь', 'Материал', 'Ширина (мм)', 'Высота (мм)', 'Толщина (мм)', 'Площадь (мм²)',
    'Площадь после сквозных операций (мм²)', 'Длина кромки (мм)', 'Сверления', 'Фрезеровки', 'Примечания'];
  const withEdgeCutLength = sheet.panels.some(row => row.edgeCutLengthMm !== undefined);
  if (withEdgeCutLength) header.push('Кромка для нарезки (мм)');
  const modelWarnings = sheet.unresolvedB3dFasteners
    ? [unresolvedFastenersNote(sheet.unresolvedB3dFasteners), verifyB3dFastenerHoles] : [];
  const lines = sheet.panels.map(row => [row.number, row.name, row.materialName, row.widthMm, row.heightMm, row.thicknessMm,
    row.areaMm2, row.finishedAreaMm2, row.edgeLengthMm, row.holeCount, row.millingCount, [...row.warnings, ...modelWarnings].join(' '),
    ...(withEdgeCutLength ? [row.edgeCutLengthMm] : [])]);
  return writeCsv([header, ...lines]);
}

function zipLimit(): never {
  throw new DrawingFormatLimit('Размер комплекта ZIP превышает 72 МиБ. Выберите модуль или группу.');
}

export function assemblyPackageUsesVolumes(scope: AssemblyDocumentScope, panelIds: ReadonlySet<string>) {
  return scope.views.length > maxAssemblyViews || scope.partIds.filter(id => panelIds.has(id)).length > maxScopePanels;
}

function prepareDocumentPackage({ scene, glb, scope, revision }: Omit<PackageInput, 'format'>) {
  if (!scope.views.length) throw new DrawingFormatUnavailable('Нет подтверждённых сборочных видов для комплекта.');
  const selectedIds = new Set(scope.partIds);
  const ordinals = new Map(scene.panels.map((panel, index) => [panel.id, index + 1]));
  const selected = scene.panels.filter(panel => selectedIds.has(panel.id));
  // Сохраняем номер детали из полной редакции и ограничиваем расчёты деталями области.
  const detailScene = { ...scene, panels: selected.map(panel => ({ ...panel,
    sourcePartNumber: panel.sourcePartNumber?.trim() || String(ordinals.get(panel.id)),
  })) };
  const parts = listPanelDrawings(detailScene);
  const title = `${scope.title} · Редакция ${revision.number}`;
  const renderer = createAssemblyDocumentRenderer(scene, glb);
  const assemblyView = (view: AssemblyDocumentView) => renderer.render(scope, view, revision);
  function partView(partId: string, view: PanelDrawingView, edge?: number) {
    const drawing = createPartDrawing(detailScene, partId, view, edge);
    return drawing && renderPartDrawingSvg(drawing, revision);
  }
  const sheet = calculateProductionSheet(detailScene);
  const manifest = { format: 'pero-cad-assembly-documents', version: 1,
    revisionId: revision.id, number: revision.number, scope: { key: scope.key, kind: scope.kind, title: scope.title },
    detailPanels: { included: parts.length, inScope: selected.length },
    productionSheet: { status: sheet.status, unavailableReason: sheet.unavailableReason,
      unresolvedB3dFasteners: sheet.unresolvedB3dFasteners },
  };
  const detailPath = (partId: string) => `parts/${String(ordinals.get(partId)).padStart(4, '0')}`;
  return { parts, title, assemblyView, partView, sheet, manifest, detailPath };
}

export async function buildAssemblyDocumentPackage(input: PackageInput): Promise<Buffer> {
  const { scene, scope, format } = input;
  if (assemblyPackageUsesVolumes(scope, new Set(scene.panels.map(part => part.id))))
    throw new DrawingFormatLimit('Для этого состава доступен ZIP с томами PDF.');
  const { parts, title, assemblyView, partView, sheet, manifest, detailPath } = prepareDocumentPackage(input);

  function* assemblyViews() {
    for (const view of scope.views) {
      const svg = assemblyView(view);
      if (!svg) throw new DrawingFormatUnavailable('Не хватает подтверждённой геометрии для сборочного вида.');
      yield svg;
    }
  }

  function requiredPartView(partId: string, view: PanelDrawingView, edge?: number) {
    const svg = partView(partId, view, edge);
    if (!svg) throw new DrawingFormatUnavailable('Не удалось собрать подтверждённый чертёж детали.');
    return svg;
  }

  function* printableViews() {
    yield* assemblyViews();
    for (const part of parts) for (const view of mainViews) yield requiredPartView(part.partId, view);
  }

  if (format === 'pdf') return renderDrawingsPdf(printableViews(), title);
  const zipFiles: Zippable = Object.create(null);
  const entries: ArchiveEntry[] = [];
  let retainedBytes = 0;
  function add(path: string, data: Buffer) {
    if (entries.length + 2 > maxZipFiles)
      throw new DrawingFormatLimit(`В комплект ZIP входит до ${maxZipFiles} файлов. Выберите модуль или группу.`);
    retainedBytes += data.length;
    if (retainedBytes > maxZipBytes) zipLimit();
    zipFiles[path] = [data, { level: /\.(svg|csv)$/u.test(path) ? 3 : 0 }];
    entries.push({ path, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  }

  const assemblySvgs: Buffer[] = [];
  for (const svg of assemblyViews()) {
    const data = Buffer.from(svg);
    assemblySvgs.push(data);
    const path = `assembly/${String(assemblySvgs.length).padStart(3, '0')}`;
    add(`${path}.svg`, data);
    add(`${path}.png`, await renderDrawingPng(svg));
  }
  function* archivedAssemblyViews() {
    for (const svg of assemblySvgs) yield svg.toString('utf8');
  }
  add('assembly/assembly.pdf', await renderDrawingsPdf(archivedAssemblyViews(), title));
  for (const part of parts) {
    const path = detailPath(part.partId);
    for (const view of mainViews) add(`${path}/${view}.svg`, Buffer.from(requiredPartView(part.partId, view)));
    for (const edge of part.edges) add(`${path}/edge-${String(edge.index + 1).padStart(3, '0')}.svg`,
      Buffer.from(requiredPartView(part.partId, 'edge', edge.index)));
  }
  add('production-sheet.csv', Buffer.from(productionCsv(sheet)));
  const manifestBytes = Buffer.from(JSON.stringify({ ...manifest, files: entries }, null, 2) + '\n');
  if (retainedBytes + manifestBytes.length > maxZipBytes) zipLimit();
  zipFiles['manifest.json'] = [manifestBytes, { level: 3 }];
  const zip = zipSync(zipFiles);
  if (zip.length > maxZipBytes) zipLimit();
  return Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
}

export function streamAssemblyDocumentPackage(input: Omit<PackageInput, 'format'>, assertCurrent: () => Promise<void>) {
  const { parts, title, assemblyView, partView, sheet, manifest, detailPath } = prepareDocumentPackage(input);
  const { scope } = input;
  const files: ArchiveEntry[] = [];
  const omitted: { path: string; reason: string }[] = [];
  const pdfVolumes: { path: string; startPage: number; endPage: number }[] = [];

  function document(path: string, data: Buffer, deflate = false): ZipMember {
    files.push({ path, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    return { path, data, deflate };
  }

  function* printableViews() {
    for (const view of scope.views) {
      const svg = assemblyView(view);
      if (svg) yield svg;
    }
    for (const part of parts) for (const view of mainViews) {
      const svg = partView(part.partId, view);
      if (svg) yield svg;
    }
  }

  async function* entries() {
    let printable = 0;
    for (const [index, view] of scope.views.entries()) {
      const path = `assembly/${String(index + 1).padStart(3, '0')}`;
      const svg = assemblyView(view);
      if (!svg) {
        omitted.push({ path: `${path}.svg`, reason: 'Геометрия сборочного вида требует сверки.' });
        omitted.push({ path: `${path}.png`, reason: 'Геометрия сборочного вида требует сверки.' });
        continue;
      }
      yield document(`${path}.svg`, Buffer.from(svg), true);
      printable++;
      try { yield document(`${path}.png`, await renderDrawingPng(svg)); }
      catch (failure) {
        if (!(failure instanceof DrawingFormatLimit) && !(failure instanceof DrawingFormatUnavailable)) throw failure;
        omitted.push({ path: `${path}.png`, reason: failure.message });
      }
    }
    for (const part of parts) {
      const path = detailPath(part.partId);
      for (const view of mainViews) {
        const svg = partView(part.partId, view);
        if (svg) { yield document(`${path}/${view}.svg`, Buffer.from(svg), true); printable++; }
        else omitted.push({ path: `${path}/${view}.svg`, reason: 'Геометрия детали требует сверки.' });
      }
      for (const edge of part.edges) {
        const filename = `${path}/edge-${String(edge.index + 1).padStart(3, '0')}.svg`;
        const svg = partView(part.partId, 'edge', edge.index);
        if (svg) yield document(filename, Buffer.from(svg), true);
        else omitted.push({ path: filename, reason: 'Геометрия торца требует сверки.' });
      }
    }
    yield document('production-sheet.csv', Buffer.from(productionCsv(sheet)), true);
    if (printable) for await (const { bytes, startPage, endPage } of renderDrawingsPdfVolumes(printableViews(), title)) {
      const path = `pdf/volume-${String(pdfVolumes.length + 1).padStart(3, '0')}.pdf`;
      pdfVolumes.push({ path, startPage, endPage });
      yield document(path, bytes);
    }
    yield { path: 'manifest.json', data: Buffer.from(JSON.stringify({ ...manifest, files, pdfVolumes, omitted }, null, 2) + '\n'), deflate: true };
  }

  return streamZip(entries(), { maxBytes: maxStreamBytes, maxEntries: maxStreamFiles, assertCurrent });
}
