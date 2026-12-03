import { endpoint, projectedRange } from './contours.js';
import type { CuttingPart, CuttingSource } from './cutting-types.js';
import { calculateProductionSheet } from './production-sheet.js';
import type { Scene, ScenePanel } from './spec.js';

const boundaryRoundoff = 1e-8;
type Blank = Pick<CuttingPart, 'widthMm' | 'heightMm' | 'blankOnly'> & { edgeAllowance?: 'applied' | 'manual' };

function localBlank(panel: ScenePanel, widthMm: number, heightMm: number): Blank {
  const authored = (panel.edges ?? []).filter(edge => edge.allowanceMm !== undefined);
  const hasAllowance = authored.some(edge => edge.allowanceMm !== 0);
  if (!panel.contours) return { widthMm, heightMm, blankOnly: false, ...(hasAllowance && { edgeAllowance: 'manual' }) };
  const [outer] = panel.contours;
  const [minU, maxU] = projectedRange(outer, [1, 0]);
  const [minV, maxV] = projectedRange(outer, [0, 1]);
  const near = (a: number, b: number) => Math.abs(a - b) <= boundaryRoundoff;
  const sides = outer.map(segment => {
    if (segment.type !== 'line') return undefined;
    const [[a, b], [c, d]] = [segment.start, segment.end];
    if (near(a, c)) {
      if (near(a, minU)) return 'uMin';
      if (near(a, maxU)) return 'uMax';
    }
    if (near(b, d)) {
      if (near(b, minV)) return 'vMin';
      if (near(b, maxV)) return 'vMax';
    }
    return undefined;
  });
  const aligned = sides.every(side => side !== undefined);
  const blank = { widthMm: maxU - minU, heightMm: maxV - minV, blankOnly: panel.contours.length !== 1 || !aligned };
  if (!hasAllowance) return blank;

  const manual = { ...blank, edgeAllowance: 'manual' as const };
  if (!aligned || new Set(sides).size !== 4 || outer.some((segment, index) => {
    const [startU, startV] = endpoint(segment, false);
    const [u, v] = endpoint(segment, true);
    const [nextU, nextV] = endpoint(outer[(index + 1) % outer.length], false);
    return (near(u, startU) && near(v, startV)) || !near(u, nextU) || !near(v, nextV);
  })) return manual;
  const offsets = { uMin: 0, uMax: 0, vMin: 0, vMax: 0 };
  const segmentAllowances = new Map<number, number>();
  for (const { contourIndex, segmentIndex, allowanceMm } of authored) {
    if (typeof allowanceMm !== 'number' || !Number.isFinite(allowanceMm) || allowanceMm < 0 || allowanceMm > 1_000_000)
      return manual;
    const side = contourIndex === 0 && Number.isSafeInteger(segmentIndex) ? sides[segmentIndex] : undefined;
    if (!side) {
      if (allowanceMm > 0) return manual;
      continue;
    }
    const previous = segmentAllowances.get(segmentIndex);
    if (previous !== undefined && previous !== allowanceMm) return manual;
    segmentAllowances.set(segmentIndex, allowanceMm);
    offsets[side] = Math.max(offsets[side], allowanceMm);
  }
  return {
    ...blank, widthMm: blank.widthMm + offsets.uMin + offsets.uMax,
    heightMm: blank.heightMm + offsets.vMin + offsets.vMax,
    edgeAllowance: 'applied',
  };
}

export function createCuttingSource(scene: Scene): CuttingSource {
  const sheet = calculateProductionSheet(scene);
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const parts: CuttingPart[] = [], excluded: CuttingSource['excluded'] = [];
  let appliedEdgeAllowances = false, uncheckedEdgeAllowances = 0;
  let hasOpenCutListBoards = false;
  for (const [index, panel] of scene.panels.entries()) {
    if (panel.moduleId === 'room-context' || panel.role === 'room-wall' || panel.role === 'room-floor') continue;
    const row = sheet.panels[index];
    const identity = { partId: row.partId, number: row.number, name: row.name };
    if (row.bent) {
      excluded.push({ ...identity, reason: 'bent-panel' });
      continue;
    }
    const material = materials.get(row.materialId);
    if (!row.widthMm || !row.heightMm || !row.thicknessMm || !row.areaMm2 ||
        !material?.name || material.unit !== 'м²' || material.stockForm || material.thicknessEstimate) {
      excluded.push({ ...identity, reason: 'unconfirmed-board' });
      continue;
    }
    const { edgeAllowance, ...blank } = localBlank(panel, row.widthMm, row.heightMm);
    const data = panel.openCutList;
    const widthMm = data ? blank.widthMm + (data.allowanceMm[0] || -data.edgeDecrementMm[0]) : blank.widthMm;
    const heightMm = data ? blank.heightMm + (data.allowanceMm[1] || -data.edgeDecrementMm[1]) : blank.heightMm;
    const thicknessMm = row.thicknessMm + (data?.allowanceMm[2] ?? 0);
    if (![widthMm, heightMm, thicknessMm].every(value =>
      Number.isFinite(value) && value > 0 && value <= 1_000_000)) {
      excluded.push({ ...identity, reason: 'unconfirmed-board' });
      continue;
    }
    if (edgeAllowance === 'applied') appliedEdgeAllowances = true;
    if (edgeAllowance === 'manual') uncheckedEdgeAllowances++;
    if (data) hasOpenCutListBoards = true;
    parts.push({ ...identity, ...blank, widthMm, heightMm, thicknessMm, ...(data?.grained && { grain: 'u' }),
      materialId: row.materialId, materialName: row.materialName });
  }
  const notes: string[] = [];
  const unsupported = (scene.importWarnings ?? []).reduce((count, warning) => count + warning.count, 0);
  if (unsupported) notes.push(`Число записей обработки и кромки, требующих сверки с B3D, — ${unsupported}.`);
  if (scene.unresolvedB3dFasteners) notes.push(`Число ссылок B3D на фурнитуру, требующих сверки обработки, — ${scene.unresolvedB3dFasteners}.`);
  if (parts.some(part => part.blankOnly)) notes.push('Для фигурных деталей показаны прямоугольные заготовки по локальным габаритам.');
  if (appliedEdgeAllowances) notes.push('Размеры заготовок включают подтверждённые припуски БАЗИС на кромках. Припуск на сторону в раскрое добавляется отдельно.');
  if (uncheckedEdgeAllowances) notes.push(`Нужна ручная сверка припусков кромок БАЗИС. Деталей для проверки — ${uncheckedEdgeAllowances}.`);
  if (hasOpenCutListBoards) notes.push('Для панелей OpenCutList учтены сохранённые припуски и вычеты кромок.');
  return { parts, excluded, previewOnly: sheet.unavailableReason === 'preview-only', notes };
}
