import { Matrix4, Quaternion, Vector3 } from 'three';
import {
  badNative, nativeChild, nativeFrame, nativeProperties, nativeValue, readNativeModel, type NativeNode,
} from '../../packages/web-model/src/native-artifact.js';
import type { Group, Scene, Vec3 } from '../../packages/web-model/src/spec.js';

type Slide = { origin: Vec3; delta: Vec3 };
type SlideGroup = Group & { linearMotion?: Slide };
type MeasuredSlide = Slide & { id: string; movingIds: string[] };

function readPoint(animation: NativeNode, name: string, transform: Matrix4) {
  const axis = nativeChild(animation, name);
  if (!axis || axis.children.map(n=>n.name).join(',')!=='x,y,z' || axis.children.some(n=>n.children.length))
    return badNative('Неоднозначная ось движения.');
  const values = ['x', 'y', 'z'].map(key => nativeValue(axis, key));
  if (!values.every(Number.isFinite)) return badNative('Неверные координаты движения.');
  return new Vector3(...values as Vec3).applyMatrix4(transform);
}

function matches(actual: Vec3, expected: Vec3) {
  return expected?.length === 3 && actual.every((v, i) => Math.abs(v - expected[i]) < 1e-6);
}

export function measureSlides(bytes: Buffer, scene: Scene): MeasuredSlide[] {
  const groups = new Map((scene.groups as SlideGroup[] | undefined)?.map(g => [g.id,g]));
  if (groups.size !== (scene.groups?.length ?? 0)) badNative('Повтор идентификатора группы.');
  const wanted = new Map<string, Set<string>>();
  for (const [id,g] of groups) if (g.linearMotion) wanted.set(id, new Set());
  for (const part of [...scene.panels,...scene.solids ?? []]) {
    const seen = new Set<string>();
    for (let id = part.groupId; id; id = groups.get(id)?.parentId) {
      if (!groups.has(id) || seen.has(id)) badNative('Неверная вложенность групп у детали «' + part.id + '».');
      seen.add(id);
      wanted.get(id)?.add(part.id);
    }
  }

  const result: MeasuredSlide[] = [];
  const found = new Set<string>();
  function visit(node: NativeNode, transform: Matrix4, parents: MeasuredSlide[]) {
    const frame = nativeFrame(node);
    const world = new Matrix4().compose(
      new Vector3(...frame.origin), new Quaternion(...frame.rotation), new Vector3(1,1,1),
    ).premultiply(transform);
    const properties = nativeProperties(node);
    const animation = nativeChild(node,'Anim');
    let active = parents;
    if (animation) {
      if (node.children.filter(n=>n.name==='Anim').length!==1 ||
          animation.children.map(n=>n.name).join(',')!=='AnimType,AxisStart,AxisEnd' ||
          animation.children[0].children.length)
        return badNative('Лишние или неоднозначные поля движения.');
      const id = properties.get('PERO_GROUP_ID');
      if (!id || !wanted.has(id) || found.has(id) || nativeValue(node,'Type') !== 1005 || nativeValue(animation,'AnimType') !== 2)
        return badNative('Неожиданное движение в B3D.');
      const start = readPoint(animation,'AxisStart',world);
      const end = readPoint(animation,'AxisEnd',world);
      const origin = start.toArray(), delta = end.sub(start).toArray();
      const expected = groups.get(id)!.linearMotion!;
      if (!matches(origin, expected.origin) || !matches(delta, expected.delta) || !delta.some(Boolean))
        return badNative('Изменились ось или ход группы «' + id + '».');
      const slide: MeasuredSlide = { id, origin, delta, movingIds:[] };
      result.push(slide);
      active = [...parents,slide];
      found.add(id);
    }
    const key = properties.get('PERO_PANEL_ID') ?? properties.get('PERO_SOLID_ID');
    if (key) for (const slide of active) slide.movingIds.push(key);
    for (const part of nativeChild(node,'Objs')?.children ?? []) visit(part,world,active);
  }
  for (const root of readNativeModel(bytes).children) visit(root, new Matrix4(), []);
  if (wanted.size !== found.size) badNative('В B3D отсутствует заданное движение.');
  for (const slide of result) {
    const expected = wanted.get(slide.id)!;
    slide.movingIds.sort();
    if (!expected.size || expected.size !== slide.movingIds.length ||
        slide.movingIds.some(id=>!expected.delete(id)))
      badNative('Изменился состав подвижной группы «' + slide.id + '».');
  }
  return result;
}
