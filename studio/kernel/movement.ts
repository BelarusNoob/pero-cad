import { Matrix4, Quaternion, Vector3 } from 'three';
import { ApprovalImportTags } from '../../packages/web-model/src/b3d-approval-import.js';
import {
  badNative, nativeChild, nativeFrame, nativeProperties, nativeValue, readNativePreviewModel, type NativeNode,
} from '../../packages/web-model/src/native-artifact.js';
import type { Group, Scene, Vec3 } from '../../packages/web-model/src/spec.js';

type Slide = { origin: Vec3; delta: Vec3 };
type Rotation = { origin: Vec3; axis: Vec3; angleDegrees: number };
type MovingGroup = Group & { linearMotion?: Slide; rotationMotion?: Rotation };
type MovingParts = { id: string; movingIds: string[] };

function readPoint(animation: NativeNode, name: string, transform: Matrix4, tags: ApprovalImportTags) {
  const axis = nativeChild(animation, name);
  if (!axis || tags.get(axis)!==0 || axis.children.map(n=>n.name).join(',')!=='x,y,z' ||
      axis.children.some(n=>n.children.length || tags.get(n)!==5))
    return badNative('Неоднозначная ось движения.');
  const values = ['x', 'y', 'z'].map(key => nativeValue(axis, key));
  if (!values.every(v=>typeof v==='number' && Math.abs(v)<=1_000_000))
    return badNative('Неверные координаты движения.');
  return new Vector3(...values as Vec3).applyMatrix4(transform);
}

function matches(actual: Vec3, expected: Vec3) {
  return expected?.length === 3 && actual.every((v, i) => Math.abs(v - expected[i]) < 1e-6);
}

export function measureMotions(bytes: Buffer, scene: Scene) {
  const groups = new Map((scene.groups as MovingGroup[] | undefined)?.map(g => [g.id,g]));
  if (groups.size !== (scene.groups?.length ?? 0)) badNative('Повтор идентификатора группы.');
  const wanted = new Map<string, Set<string>>();
  for (const [id,g] of groups) {
    if (g.linearMotion && g.rotationMotion) badNative('У группы «'+id+'» два разных движения.');
    if (g.linearMotion || g.rotationMotion) wanted.set(id, new Set());
  }
  for (const part of [...scene.panels,...scene.solids ?? []]) {
    const seen = new Set<string>();
    for (let id = part.groupId; id; id = groups.get(id)?.parentId) {
      if (!groups.has(id) || seen.has(id)) badNative('Неверная вложенность групп у детали «' + part.id + '».');
      seen.add(id);
      wanted.get(id)?.add(part.id);
    }
  }

  const slides: (MovingParts & Slide)[] = [], rotations: (MovingParts & Rotation)[] = [];
  const found = new Set<string>();
  const tags = new ApprovalImportTags();
  function visit(node: NativeNode, transform: Matrix4, parents: MovingParts[]) {
    const frame = nativeFrame(node);
    const world = new Matrix4().compose(
      new Vector3(...frame.origin), new Quaternion(...frame.rotation), new Vector3(1,1,1),
    ).premultiply(transform);
    const properties = nativeProperties(node);
    const animation = nativeChild(node,'Anim');
    let active = parents;
    if (animation) {
      const rotating = nativeValue(animation,'AnimType') === 1;
      const shift = rotating ? nativeChild(animation,'Shift') : undefined;
      const fields = ['AnimType','AxisStart','AxisEnd',...(rotating ? ['Limit'] : []),...(shift ? ['Shift'] : [])];
      if (node.children.filter(n=>n.name==='Anim').length!==1 || tags.get(animation)!==0 ||
          animation.children.length!==fields.length || animation.children.some((c,i)=>c.name!==fields[i]) ||
          (shift && (tags.get(shift)!==5 || shift.children.length || !Object.is(shift.value,0))) ||
          tags.get(animation.children[0])!==3 || animation.children[0].children.length)
        return badNative('Лишние или неоднозначные поля движения.');
      const id = properties.get('PERO_GROUP_ID');
      if (!id || !wanted.has(id) || found.has(id) || nativeValue(node,'Type') !== 1005)
        return badNative('Неожиданное движение в B3D.');
      const start = readPoint(animation,'AxisStart',world,tags);
      const end = readPoint(animation,'AxisEnd',world,tags);
      const origin = start.toArray(), delta = end.sub(start).toArray();
      const group = groups.get(id)!;
      const membership: MovingParts = {id,movingIds:[]};
      if (rotating) {
        const angleDegrees = nativeValue(animation,'Limit');
        const expected = group.rotationMotion;
        if (!expected || tags.get(animation.children[3])!==5 || animation.children[3].children.length ||
            typeof angleDegrees!=='number' || !Number.isFinite(angleDegrees) ||
            Math.abs(angleDegrees)<.1 || Math.abs(angleDegrees)>360 || angleDegrees!==expected.angleDegrees ||
            Math.hypot(...delta)<1e-8 || !matches(origin,expected.origin) || !matches(delta,expected.axis) ||
            !matches(new Vector3(...delta).normalize().toArray(),new Vector3(...expected.axis).normalize().toArray()))
          return badNative('Изменились ось или угол поворота группы «' + id + '».');
        rotations.push({...membership,origin,axis:delta,angleDegrees});
      } else {
        const expected = group.linearMotion;
        if (!expected || nativeValue(animation,'AnimType')!==2 ||
            !matches(origin,expected.origin) || !matches(delta,expected.delta) || !delta.some(Boolean))
          return badNative('Изменились ось или ход группы «' + id + '».');
        slides.push({...membership,origin,delta});
      }
      active = [...parents,membership];
      found.add(id);
    }
    const key = properties.get('PERO_PANEL_ID') ?? properties.get('PERO_SOLID_ID');
    if (key) for (const moving of active) moving.movingIds.push(key);
    for (const part of nativeChild(node,'Objs')?.children ?? []) visit(part,world,active);
  }
  const {model,profile} = readNativePreviewModel(bytes,tags);
  for (const root of model.children) visit(root, new Matrix4(), []);
  if (profile!=='10.13' || tags.models!==1 || tags.animations!==found.size)
    badNative('Не подтверждены все движения в B3D.');
  if (wanted.size !== found.size) badNative('В B3D отсутствует заданное движение.');
  for (const {id,movingIds} of [...slides,...rotations]) {
    const expected = wanted.get(id)!;
    movingIds.sort();
    if (!expected.size || expected.size !== movingIds.length || movingIds.some(key=>!expected.delete(key)))
      badNative('Изменился состав подвижной группы «' + id + '».');
  }
  return {slides,rotations};
}

export function measureSlides(bytes:Buffer,scene:Scene) {
  return measureMotions(bytes,scene).slides;
}
