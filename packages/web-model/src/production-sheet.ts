import { area, axes, distance, endpoint, offsetPath, rectangle, segmentLength } from './contours.js';
import { validateMilling } from './milling.js';
import type { ProductionMaterialRow, ProductionPanelRow, ProductionSheet, ProductionSheetTotals } from './production-sheet-types.js';
import { validateContourTopology, validatePanelHoles } from './scene-edits-panel.js';
import type { Hole, Milling, Scene, ScenePanel, Segment, Vec2, Vec3 } from './spec.js';

export type { ProductionMaterialRow, ProductionPanelRow, ProductionSheet, ProductionSheetTotals } from './production-sheet-types.js';

const clearanceMm = .01;
// Эта погрешность учитывает вычитание координат пластей в старых сценах без frame.
const depthRoundoffMm = 1e-8;

function dimensions(panel: ScenePanel): Vec3 {
  if (panel.bend) return [
    panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180,
    panel.max[1] - panel.min[1],
    panel.bend.thickness,
  ];
  if (panel.frame) return [panel.frame.width, panel.frame.height, panel.frame.thickness];
  const [u, v, t] = axes[panel.plane];
  return [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v], panel.max[t] - panel.min[t]];
}

function contourArea(contours: Segment[][]): number | undefined {
  if (!contours.length) return undefined;
  const areas = contours.map(loop => {
    const closed = loop.length > 0 && loop.every((segment, i) =>
      distance(endpoint(segment, true), endpoint(loop[(i + 1) % loop.length], false)) <= clearanceMm);
    return closed ? Math.abs(area(loop)) : 0;
  });
  if (areas.some(value => !Number.isFinite(value) || value <= 0)) return undefined;
  try {
    validateContourTopology(contours, reason => { throw new Error(reason); });
  } catch {
    return undefined;
  }
  const [outer, ...openings] = areas;
  const net = openings.reduce((value, opening) => value - opening, outer);
  return Number.isFinite(net) && net > 0 ? net : undefined;
}

export function confirmedEdgeCuttingAllowanceMm(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1_000_000 ? value : undefined;
}

function edgeLengths(panel: ScenePanel, contours: Segment[][], warnings: string[]) {
  const visited = new Set<string>();
  let length = 0;
  let cutting: number | undefined = 0;
  let unresolved = false;
  for (const edge of panel.edges ?? []) {
    const contourIndex = edge.contourIndex ?? 0;
    const key = `${contourIndex}/${edge.segmentIndex}`;
    const segment = contours[contourIndex]?.[edge.segmentIndex];
    const size = segment ? segmentLength(segment) : 0;
    if (!Number.isFinite(size) || size <= 0 || visited.has(key)) {
      unresolved = true;
      continue;
    }
    visited.add(key);
    length += size;
    const increase = confirmedEdgeCuttingAllowanceMm(edge.cutLengthIncreaseMm);
    cutting = cutting !== undefined && increase !== undefined
      ? cutting + size + increase : undefined;
  }
  if (unresolved) warnings.push('Часть записей кромки не удалось сопоставить с отдельными участками контура.');
  return { edgeLengthMm: length, cutLengthMm: unresolved ? undefined : cutting };
}

function holeIssue(holes: Hole[], contours: Segment[][], thickness: number): string | undefined {
  if (!holes.length) return;
  if (holes.some(({ face, center, depth, diameter }) => (face !== 'min' && face !== 'max') ||
    !center.every(Number.isFinite) || !Number.isFinite(diameter) || diameter <= 0 ||
    !Number.isFinite(depth) || depth <= 0 || depth > thickness + .001)) {
    return 'У отверстия не подтверждены положение, диаметр или глубина в толщине панели.';
  }
  // Для кривых в проверке принадлежности контуру используется аппроксимация с шагом по стреле 0,1 мм.
  const curved = contours.some(loop => loop.some(segment => segment.type !== 'line'));
  const checkedHoles = curved ? holes.map(hole => hole.diameter < .2 ? { ...hole, diameter: .2 } : hole) : holes;
  try {
    validatePanelHoles(checkedHoles, contours, thickness, reason => { throw new Error(reason); });
  } catch {
    return 'Отверстие выходит за контур панели, пересекает вырез или расположено слишком близко к краю.';
  }
  for (const [i, first] of holes.entries()) {
    for (let j = i + 1; j < holes.length; j++) {
      const second = holes[j];
      if (distance(first.center, second.center) <= (first.diameter + second.diameter) / 2 + clearanceMm) {
        return 'Круговые отверстия пересекаются или повторяются.';
      }
    }
  }
}

