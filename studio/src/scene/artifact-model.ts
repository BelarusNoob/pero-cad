import { Group, LineSegments, Matrix4, Mesh, Vector3, type Object3D } from 'three';
import type { Artifact } from '../artifacts.js';
import type { CameraAction } from '../types.js';

type Source = Pick<Artifact, 'sourceFormat' | 'referenceView'>;

// Внутренние сцены студии используют X вправо и Z от наблюдателя.
// Импортированные GLB уже правые. Для БАЗИСа с обзором со стороны −Z
// разворачиваем модель и её камеру вместе, без зеркального отражения.
// В SketchUp преобразование из Z-up в Y-up выполнено самим конвертером.
export function artifactAxes({sourceFormat,referenceView}:Source) {
  if(!sourceFormat)return {x:1,z:-1};
  const turn=sourceFormat==='b3d' && (referenceView?.direction[2]??-1)<0;
  return turn ? {x:-1,z:-1} : {x:1,z:1};
}

export function artifactDirection(source:Source,mode:CameraAction) {
  if(mode==='top')return new Vector3(0,1,.00001);
  if(mode==='front')return new Vector3(0,0,1);
  if(mode==='side')return new Vector3(1,0,0);
  if(source.sourceFormat && source.referenceView){
    const axes=artifactAxes(source);
    const [x,y,z]=source.referenceView.direction;
    const direction=new Vector3(axes.x*x,y,axes.z*z);
    if(Number.isFinite(direction.lengthSq()) && direction.lengthSq()>0)return direction;
  }
  return new Vector3(.5,.33,1);
}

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

export function prepareArtifact(root: Group, data: Source & Pick<Artifact, 'bounds' | 'motions' | 'parts'>) {
  const { min, max } = data.bounds;
  const size = new Vector3(...max).sub(new Vector3(...min));
  const frame = new Group();
  const axes=artifactAxes(data);
  frame.scale.set(1000*axes.x, 1000, 1000*axes.z);
  frame.position.set(-axes.x*(min[0]+max[0])/2, -min[1], -axes.z*(min[2]+max[2])/2);
  frame.add(root);
  frame.updateMatrixWorld();

  const parts = new Map(data.parts.map(part => [part.id, part]));
  const owners = new Map<string, Object3D>();
  const surfaces: { mesh: Mesh; part: Artifact['parts'][number] }[] = [];
  const lines: { mesh: LineSegments; part: Artifact['parts'][number] }[] = [];
  root.traverse(node => {
    const id = node.userData.partId;
    if (typeof id === 'string') {
      if (!parts.has(id) || owners.has(id)) throw new Error('Неоднозначная связь детали с 3D.');
      owners.set(id, node);
    }
    if (node instanceof Mesh || node instanceof LineSegments) {
      const part = parts.get(artifactPart(node) ?? '');
      if (!part) throw new Error('Неизвестная деталь в 3D.');
      if(node instanceof Mesh)surfaces.push({mesh:node,part});
      else lines.push({mesh:node,part});
    }
  });
  const primitives=[...surfaces,...lines];
  if (new Set(primitives.map(s => s.part.id)).size !== parts.size || !primitives.length)
    throw new Error('В 3D отсутствуют детали изделия.');

  // Движения заданы в миллиметрах до смены системы координат. Оси
  // преобразуются ровно один раз вместе с соответствующими телами.
  const productToWorld = new Matrix4().makeScale(axes.x, 1, axes.z).setPosition(frame.position);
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
  return { frame, size, surfaces, lines, primitives, pose };
}
