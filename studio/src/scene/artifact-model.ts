import { Group, Matrix3, Mesh, Vector3, type Object3D } from 'three';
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

export function prepareArtifact(root: Group, data: Pick<Artifact, 'bounds' | 'slides' | 'parts'>) {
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

  // Вектор хода задан в осях изделия, а position узла относится к родителю.
  const strokes = data.slides.flatMap(({ partIds, offset }) => partIds.map(id => {
    const node = owners.get(id);
    if (!node?.parent) throw new Error('Не найдена деталь движения.');
    const inverse = new Matrix3().setFromMatrix4(node.parent.matrixWorld).invert();
    const delta = new Vector3(offset[0], offset[1], -offset[2]).applyMatrix3(inverse);
    return { node, delta, start: node.position.clone() };
  }));
  function pose(amount: number) {
    for (const { node, delta, start } of strokes) {
      node.position.copy(start).addScaledVector(delta, amount);
    }
  }
  return { frame, size, surfaces, pose };
}