type Footprint = { min: Vec2; max: Vec2 };

function millingFootprint(operation: Milling): Footprint {
  const offsets = operation.profile.map(([offset]) => offset);
  const bounds: Footprint = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
  for (const offset of [Math.min(...offsets), Math.max(...offsets)]) {
    for (const [u, v] of offsetPath(operation.path, offset)) {
      bounds.min = [Math.min(bounds.min[0], u), Math.min(bounds.min[1], v)];
      bounds.max = [Math.max(bounds.max[0], u), Math.max(bounds.max[1], v)];
    }
  }
  return bounds;
}

function millingIssue(
  operations: Milling[], contours: Segment[][], thickness: number, holes: Hole[], panelName: string,
): string | undefined {
  if (!operations.length) return;
  const unknownMilling = 'Не удалось подтвердить сечение фрезеровки или её раздельность с вырезами и отверстиями.';
  if (operations.some(({ face, path, profile }) => (face !== 'min' && face !== 'max') ||
      !path.length || profile.some(point => !point.every(Number.isFinite)))) return unknownMilling;
  if (operations.some(operation => operation.profile.some(([, depth]) => depth >= thickness - depthRoundoffMm))) {
    return 'Для сквозной фрезеровки чистая площадь не подтверждена.';
  }
  try {
    // Учитываем касание при проверке раздельности сверления и профиля инструмента.
    const checkedHoles = holes.map(hole => ({ ...hole, diameter: hole.diameter + 4 * clearanceMm }));
    validateMilling(operations, contours, thickness, checkedHoles, panelName);
    if (operations.length > 1) {
      // Прямоугольники по крайним смещениям дают достаточное условие раздельности проходов.
      const footprints: Footprint[] = [];
      for (const operation of operations) {
        const bounds = millingFootprint(operation);
        if (footprints.some(previous => bounds.min.every((lo, axis) =>
          lo <= previous.max[axis] + clearanceMm && previous.min[axis] <= bounds.max[axis] + clearanceMm))) {
          return 'Траектории фрезеровок могут пересекаться. Чистая площадь не подтверждена.';
        }
        footprints.push(bounds);
      }
    }
  } catch {
    return unknownMilling;
  }
}

function finishedArea(
  areaMm2: number, contours: Segment[][], thickness: number, holes: Hole[], milling: Milling[],
  panelName: string, warnings: string[],
): number | undefined {
  const issue = holeIssue(holes, contours, thickness) ?? millingIssue(milling, contours, thickness, holes, panelName);
  if (issue) {
    warnings.push(issue);
    return undefined;
  }
  // В Scene круглое отверстие задаётся на пласти и идёт по её нормали на заданную глубину.
  const openings = holes.filter(hole => hole.depth >= thickness - depthRoundoffMm);
  const net = openings.reduce((value, hole) => value - Math.PI * (hole.diameter / 2) ** 2, areaMm2);
  if (net > 0) return net;
  warnings.push('Площадь после сверления не подтверждена.');
}

type MeasuredPanel = { row: ProductionPanelRow; cutLengthMm: number | undefined };

function summarize(panels: MeasuredPanel[]): ProductionSheetTotals {
  const totals: ProductionSheetTotals = { panelCount: panels.length, areaMm2: 0, edgeLengthMm: 0 };
  let finished: number | undefined = panels.length ? 0 : undefined;
  let cutting: number | undefined = 0;
  for (const { row, cutLengthMm } of panels) {
    totals.areaMm2 += row.areaMm2;
    totals.edgeLengthMm += row.edgeLengthMm;
    finished = finished !== undefined && row.finishedAreaMm2 !== undefined ? finished + row.finishedAreaMm2 : undefined;
    cutting = cutting !== undefined && cutLengthMm !== undefined ? cutting + cutLengthMm : undefined;
  }
  if (finished !== undefined) totals.finishedAreaMm2 = finished;
  if (cutting !== undefined && cutting > 0) totals.edgeCutLengthMm = cutting;
  return totals;
}

