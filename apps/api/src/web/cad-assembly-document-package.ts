import { createHash } from 'node:crypto';
import { zipSync, type Zippable } from 'fflate';
import { renderAssemblyViewSvg } from '../../../../packages/web-model/src/assembly-documents.js';
import type { AssemblyDocumentScope, AssemblyPackageFormat } from '../../../../packages/web-model/src/assembly-document-types.js';
import { unresolvedFastenersNote, verifyB3dFastenerHoles } from '../../../../packages/web-model/src/b3d-fastener-coverage.js';
import { DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf } from '../../../../packages/web-model/src/drawing-formats.js';
import { createPartDrawing, listPanelDrawings } from '../../../../packages/web-model/src/part-drawing.js';
import { renderPartDrawingSvg } from '../../../../packages/web-model/src/part-drawing-svg.js';
import type { PanelDrawingView } from '../../../../packages/web-model/src/part-drawing-types.js';
import { calculateProductionSheet } from '../../../../packages/web-model/src/production-sheet.js';
import type { ProductionSheet } from '../../../../packages/web-model/src/production-sheet-types.js';
import type { Scene } from './types.js';

type PackageInput = { scene: Scene; glb: Buffer; scope: AssemblyDocumentScope;
  revision: { id: string; number: number }; format: AssemblyPackageFormat };
type ArchiveEntry = { path: string; size: number; sha256: string };

const maxScopePanels = 72;
const maxAssemblyViews = 48;
const maxZipBytes = 72 * 1024 * 1024;
const maxZipFiles = 1_024;
const mainViews = ['face-a', 'face-b', 'machining'] as const;

function csvCell(value: string | number | undefined) {
  if (typeof value !== 'string') return value === undefined ? '' : String(value);
  const safe = /^\s*[=+\-@]/u.test(value) ? "'" + value : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

function productionCsv(sheet: ProductionSheet) {
  const header = ['Номер', 'Деталь', 'Материал', 'Ширина (мм)', 'Высота (мм)', 'Толщина (мм)', 'Площадь (мм²)',
    'Площадь после сквозных операций (мм²)', 'Длина кромки (мм)', 'Сверления', 'Фрезеровки', 'Примечания'];
  const modelWarnings = sheet.unresolvedB3dFasteners
    ? [unresolvedFastenersNote(sheet.unresolvedB3dFasteners), verifyB3dFastenerHoles] : [];
  const lines = sheet.panels.map(row => [row.number, row.name, row.materialName, row.widthMm, row.heightMm, row.thicknessMm,
    row.areaMm2, row.finishedAreaMm2, row.edgeLengthMm, row.holeCount, row.millingCount, [...row.warnings, ...modelWarnings].join(' ')]);
  return '\uFEFF' + [header, ...lines].map(row => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

function zipLimit(): never {
  throw new DrawingFormatLimit('Размер комплекта ZIP превышает 72 МиБ. Выберите модуль или группу.');
}

export async function buildAssemblyDocumentPackage(input: PackageInput): Promise<Buffer> {
  const { scene, glb, scope, revision, format } = input;
  if (!scope.views.length) throw new DrawingFormatUnavailable('Нет подтверждённых сборочных видов для комплекта.');
  if (scope.views.length > maxAssemblyViews)
    throw new DrawingFormatLimit(`В комплект входит до ${maxAssemblyViews} сборочных видов. Выберите модуль или группу.`);
  const selectedIds = new Set(scope.partIds);
  const ordinals = new Map(scene.panels.map((panel, index) => [panel.id, index + 1]));
  const selected = scene.panels.filter(panel => selectedIds.has(panel.id));
  if (selected.length > maxScopePanels)
    throw new DrawingFormatLimit(`В комплект входит до ${maxScopePanels} панелей. Выберите модуль или группу.`);
  // Сохраняем номер детали из полной редакции и ограничиваем расчёты деталями области.
  const detailScene = { ...scene, panels: selected.map(panel => ({ ...panel,
    sourcePartNumber: panel.sourcePartNumber?.trim() || String(ordinals.get(panel.id)),
  })) };
  const parts = listPanelDrawings(detailScene);
  const title = `${scope.title} · Редакция ${revision.number}`;

  function* assemblyViews() {
    for (const view of scope.views) {
      const svg = renderAssemblyViewSvg(scene, glb, scope, view, revision);
      if (!svg) throw new DrawingFormatUnavailable('Не хватает подтверждённой геометрии для сборочного вида.');
      yield svg;
    }
  }

  function partView(partId: string, view: PanelDrawingView, edge?: number) {
    const drawing = createPartDrawing(detailScene, partId, view, edge);
    if (!drawing) throw new DrawingFormatUnavailable('Не удалось собрать подтверждённый чертёж детали.');
    return renderPartDrawingSvg(drawing, revision);
  }

  function* printableViews() {
    yield* assemblyViews();
    for (const part of parts) for (const view of mainViews) yield partView(part.partId, view);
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
    const path = `parts/${String(ordinals.get(part.partId)).padStart(4, '0')}`;
    for (const view of mainViews) add(`${path}/${view}.svg`, Buffer.from(partView(part.partId, view)));
    for (const edge of part.edges) add(`${path}/edge-${String(edge.index + 1).padStart(3, '0')}.svg`,
      Buffer.from(partView(part.partId, 'edge', edge.index)));
  }
  const sheet = calculateProductionSheet(detailScene);
  add('production-sheet.csv', Buffer.from(productionCsv(sheet)));
  const manifest = Buffer.from(JSON.stringify({ format: 'pero-cad-assembly-documents', version: 1,
    revisionId: revision.id, number: revision.number, scope: { key: scope.key, kind: scope.kind, title: scope.title },
    detailPanels: { included: parts.length, inScope: selected.length },
    productionSheet: { status: sheet.status, unavailableReason: sheet.unavailableReason,
      unresolvedB3dFasteners: sheet.unresolvedB3dFasteners }, files: entries,
  }, null, 2) + '\n');
  if (retainedBytes + manifest.length > maxZipBytes) zipLimit();
  zipFiles['manifest.json'] = [manifest, { level: 3 }];
  const zip = zipSync(zipFiles);
  if (zip.length > maxZipBytes) zipLimit();
  return Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
}
