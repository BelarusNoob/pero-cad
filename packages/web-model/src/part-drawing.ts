import { unresolvedFastenersNote, verifyB3dFastenerHoles } from './b3d-fastener-coverage.js';
import { area, axes, distance, endpoint, rectangle, sample, segmentLength, transformPath } from './contours.js';
import { validateMilling } from './milling.js';
import type { DrawingOperation, DrawingSegment, PanelDrawing, PanelDrawingEntry, PanelDrawingView } from './part-drawing-types.js';
import { confirmedEdgeCuttingAllowanceMm } from './production-sheet.js';
import { validatePanelHoles } from './scene-edits-panel.js';
import type { Edge, Hole, Milling, Scene, ScenePanel, Segment, Vec2, Vec3 } from './spec.js';

type DrawingPath = PanelDrawing['paths'][number];
type Straight = Extract<Segment, { type: 'line' }>;
type PanelGeometry = { entry: PanelDrawingEntry; contours: Segment[][] };
type DrawingHole = { operation: DrawingOperation & { diameterMm: number; through: boolean }; center: Vec2 };
type DrawingMilling = {
  operation: DrawingOperation;
  trajectory: Segment[];
  edgePaths: Segment[][];
  oppositeProjectionUncertain: boolean;
};

const tolerance = .01;
const depthRoundoff = 1e-8;
const maxCoordinateMm = 2_000_000;
const maxContourSegments = 4096;
const maxContours = 64;
const maxHoles = 1024;
const maxMilling = 24;
const maxSamplePoints = 25_000;
const maxGeometryChecks = 4_000_000;
const views = new Set<PanelDrawingView>(['face-a', 'face-b', 'edge', 'machining']);
const segmentPlural = new Intl.PluralRules('ru-BY');
const edgeLengthFormat = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 2 });
const segmentWords: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'сегмент', few: 'сегмента' };

function panelSize(panel: ScenePanel): Vec3 {
  if (panel.bend) return [
    panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180,
    panel.max[1] - panel.min[1],
    panel.bend.thickness,
  ];
  if (panel.frame) return [panel.frame.width, panel.frame.height, panel.frame.thickness];
  const [u, v, t] = axes[panel.plane];
  return [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v], panel.max[t] - panel.min[t]];
}

function validPoint(point: Vec2): boolean {
  return Array.isArray(point) && point.length === 2 &&
    point.every(value => Number.isFinite(value) && Math.abs(value) <= maxCoordinateMm);
}

function validSegment(segment: Segment): boolean {
  if (segment.type === 'circle') return validPoint(segment.center) &&
    Number.isFinite(segment.radius) && segment.radius > 0 && segment.radius <= maxCoordinateMm;
  if (!validPoint(segment.start) || !validPoint(segment.end)) return false;
  if (segment.type === 'arc') {
    if (!validPoint(segment.center)) return false;
    const radius = distance(segment.start, segment.center);
    if (!radius || Math.abs(radius - distance(segment.end, segment.center)) > .05) return false;
  }
  return segmentLength(segment) > 0;
}

function panelGeometry(panel: ScenePanel, index: number, materialName: string | undefined): PanelGeometry | undefined {
  if (panel.moduleId === 'room-context' || panel.role === 'room-wall' || panel.role === 'room-floor') return undefined;
  const sizeMm = panelSize(panel);
  if (sizeMm.some(value => !Number.isFinite(value) || value <= 0 || value > maxCoordinateMm)) return undefined;
  const contours = panel.contours ?? [rectangle(sizeMm[0], sizeMm[1])];
  if (!contours.length || contours.length > maxContours ||
    contours.reduce((sum, loop) => sum + loop.length, 0) > maxContourSegments) return undefined;
  if (contours.some(loop => !loop.length || loop.some((segment, i) => !validSegment(segment) ||
      distance(endpoint(segment, true), endpoint(loop[(i + 1) % loop.length], false)) > tolerance) ||
    !Math.abs(area(loop)))) return undefined;
  const edges = panel.bend ? [] : contours[0].flatMap((segment, index) =>
    segment.type === 'line' ? [{ index, lengthMm: segmentLength(segment) }] : []);
  return { contours, entry: {
    partId: panel.id, number: panel.sourcePartNumber?.trim() || String(index + 1), name: panel.name,
    materialName: materialName ?? 'Материал не указан', sizeMm, bent: Boolean(panel.bend), edges,
  } };
}

