import { defaultDecorCatalog, decorTextureParams } from './decor-catalog.js';
import { editExisting } from './edit-plan.js';
import { formatEditReport } from './edit-request.js';
import { samePublishedShape } from './edit-scope.js';
import { compileScene } from './scene.js';
import { modelError, type WebSpec } from './spec.js';

export interface PartDecorRequest {
  partIds: string[];
  /** Каталоговый идентификатор декора facade-…; null возвращает детали к цвету базового материала. */
  decorId: string | null;
}

/**
 * Локальная правка отделки: назначает декор выбранным деталям через setAppearance,
 * сохраняя закупочный материал сметы (baseMaterialId) и геометрию редакции.
 * Guard сравнивает две свежие компиляции: сохранённая сцена старой ревизии может
 * не содержать текущих полей (например, motions) и не должна участвовать в сверке.
 */
export function applyPartDecor(spec: WebSpec, request: PartDecorRequest):
  { kind: 'propose'; spec: WebSpec; execution: 'local-parameters'; preservedEnvelope: true; text: string } {
  if (!spec) throw modelError('MODEL_INVALID', 'Исходная редакция не найдена.');
  const before = compileScene(spec);
  const partIds = [...new Set(request.partIds)];
  if (!partIds.length) throw modelError('MODEL_INVALID', 'Укажите детали для замены материала.');
  const bodies = new Map([...before.panels, ...before.solids ?? []].map(body => [body.id, body]));
  const missing = partIds.filter(id => !bodies.has(id));
  if (missing.length) {
    throw modelError('MODEL_INVALID', 'Детали не найдены в этой редакции: ' + missing.slice(0, 8).join(', '));
  }
  let texture: { image: string; rotationDeg?: number; scaleMm?: number; scaleMmY?: number };
  let label: string;
  if (request.decorId === null) {
    texture = { image: 'none' };
    label = 'исходный цвет базового материала';
  } else {
    const decor = defaultDecorCatalog().find(request.decorId);
    if (!decor) throw modelError('MODEL_INVALID', 'Декор не найден в каталоге: ' + request.decorId);
    const params = decorTextureParams(decor);
    texture = { image: params.image, rotationDeg: params.rotationDeg, scaleMm: params.scaleMm, scaleMmY: params.scaleMmY };
    label = `${decor.name} ${decor.code}, ${decor.brand}`;
  }
  const updated = editExisting(spec, {
    operations: partIds.map(id => ({
      action: 'setAppearance',
      target: { kind: 'part', id },
      params: { texture },
    })),
  });
  const after = compileScene(updated.spec);
  const parts = new Map([...after.panels, ...after.solids ?? []].map(body => [body.id, body]));
  const targets = new Set(partIds);
  if (parts.size !== before.panels.length + (before.solids?.length ?? 0) || !samePublishedShape(before.motions, after.motions)) {
    throw modelError('MODEL_INVALID', 'Изменился состав или движение деталей при замене материала.');
  }
  for (const prior of [...before.panels, ...before.solids ?? []]) {
    const actual = parts.get(prior.id);
    if (!actual || !samePublishedShape(prior, targets.has(prior.id) ? { ...actual, materialId: prior.materialId } : actual)) {
      throw modelError('MODEL_INVALID', 'Изменилась геометрия при замене материала.');
    }
    if (!targets.has(prior.id)) continue;
    const material = after.materials.find(({ id }) => id === actual.materialId);
    const applied = request.decorId === null
      ? !material?.texture || material.texture.image === 'none'
      : material?.texture?.image === texture.image;
    if (!applied) throw modelError('MODEL_INVALID', 'Отделка не применилась к выбранной детали.');
  }
  return {
    kind: 'propose',
    spec: updated.spec,
    execution: 'local-parameters',
    preservedEnvelope: true,
    text: formatEditReport([{ number: 1, details: `Материал ${partIds.length} ${partIds.length === 1 ? 'детали' : 'деталей'} — ${label}.` }]),
  };
}
