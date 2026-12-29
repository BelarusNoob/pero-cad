import { Group, Matrix4, Mesh, Vector3, type Object3D } from 'three';
import type { Artifact } from '../artifacts.js';

export function artifactGrid(diagonal: number) {
  const step = 10 ** Math.round(Math.log10(diagonal / 12));
  const divisions = 2 * Math.ceil(2 * diagonal / step);
  return { span: divisions * step, divisions };
}

// Кромки и пласть могут быть разными примитивами внутри одного узла glTF.
export function artifactPart(node: Object3D | null): string | null {
  for (let p = node; p; p = p.parent) {
    if (typeof p.userData.partId === 'string') return p.userData.partId;
  }
  return null;
}

export function prepareArtifact(root: Group, data: Pick<Artifact, 'bounds' | 'motions' | 'parts'>) {
  const { min, max } = data.bounds;
  const size = new Vector3(...max).sub(new Vector3(...min));
  const frame = new Group();
  frame.scale.set(1000, 1000, -1000);
  frame.position.set(-(min[0] + max[0]) / 2, -min[1], (min[2] + max[2]) / 2);
  frame.add(root);
  frame.updateMatrixWorld();

  const parts = new Map(data.parts.map(part => [part.id, part]));
  const owners = new Map<string, Object3D>();
  const surfaces: { mesh: Mesh; part: Artifact['parts'][number] }[] = [];
  root.traverse(node => {
    const id = node.userData.partId;
    if (typeof id === 'string') {
      if (!parts.has(id) || owners.has(id)) throw new Error('Неоднозначная связь детали с 3D.');
      owners.set(id, node);
    }
    if (node instanceof Mesh) {
      const part = parts.get(artifactPart(node) ?? '');
      if (!part) throw new Error('Неизвестная деталь в 3D.');
      surfaces.push({ mesh: node, part });
    }
  });
  if (new Set(surfaces.map(s => s.part.id)).size !== parts.size || !surfaces.length)
    throw new Error('В 3D отсутствуют детали изделия.');

  // Движения заданы в миллиметрах в осях изделия до отражения Z. Для каждого
  // владельца сохраняем переходы между его локальными осями и системой изделия.
  const productToWorld = new Matrix4().makeScale(1, 1, -1).setPosition(frame.position);
  const worldToProduct = productToWorld.clone().invert();
  const moving = new Set<string>();
  const groups = new Set<string>();
  const tracks = data.motions.flatMap(({ id, base, tracks }) => {
    if (groups.has(id) || !tracks.length) throw new Error('Некорректная группа движения.');
    groups.add(id);
    return tracks.map(track => {
      const members = track.partIds.map(partId => {
        const node = owners.get(partId);
        if (!node?.parent || moving.has(partId)) throw new Error('Неоднозначная связь детали движения.');
        moving.add(partId);
        const productToParent = node.parent.matrixWorld.clone().invert().multiply(productToWorld);
        const nodeToProduct = worldToProduct.clone().multiply(node.matrixWorld);
        node.matrixAutoUpdate = false;
        return { node, productToParent, nodeToProduct };
      });
      const transform = new Matrix4();
      if (track.type === 'slide') {
        const [x, y, z] = track.offset;
        return { id, base, members, matrix: (t: number) => transform.makeTranslation(t*x, t*y, t*z) };
      }
      const axis = new Vector3(...track.axis);
      if (!axis.lengthSq() || !Number.isFinite(axis.lengthSq())) throw new Error('Нет оси поворота двери.');
      axis.normalize();
      const [x, y, z] = track.pivot;
      const toPivot = new Matrix4().makeTranslation(-x, -y, -z);
      const back = new Matrix4().makeTranslation(x, y, z);
      const radians = track.angleDegrees * Math.PI / 180;
      return { id, base, members, matrix: (t: number) =>
        transform.makeRotationAxis(axis, t*radians).multiply(toPivot).premultiply(back) };
    });
  });
  function pose(amount: number | ReadonlyMap<string, number>) {
    for (const { id, base, members, matrix } of tracks) {
      const fraction = typeof amount === 'number' ? amount : (amount.get(id) ?? base);
      const movement = matrix(fraction - base);
      for (const { node, productToParent, nodeToProduct } of members) {
        node.matrix.copy(productToParent).multiply(movement).multiply(nodeToProduct);
        node.matrixWorldNeedsUpdate = true;
      }
    }
  }
  return { frame, size, surfaces, pose };
}