export function calculateProductionSheet(scene: Scene): ProductionSheet {
  const surfaces = scene.previewParts?.filter(part => part.primitive !== 'lines') ?? [];
  const previewCount = surfaces.length;
  const nonPanelCount = previewCount + (scene.solids?.length ?? 0);
  const { unresolvedB3dFasteners } = scene;
  const coverage = unresolvedB3dFasteners ? { unresolvedB3dFasteners } : {};
  if (!scene.panels.length) return {
    status: 'unavailable', unavailableReason: previewCount ? 'preview-only' : 'no-panels',
    panels: [], materials: [], totals: summarize([]), nonPanelCount, ...coverage,
  };
  const names = new Map(scene.materials.map(material => [material.id, material.name]));
  const importedWarnings = new Map<string, string[]>();
  const missingEdgeRecords = new Set<string>();
  for (const { partId, code, count } of scene.importWarnings ?? []) {
    const detail = code === 'UNSUPPORTED_B3D_MACHINING'
      ? `Часть обработок панели не распознана при импорте (${count}).`
      : `Часть кромок панели не распознана при импорте (${count}).`;
    importedWarnings.set(partId, [...(importedWarnings.get(partId) ?? []), detail]);
    if (code === 'UNSUPPORTED_B3D_EDGE_TREATMENTS') missingEdgeRecords.add(partId);
  }
  const byMaterial = new Map<string, MeasuredPanel[]>();
  const measured = scene.panels.map((panel, index): MeasuredPanel => {
    const sourceWarnings = importedWarnings.get(panel.id) ?? [];
    const warnings = [...sourceWarnings];
    const [widthMm, heightMm, thicknessMm] = dimensions(panel).map(size => Number.isFinite(size) && size > 0 ? size : 0);
    if (!widthMm || !heightMm || !thicknessMm) warnings.push('Не подтверждены габариты панели.');
    const contours = panel.contours ?? (widthMm && heightMm ? [rectangle(widthMm, heightMm)] : []);
    const outlineArea = contourArea(contours);
    if (outlineArea === undefined) warnings.push('Не удалось вычислить площадь по контуру панели.');
    const materialName = names.get(panel.materialId);
    if (!materialName) warnings.push('Наименование материала панели отсутствует.');
    const holes = panel.holes ?? [], milling = panel.milling ?? [];
    const finishedAreaMm2 = outlineArea !== undefined && thicknessMm > 0 && !sourceWarnings.length
      ? finishedArea(outlineArea, contours, thicknessMm, holes, milling, panel.name, warnings) : undefined;
    const edges = edgeLengths(panel, contours, warnings);
    const cutLengthMm = missingEdgeRecords.has(panel.id) ? undefined : edges.cutLengthMm;
    // У каталогового крепежа ещё нет подтверждённой привязки сверлений к панелям.
    const row: ProductionPanelRow = {
      partId: panel.id, number: panel.sourcePartNumber?.trim() || String(index + 1),
      name: panel.name, moduleId: panel.moduleId, ...(panel.groupId && { groupId: panel.groupId }),
      materialId: panel.materialId, materialName: materialName ?? panel.materialId, widthMm, heightMm, thicknessMm,
      areaMm2: outlineArea ?? 0, ...(finishedAreaMm2 !== undefined && !unresolvedB3dFasteners && { finishedAreaMm2 }),
      edgeLengthMm: edges.edgeLengthMm, ...(cutLengthMm !== undefined && cutLengthMm > 0 && { edgeCutLengthMm: cutLengthMm }),
      holeCount: holes.length, millingCount: milling.length,
      bent: Boolean(panel.bend), warnings,
    };
    const item = { row, cutLengthMm };
    const group = byMaterial.get(panel.materialId);
    if (group) group.push(item);
    else byMaterial.set(panel.materialId, [item]);
    return item;
  });
  const materials = [...byMaterial.entries()].map(([materialId, rows]): ProductionMaterialRow => ({
    materialId, materialName: rows[0].row.materialName, ...summarize(rows),
  }));
  const panels = measured.map(({ row }) => row);
  return {
    status: unresolvedB3dFasteners || previewCount || panels.some(panel => panel.warnings.length) ? 'partial' : 'ready',
    panels, materials, totals: summarize(measured), nonPanelCount, ...coverage,
  };
}
