import { createHash } from 'node:crypto';
import { isCadLabelUuid } from './cad-label-key.js';
import type { CadOffcutLabel, CadPartLabel } from './cad-label-types.js';
import type { CuttingDraft, CuttingRectangle, CuttingSource } from './cutting-types.js';
import { listPanelDrawings } from './part-drawing.js';
import { calculateProductionSheet } from './production-sheet.js';
import type { Scene } from './spec.js';

type LabelScope = readonly [projectId: string, revisionId: string];

function labelScope(projectId: string, revisionId: string): LabelScope {
  const ids = [projectId.toLowerCase(), revisionId.toLowerCase()] as const;
  if (!ids.every(isCadLabelUuid)) throw new Error('Проверьте идентификаторы проекта и редакции для бирки.');
  return ids;
}

function labelKey(prefix: 'p' | 'o', scope: LabelScope, identity: readonly (string | number)[]): string {
  const id = createHash('sha256').update(JSON.stringify([...scope, ...identity])).digest('hex').slice(0, 32);
  return `${prefix}.${scope[0]}.${scope[1]}.${id}`;
}

function uniqueEntries<T>(entries: readonly T[], keyOf: (entry: T) => string): Map<string, T> {
  const unique = new Map<string, T>(), repeated = new Set<string>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (unique.has(key)) {
      unique.delete(key);
      repeated.add(key);
    } else if (!repeated.has(key)) unique.set(key, entry);
  }
  return unique;
}

const positive = (value: number) => Number.isFinite(value) && value > 0;

export function createCadPartLabels(scene: Scene, projectId: string, revisionId: string): CadPartLabel[] {
  const scope = labelScope(projectId, revisionId);
  const parts = [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
  const identifiable = uniqueEntries(parts, part => part.id);
  const groups = uniqueEntries(scene.groups ?? [], group => group.id);
  const dimensions = new Map(calculateProductionSheet(scene).panels.map(row => [row.partId,
    [row.widthMm, row.heightMm, row.thicknessMm] as [number, number, number]]));
  const drawings = new Set(listPanelDrawings(scene).map(entry => entry.partId));
  const labels: CadPartLabel[] = [];
  for (const [index, part] of parts.entries()) {
    if (!part.id || !identifiable.has(part.id) || part.moduleId === 'room-context' ||
        part.role === 'room-wall' || part.role === 'room-floor') continue;
    const sourceNumber = 'sourcePartNumber' in part ? part.sourcePartNumber?.trim() : undefined;
    const group = part.groupId ? groups.get(part.groupId) : undefined;
    const size = dimensions.get(part.id);
    labels.push({
      kind: 'part', key: labelKey('p', scope, [part.id]), partId: part.id,
      number: sourceNumber || String(index + 1), name: part.name,
      ...(group?.moduleId === part.moduleId && { groupName: group.name }),
      ...(size?.every(positive) && { sizeMm: size }),
      drawingAvailable: drawings.has(part.id),
    });
  }
  return labels;
}

function atMost(first: number, second: number): boolean {
  return first <= second || first - second <= Math.max(Math.abs(first), Math.abs(second)) * Number.EPSILON * 4;
}

function validRectangle(rectangle: CuttingRectangle): boolean {
  return [rectangle.xMm, rectangle.yMm].every(value => Number.isFinite(value) && value >= 0) &&
    positive(rectangle.widthMm) && positive(rectangle.heightMm);
}

function containedIn(inner: CuttingRectangle, outer: CuttingRectangle): boolean {
  return validRectangle(inner) && atMost(outer.xMm, inner.xMm) && atMost(outer.yMm, inner.yMm) &&
    atMost(inner.xMm + inner.widthMm, outer.xMm + outer.widthMm) &&
    atMost(inner.yMm + inner.heightMm, outer.yMm + outer.heightMm);
}

export function createCadOffcutLabels(
  source: CuttingSource, draft: CuttingDraft, projectId: string, revisionId: string,
): CadOffcutLabel[] {
  const scope = labelScope(projectId, revisionId);
  if (!Number.isSafeInteger(draft.version) || draft.version < 1) return [];
  const stockById = uniqueEntries(draft.settings.stock, stock => stock.id);
  const materials = new Map(source.parts.map(part => [part.materialId, part.materialName]));
  const copyKey = (sheet: CuttingDraft['plan']['sheets'][number]) => JSON.stringify([sheet.stockId, sheet.copy]);
  const sheets = uniqueEntries(draft.plan.sheets, copyKey);
  const labels: CadOffcutLabel[] = [];
  for (const sheet of sheets.values()) {
    if (sheet.offcutsConfirmed !== true || !validRectangle(sheet.usable)) continue;
    const stock = stockById.get(sheet.stockId);
    if (!stock || !Number.isSafeInteger(sheet.copy) || sheet.copy < 1 || sheet.copy > stock.quantity ||
        !positive(stock.thicknessMm) || (stock.grain !== 'x' && stock.grain !== 'y' && stock.grain !== 'none')) continue;
    const materialName = materials.get(stock.materialId);
    if (!materialName) continue;
    for (const [index, offcut] of sheet.offcuts.entries()) {
      if (!containedIn(offcut, sheet.usable)) continue;
      labels.push({
        kind: 'offcut',
        key: labelKey('o', scope, [draft.version, sheet.stockId, sheet.copy, index]),
        number: String(labels.length + 1), stockLabel: stock.label, materialName,
        sizeMm: [offcut.widthMm, offcut.heightMm, stock.thicknessMm],
        grain: stock.grain, cuttingVersion: draft.version,
      });
    }
  }
  return labels;
}