export function listPanelDrawings(scene: Scene): PanelDrawingEntry[] {
  const names = new Map(scene.materials.map(material => [material.id, material.name]));
  return scene.panels.flatMap((panel, index) => {
    const geometry = panelGeometry(panel, index, names.get(panel.materialId));
    return geometry ? [geometry.entry] : [];
  });
}

function edgeTreatmentLabels({ allowanceMm, overhangMm }: Pick<Edge, 'allowanceMm' | 'overhangMm'>): string[] {
  return ([['Припуск', allowanceMm], ['Свес', overhangMm]] as const).flatMap(([label, mm]) =>
    mm !== undefined && Number.isFinite(mm) && mm > 0 ? [`${label} ${String(mm).replace('.', ',')} мм`] : []);
}

function openCutListBandNotes(scene: Scene, bands: readonly Edge[], edge: PanelDrawingEntry['edges'][number]): string[] {
  if (bands.length !== 1) return [];
  const [band] = bands;
  const material = scene.materials.find(candidate => candidate.id === band.materialId);
  const name = material?.name.trim();
  if (material?.kind !== 'edge' || !name || ![band.thickness, band.width].every(size => Number.isFinite(size) && size > 0)) return [];
  const mm = (value: number) => value > 0 && value < .005 ? 'менее 0,01 мм' : edgeLengthFormat.format(value) + ' мм';
  const details = ['Кромка «' + name + '»', 'Толщина ' + mm(band.thickness), 'Ширина полосы ' + mm(band.width)];
  const lengths = ['Длина по контуру ' + mm(edge.lengthMm)];
  const increase = confirmedEdgeCuttingAllowanceMm(band.cutLengthIncreaseMm);
  if (increase !== undefined) {
    lengths.push('Длина для нарезки ' + mm(edge.lengthMm + increase), 'Продольный припуск ' + mm(increase));
  }
  return [details.join(' · ') + '.', lengths.join(' · ') + '.'];
}

function cutNotes(edges: Edge[], contours: Segment[][]): string[] {
  const cuts = new Map<number, Edge[]>();
  for (const edge of edges) {
    const { cutIndex, contourIndex, segmentIndex } = edge;
    if (cutIndex === undefined || !Number.isSafeInteger(cutIndex) || cutIndex < 0 || !contours[contourIndex]?.[segmentIndex]) continue;
    const group = cuts.get(cutIndex);
    if (group) group.push(edge);
    else cuts.set(cutIndex, [edge]);
  }
  return [...cuts].map(([cutIndex, group]) => {
    const count = new Set(group.map(edge => `${edge.contourIndex}/${edge.segmentIndex}`)).size;
    const { allowanceMm, overhangMm } = group[0];
    const details = edgeTreatmentLabels({
      allowanceMm: group.every(edge => edge.allowanceMm === allowanceMm) ? allowanceMm : undefined,
      overhangMm: group.every(edge => edge.overhangMm === overhangMm) ? overhangMm : undefined,
    });
    const segmentWord = segmentWords[segmentPlural.select(count)] ?? 'сегментов';
    return [`Отрез B3D с индексом ${cutIndex}`, `${count} ${segmentWord} контура`, ...details].join(' · ') + '.';
  });
}

