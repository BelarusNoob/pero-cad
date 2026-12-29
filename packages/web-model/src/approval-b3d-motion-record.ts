import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { requireAssembly as ensure, type Tags } from './approval-b3d-assembly-codec.js';
import { transformPath } from './contours.js';
import { geometryBounds } from './frames.js';
import { nativeChild, nativeContour, nativeFrame, nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';

type Movement = ApprovalScene['motions'][number];
const vector = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const xyz = ['x', 'y', 'z'];

export function motionJson(m: Movement) {
  const { id, kind } = m;
  ensure(typeof id === 'string' && /^[\p{L}\p{N}_~-][\p{L}\p{N}_.~-]{0,119}$/u.test(id));
  if (kind === 'slide') {
    ensure(vector(m.delta) && m.delta.some(Boolean));
    return JSON.stringify({ id, kind, delta: m.delta });
  }
  ensure(kind === 'hinge' && vector(m.pivot) && Number.isFinite(m.angle) && m.angle && Math.abs(m.angle) <= 2 * Math.PI);
  return JSON.stringify({ id, kind, pivot: m.pivot, angle: m.angle });
}

// Габарит воспроизводим из замкнутой геометрии самой группы, в том числе
// при обратном импорте без доступа к исходной редакции.
function partBounds(part: NativeNode) {
  const type = nativeValue(part, 'Type'), frame = nativeFrame(part);
  const contour = nativeContour(part, 'Contour', 4096);
  if (type === 2001) {
    const [orbit] = nativeContour(part, 'Trajectory', 1);
    ensure(orbit.type === 'circle' && orbit.center.every(v => v === 0) && orbit.radius > 0);
    const profile = transformPath(contour, ([x, y]) => [orbit.radius - x, y], true);
    return geometryBounds({ kind: 'turned', profile }, frame);
  }
  const height = nativeValue(part, type === 4002 ? 'Thick' : 'Thickness');
  ensure((type === 4002 || type === 2004) && typeof height === 'number' && height > 0 && Number.isFinite(height));
  return geometryBounds({ kind: 'extrusion', contours: [contour], height }, frame);
}

function axisFor(node: NativeNode, motion: Movement) {
  const props = nativeProperties(node), parts = nativeChild(node, 'Objs')!.children;
  ensure(props.get('PERO_SKETCH_ONLY') === '1' && props.get('PERO_GROUP_ID') === 'motion.' + motion.id &&
    props.get('PHOTO_MOTION_JSON') === motionJson(motion) && parts.length && props.size === parts.length + 3);
  const seen = new Set<string>();
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const part of parts) {
    const id = nativeProperties(part).get(nativeValue(part, 'Type') === 4002 ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID');
    ensure(id && !seen.has(id) && props.has('PHOTO_PART_' + id));
    seen.add(id);
    const bounds = partBounds(part);
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], bounds.min[i]);
      max[i] = Math.max(max[i], bounds.max[i]);
    }
  }
  ensure(min.every((v, i) => Number.isFinite(v) && Number.isFinite(max[i]) && max[i] > v));
  if (motion.kind === 'slide') {
    const start = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, max[2]];
    const end = start.map((v, i) => v + motion.delta[i]);
    ensure(end.every(Number.isFinite) && end.some((v, i) => v !== start[i]));
    return { start, end };
  }
  // В сцене поворот всегда вокруг +Y. В БАЗИС знак даёт направление
  // оси, а Limit задаёт положительную величину угла в градусах.
  // В PHOTO_MOTION_JSON координата −0 записывается как 0.
  const x = motion.pivot[0] + 0, z = motion.pivot[2] + 0, up = motion.angle > 0;
  return { start: [x, up ? min[1] : max[1], z], end: [x, up ? max[1] : min[1], z],
    degrees: Math.abs(motion.angle) * 180 / Math.PI };
}

export function animationNode(node: NativeNode, motion: Movement, tags: Tags) {
  const { start, end, degrees } = axisFor(node, motion);
  function add(name: string, value: number | undefined, tag: number, children: NativeNode[] = []) {
    const child = { name, value, children };
    tags.set(child, tag);
    return child;
  }
  const point = (name: string, values: number[]) =>
    add(name, undefined, 0, xyz.map((key, i) => add(key, values[i], 5)));
  return add('Anim', undefined, 0, [
    add('AnimType', motion.kind === 'slide' ? 2 : 1, 3), point('AxisStart', start), point('AxisEnd', end),
    // Без Shift БАЗИС 10 сам добавляет перенос при повороте двери.
    ...(degrees === undefined ? [] : [add('Limit', degrees, 5), add('Shift', 0, 5)]),
  ]);
}

// Читаем запись независимо от построителя, включая двоичные коды типов.
export function isApprovalAnimation(node: NativeNode, tags: Tags, format: 'current' | 'legacy' = 'current'): boolean {
  try {
    function check(n: NativeNode, tag: number, value: NativeNode['value'], names: string[] = []) {
      ensure(tags.get(n) === tag && Object.is(n.value, value) &&
        n.children.length === names.length && names.every((name, i) => n.children[i].name === name));
    }
    check(node, 0, undefined, ['Type', 'Name', 'ID', 'Trans', 'Params', 'Anim', 'JointLength', 'Objs']);
    check(node.children[0], 4, 1005);
    check(node.children[6], 5, 0);
    const raw = nativeProperties(node).get('PHOTO_MOTION_JSON');
    ensure(raw && raw.length <= 1024);
    const m: Movement = JSON.parse(raw);
    const { start, end, degrees } = axisFor(node, m);
    const anim = node.children[5];
    const rotation = format === 'legacy' ? ['Limit'] : ['Limit', 'Shift'];
    check(anim, 0, undefined, ['AnimType', 'AxisStart', 'AxisEnd', ...(m.kind === 'hinge' ? rotation : [])]);
    check(anim.children[0], 3, m.kind === 'hinge' ? 1 : 2);
    if (m.kind === 'hinge') {
      check(anim.children[3], 5, degrees);
      if (format === 'current') check(anim.children[4], 5, 0);
    }
    for (const [i, expected] of [start, end].entries()) {
      const axis = anim.children[i + 1];
      check(axis, 0, undefined, xyz);
      axis.children.forEach((v, k) => check(v, 5, expected[k]));
    }
    return true;
  } catch {
    return false;
  }
}
