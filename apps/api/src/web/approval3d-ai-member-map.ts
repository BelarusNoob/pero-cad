import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import type { MeasuredSpec } from './approval3d-ai-recipe.js';
import { RevisionMismatch } from './approval3d-ai-preserve-structure.js';

type Current = { scene: ApprovalScene; spec: MeasuredSpec };
type DrawerOrder = (string | null)[];

// В рецепте круглой тумбы движения перечислены сверху вниз. Точная команда
// количества оставляет первые ящики и добавляет новые снизу.
function drawers(scene: ApprovalScene) {
  return scene.motions.filter(m => m.kind === 'slide').map(m => m.id);
}

export function defaultDrawerOrder(scene: ApprovalScene, count: number): DrawerOrder {
  const ids = drawers(scene);
  return Array.from({ length: count }, (_, i) => ids[i] ?? null);
}

export function remapDrawerOverrides(current: Current, rebuilt: ApprovalScene, drawerOrder?: DrawerOrder) {
  const before = drawers(current.scene), after = drawers(rebuilt);
  const order = drawerOrder ?? before;
  if (order.length !== after.length)
    throw new RevisionMismatch('В drawerOrder задай все позиции сверху вниз. Укажи ID прежнего ящика или null для нового.');
  const kept = order.filter(id => id !== null);
  if (kept.some(id => !before.includes(id)) || kept.length !== new Set(kept).size)
    throw new RevisionMismatch('В drawerOrder нужны уникальные ID движений исходных ящиков. Проверь выбор.');
  if (kept.length !== Math.min(before.length, after.length))
    throw new RevisionMismatch('В drawerOrder сохрани прежние ящики. Используй null только для добавленных позиций.');

  // Неподвижная часть направляющей не имеет motion, но принадлежит
  // тому же ящику по префиксу ID. Берём назначения только из исходной
  // редакции, чтобы перестановка не затирала ещё не перенесённые свойства.
  const overrides: NonNullable<MeasuredSpec['overrides']> = {};
  for (const { id } of rebuilt.parts) {
    const index = after.findIndex(key => id.startsWith(key + '.'));
    let key = id;
    if (index >= 0) {
      const source = order[index];
      if (source === null) continue;
      key = source + id.slice(after[index].length);
    }
    const saved = current.spec.overrides?.[key];
    if (saved) overrides[id] = { ...saved };
  }
  return overrides;
}