function drawingSegments(segments: Segment[], mirrorWidth?: number): DrawingSegment[] {
  const project = ([u, v]: Vec2): Vec2 => [mirrorWidth === undefined ? u : mirrorWidth - u, v];
  return segments.map(segment => {
    if (segment.type === 'circle') return { ...segment, center: project(segment.center) };
    const start = project(segment.start), end = project(segment.end);
    if (segment.type === 'line') return { ...segment, start, end };
    const center = project(segment.center);
    if (distance(start, end) === 0) return { type: 'circle', center, radius: distance(start, center) };
    return { ...segment, start, end, center, clockwise: mirrorWidth === undefined ? segment.clockwise : !segment.clockwise };
  });
}

function sampleCount(paths: Segment[][]): number {
  let total = 0;
  for (const path of paths) for (const segment of path) {
    total += segment.type === 'line' ? 1 : sample([segment]).length;
    if (total > maxSamplePoints) return Infinity;
  }
  return total;
}

function drawingHoles(
  holes: Hole[], contours: Segment[][], thickness: number, notes: string[],
): DrawingHole[] {
  if (holes.length > maxHoles || holes.some(hole => (hole.face !== 'min' && hole.face !== 'max') ||
    !validPoint(hole.center) || !Number.isFinite(hole.diameter) || hole.diameter <= 0 ||
    !Number.isFinite(hole.depth) || hole.depth <= 0 || hole.depth > thickness + .001)) {
    notes.push('Параметры сверления требуют сверки с моделью.');
    return [];
  }
  try {
    validatePanelHoles(holes, contours, thickness, reason => { throw new Error(reason); });
  } catch {
    notes.push('Положение отверстий относительно контура требует сверки с моделью.');
    return [];
  }
  return holes.map((hole, index) => ({
    center: hole.center, operation: {
      number: index + 1, kind: 'hole', face: hole.face === 'min' ? 'A' : 'B',
      diameterMm: hole.diameter, depthMm: Math.min(hole.depth, thickness), through: hole.depth >= thickness - depthRoundoff,
    },
  }));
}

function intersectProfile(profile: Vec2[], at: number): number[] {
  const depths: number[] = [];
  for (const [i, a] of profile.entries()) {
    const b = profile[(i + 1) % profile.length];
    if ((a[0] <= at && at < b[0]) || (b[0] <= at && at < a[0])) {
      const fraction = (at - a[0]) / (b[0] - a[0]);
      depths.push(a[1] + fraction * (b[1] - a[1]));
    }
  }
  return depths.sort((a, b) => a - b);
}

function hasThroughOpening(profile: Vec2[], thickness: number): boolean {
  // Отрицательное направление глубины выбирает предельное сечение изнутри плиты.
  // У поперечного ребра на выходе есть ширина, у касания вершиной она равна нулю.
  const acrossDepth = profile.map(([offset, depth]): Vec2 =>
    [Math.abs(depth - thickness) <= depthRoundoff ? -thickness : -depth, offset]);
  const offsets = intersectProfile(acrossDepth, -thickness);
  if (offsets.length % 2) return false;
  for (let i = 0; i < offsets.length; i += 2) {
    if (offsets[i + 1] - offsets[i] > depthRoundoff) return true;
  }
  return false;
}

function edgeSection(cut: Milling, edge: Straight, thickness: number): Segment[][] {
  const path = cut.path[0];
  if (cut.path.length !== 1 || path.type !== 'line') return [];
  const dx = path.end[0] - path.start[0], dy = path.end[1] - path.start[1];
  const toolLength = segmentLength(path), edgeLength = segmentLength(edge);
  const lateral = ([u, v]: Vec2) => (dx * (v - path.start[1]) - dy * (u - path.start[0])) / toolLength;
  const offset = lateral(edge.start);
  if (Math.abs(offset - lateral(edge.end)) > depthRoundoff) return [];
  const along = ([u, v]: Vec2) =>
    ((u - edge.start[0]) * (edge.end[0] - edge.start[0]) + (v - edge.start[1]) * (edge.end[1] - edge.start[1])) / edgeLength;
  const from = Math.min(along(path.start), along(path.end)), to = Math.max(along(path.start), along(path.end));
  if (from < -tolerance || to > edgeLength + tolerance) return [];
  const left = Math.max(0, from), width = Math.min(edgeLength, to) - left;
  if (width <= 0) return [];
  const depths = intersectProfile(cut.profile, offset);
  if (depths.length % 2) return [];
  const sections: Segment[][] = [];
  for (let i = 0; i < depths.length; i += 2) {
    const low = Math.max(0, depths[i]), high = Math.min(thickness, depths[i + 1]);
    if (high - low <= depthRoundoff) continue;
    const lowerFace = cut.face === 'min' ? low : thickness - high;
    sections.push(transformPath(rectangle(width, high - low), ([u, t]) => [u + left, t + lowerFace]));
  }
  return sections;
}

