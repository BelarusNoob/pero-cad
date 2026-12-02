import { Box3, Group, Matrix3, Matrix4, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { Part } from './types';

export function planExplosion(parts: readonly Part[]) {
  const bounds = new Map<string, Box3>();
  const assembly = new Box3();
  for (const part of parts) {
    if (part.moduleId === 'room-context' || !part.min.every((value, axis) =>
      Number.isFinite(value) && Number.isFinite(part.max[axis]) && value <= part.max[axis])) continue;
    const box = new Box3(new Vector3(...part.min).multiplyScalar(.001), new Vector3(...part.max).multiplyScalar(.001));
    const previous = bounds.get(part.id);
    if (previous) previous.union(box);
    else bounds.set(part.id, box);
    assembly.union(box);
  }
  const offsets = new Map<string, Vector3>();
  if (bounds.size < 2) return { offsets, reach: 0 };

  const origin = assembly.getCenter(new Vector3());
  const spread = Math.max(.02, Math.max(...assembly.getSize(new Vector3()).toArray()) * .28);
  const byCenter = new Map<string, { id: string; direction: Vector3 }[]>();
  let maxRadius = 0;
  for (const [id, box] of bounds) {
    const center = box.getCenter(new Vector3());
    const key = center.toArray().map(value => Math.round(value * 1000)).join(',');
    const direction = center.sub(origin);
    maxRadius = Math.max(maxRadius, direction.length());
    const neighbors = byCenter.get(key);
    if (neighbors) neighbors.push({ id, direction });
    else byCenter.set(key, [{ id, direction }]);
  }
  let reach = 0;
  for (const neighbors of byCenter.values()) {
    // У деталей с совпавшими центрами сохраняем порядок по id и разводим направления по сфере.
    neighbors.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (const [index, { id, direction }] of neighbors.entries()) {
      const offset = direction.multiplyScalar(maxRadius ? spread / maxRadius : 0);
      if (neighbors.length > 1 || offset.lengthSq() < 1e-10) {
        const height = 1 - 2 * (index + .5) / neighbors.length;
        const ring = Math.sqrt(1 - height * height);
        const angle = Math.PI * (3 - Math.sqrt(5)) * index;
        offset.addScaledVector(new Vector3(Math.cos(angle) * ring, height, Math.sin(angle) * ring), spread * .4);
        offset.clampLength(0, spread);
      }
      offsets.set(id, offset);
      reach = Math.max(reach, offset.length());
    }
  }
  return { offsets, reach };
}

export function bindExplosion(frame: Object3D, root: Object3D, anchors: ReadonlyMap<string, ReadonlySet<Object3D>>,
  offsets: ReadonlyMap<string, Vector3>) {
  const byAnchor = new Map<Object3D, Vector3>();
  const zero = new Vector3();
  for (const [id, nodes] of anchors) for (const node of nodes) byAnchor.set(node, offsets.get(id) ?? zero);

  const bases = new Map<Object3D, Matrix3>();
  const moves: { wrapper: Group; delta: Vector3; basis: Matrix3 }[] = [];
  for (const [anchor, offset] of byAnchor) {
    const parent = anchor.parent;
    if (!parent) continue;
    let enclosing: Object3D | null = parent;
    while (enclosing && !byAnchor.has(enclosing)) enclosing = enclosing.parent;
    // Вложенная деталь уже наследует сдвиг внешней. Оставляем собственный сдвиг в системе CAD.
    const delta = offset.clone().sub(enclosing ? byAnchor.get(enclosing)! : zero);
    if (!delta.lengthSq()) continue;
    const basis = bases.get(parent) ?? new Matrix3();
    bases.set(parent, basis);
    const wrapper = new Group();
    parent.add(wrapper);
    wrapper.add(anchor);
    moves.push({ wrapper, delta, basis });
  }

  const localFromCad = new Matrix4();
  let active = false;
  return (amount: number) => {
    if (!amount) {
      if (active) for (const { wrapper } of moves) wrapper.position.set(0, 0, 0);
      active = false;
      return;
    }
    active = true;
    root.updateWorldMatrix(true, true);
    // Под поворотом шарнира и отражением оси Z переводим CAD-вектор в систему родителя.
    for (const [parent, basis] of bases) basis.setFromMatrix4(localFromCad.copy(parent.matrixWorld).invert().multiply(frame.matrixWorld));
    for (const { wrapper, delta, basis } of moves) wrapper.position.copy(delta).applyMatrix3(basis).multiplyScalar(amount);
  };
}
