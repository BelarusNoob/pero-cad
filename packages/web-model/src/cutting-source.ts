import { projectedRange } from './contours.js';
import type { CuttingPart, CuttingSource } from './cutting-types.js';
import { calculateProductionSheet } from './production-sheet.js';
import type { Scene, ScenePanel } from './spec.js';

const boundaryRoundoff = 1e-8;

function localBlank(panel: ScenePanel, widthMm: number, heightMm: number) {
  if (!panel.contours) return { widthMm, heightMm, blankOnly: false };
  const [outer] = panel.contours;
  const [minU, maxU] = projectedRange(outer, [1, 0]);
  const [minV, maxV] = projectedRange(outer, [0, 1]);
  const near = (a: number, b: number) => Math.abs(a - b) <= boundaryRoundoff;
  const rectangular = panel.contours.length === 1 && outer.every(segment => {
    if (segment.type !== 'line') return false;
    const [[a, b], [c, d]] = [segment.start, segment.end];
    return (near(a, c) && (near(a, minU) || near(a, maxU))) ||
      (near(b, d) && (near(b, minV) || near(b, maxV)));
  });
  return { widthMm: maxU - minU, heightMm: maxV - minV, blankOnly: !rectangular };
}

export function createCuttingSource(scene: Scene): CuttingSource {
  const sheet = calculateProductionSheet(scene);
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const parts: CuttingPart[] = [], excluded: CuttingSource['excluded'] = [];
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
    const blank = localBlank(panel, row.widthMm, row.heightMm);
    if (![blank.widthMm, blank.heightMm, row.thicknessMm].every(value =>
      Number.isFinite(value) && value > 0 && value <= 1_000_000)) {
      excluded.push({ ...identity, reason: 'unconfirmed-board' });
      continue;
    }
    parts.push({ ...identity, ...blank, thicknessMm: row.thicknessMm, materialId: row.materialId, materialName: row.materialName });
  }
  const notes: string[] = [];
  const unsupported = (scene.importWarnings ?? []).reduce((count, warning) => count + warning.count, 0);
  if (unsupported) notes.push(`Число записей обработки и кромки, требующих сверки с B3D, — ${unsupported}.`);
  if (scene.unresolvedB3dFasteners) notes.push(`Число ссылок B3D на фурнитуру, требующих сверки обработки, — ${scene.unresolvedB3dFasteners}.`);
  if (parts.some(part => part.blankOnly)) notes.push('Для фигурных деталей показаны прямоугольные заготовки по локальным габаритам.');
  return { parts, excluded, previewOnly: sheet.unavailableReason === 'preview-only', notes };
}