function drawingMilling(
  panel: ScenePanel, geometry: PanelGeometry, holes: Hole[], contourPoints: number, notes: string[],
): DrawingMilling[] {
  const operations = panel.milling ?? [];
  const thickness = geometry.entry.sizeMm[2];
  if (operations.length > maxMilling) {
    notes.push('Число фрезеровок превышает предел одного чертежа.');
    return [];
  }
  const result: DrawingMilling[] = [];
  let remaining = maxGeometryChecks, unresolved = 0, unverifiedEdges = 0;
  for (const [index, cut] of operations.entries()) {
    const valid = (cut.face === 'min' || cut.face === 'max') && cut.path.length > 0 && cut.path.length <= 120 &&
      (cut.boundary === undefined || cut.boundary === 'edge-open') && cut.path.every(validSegment) &&
      cut.profile.length >= 3 && cut.profile.length <= 32 && cut.profile.every(validPoint);
    if (!valid) { unresolved++; continue; }
    // Учитываем стоимость развёртки обеих границ траектории, как при импорте B3D.
    const work = 6 * (sampleCount([cut.path]) + 1) * (contourPoints + holes.length) + cut.profile.length ** 2;
    if (work > remaining) { unresolved++; continue; }
    remaining -= work;
    let edgeIndex: number | undefined;
    try {
      [edgeIndex] = validateMilling([cut], geometry.contours, thickness, holes, panel.name);
    } catch { unresolved++; continue; }
    const edge = edgeIndex === undefined ? undefined : geometry.contours[0][edgeIndex];
    const edgePaths = !panel.bend && edge?.type === 'line' ? edgeSection(cut, edge, thickness) : [];
    if (!panel.bend && edgeIndex !== undefined && !edgePaths.length) unverifiedEdges++;
    const depth = Math.max(...cut.profile.map(([, depth]) => depth));
    const reachesOppositeFace = depth >= thickness - depthRoundoff;
    const through = reachesOppositeFace && hasThroughOpening(cut.profile, thickness);
    result.push({
      operation: {
        number: holes.length + index + 1, kind: 'milling', face: cut.face === 'min' ? 'A' : 'B',
        depthMm: Math.min(thickness, depth),
        profile: cut.profile.map(([offset, depth]) => [offset, depth]),
        ...(edgePaths.length && { edgeIndex }),
        ...(through && { through: true }),
      },
      trajectory: cut.path, edgePaths, oppositeProjectionUncertain: reachesOppositeFace && !through,
    });
  }
  if (unresolved) notes.push(`Фрезеровки, требующие сверки с моделью (${unresolved}).`);
  if (unverifiedEdges) notes.push(`Выходы фрезеровок на торцы, требующие сверки (${unverifiedEdges}).`);
  return result;
}

export function createPartDrawing(
  scene: Scene, partId: string, view: PanelDrawingView, edgeIndex?: number,
): PanelDrawing | undefined {
  if (!views.has(view)) return undefined;
  const index = scene.panels.findIndex(panel => panel.id === partId);
  if (index < 0) return undefined;
  const panel = scene.panels[index];
  const geometry = panelGeometry(panel, index, scene.materials.find(material => material.id === panel.materialId)?.name);
  if (!geometry) return undefined;
  const { entry, contours } = geometry;
  const [widthMm, heightMm, thickness] = entry.sizeMm;
  const edge = view === 'edge' ? entry.edges.find(edge => edge.index === (edgeIndex ?? entry.edges[0]?.index)) : undefined;
  if (view === 'edge' && !edge) return undefined;
  const notes = (scene.importWarnings ?? []).filter(warning => warning.partId === partId).map(warning =>
    warning.code === 'UNSUPPORTED_B3D_MACHINING'
      ? `Операции обработки, требующие сверки с исходным B3D (${warning.count}).`
      : `Записи кромки, требующие сверки с исходным B3D (${warning.count}).`);
  if (scene.unresolvedB3dFasteners) notes.push(unresolvedFastenersNote(scene.unresolvedB3dFasteners), verifyB3dFastenerHoles);
  if (entry.bent) notes.push('Показана наружная развёртка гнутой панели.');
  const holes = panel.holes ?? [];
  const contourPoints = holes.length || panel.milling?.length ? sampleCount(contours) : 0;
  const canCheckDrillings = contourPoints * holes.length <= maxGeometryChecks || !holes.length;
  if (!canCheckDrillings) notes.push('Геометрия сверления превышает предел проверки одного чертежа.');
  const drillings = canCheckDrillings ? drawingHoles(holes, contours, thickness, notes) : [];
  const mills = drawingMilling(panel, geometry, holes, contourPoints, notes);
  const bands = panel.edges ?? [];
  if (edge) {
    const selectedBands = bands.filter(band => band.contourIndex === 0 && band.segmentIndex === edge.index);
    const details = selectedBands.length ? edgeTreatmentLabels(selectedBands[0]) : [];
    if (details.length) notes.push(`${details.join(' · ')}.`);
    if (panel.openCutList) notes.push(...openCutListBandNotes(scene, selectedBands, edge));
    const visible = mills.filter(mill => mill.operation.edgeIndex === edge.index);
    const paths: DrawingPath[] = [{ kind: 'outline', segments: rectangle(edge.lengthMm, thickness) }];
    for (const mill of visible) for (const section of mill.edgePaths) {
      paths.push({ kind: 'milling', operation: mill.operation.number, segments: section });
    }
    return {
      entry, view, title: `Торец ${edge.index + 1}`, widthMm: edge.lengthMm, heightMm: thickness,
      paths, holes: [], operations: visible.map(mill => mill.operation), notes,
    };
  }
  const face = view === 'face-a' ? 'A' : view === 'face-b' ? 'B' : undefined;
  if (face) notes.push(...cutNotes(bands, contours));
  const mirrorWidth = face === 'B' ? widthMm : undefined;
  const visibleHoles = drillings.filter(({ operation }) => !face || operation.face === face || operation.through);
  const visibleMills = mills.filter(({ operation }) => !face || operation.face === face || operation.through);
  const uncertain = mills.filter(mill => mill.oppositeProjectionUncertain && mill.operation.face !== face)
    .map(mill => `№${mill.operation.number}`);
  if (uncertain.length) notes.push(`Выход на противоположную пласть требует сверки для фрезеровок ${uncertain.join(', ')}.`);
  const paths: DrawingPath[] = contours.map((contour, index) => ({
    kind: index ? 'cutout' : 'outline', segments: drawingSegments(contour, mirrorWidth),
  }));
  for (const { operation, trajectory } of visibleMills) {
    paths.push({ kind: 'milling', operation: operation.number, segments: drawingSegments(trajectory, mirrorWidth) });
  }
  if (view === 'machining') notes.push('Обе пласти показаны в координатах пласти A.');
  return {
    entry, view, title: face ? `Пласть ${face}` : 'Обработка', widthMm, heightMm, paths,
    holes: visibleHoles.map(({ operation, center: [u, v] }) => ({
      operation: operation.number, center: [face === 'B' ? widthMm - u : u, v],
      diameterMm: operation.diameterMm, through: operation.through,
    })),
    operations: [...visibleHoles, ...visibleMills].map(item => item.operation),
    notes,
  };
}
