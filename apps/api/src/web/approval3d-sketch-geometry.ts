import { Box3, Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { Frame, Group, Material, Scene, ScenePanel, Segment, Solid, Vec2, Vec3 } from '../../../../packages/web-model/src/spec.js';
import type { ApprovalScene, CarcassMember } from '../../../../scripts/approval3d/geometry.mjs';
import { sceneErrors } from '../../../../scripts/approval3d/geometry-schema.mjs';
import { initialView } from '../../../../scripts/approval3d/initial-view.mjs';
import { WebError } from './types.js';

type Part = ApprovalScene['parts'][number];
type SketchPart = ScenePanel | Solid;
type SketchScene = Scene & { explicitGroupFrames: true; sketchView: ReturnType<typeof initialView> };
type Identity = Pick<SketchPart, 'id' | 'sourcePartId' | 'moduleId' | 'groupId' | 'name' | 'materialId'>;
type Details = {
  panels: number; solids: number; groups: number; roundedContours: number; visualOnlyRadii: number;
  maxRadiusMm: number; turnedProfiles: number; profileErrorMm: number; extrudedBoxes: number;
};
const moduleId = 'sketch';
const name = 'ЭСКИЗ для согласования. Без крепежа и присадки. Скругления только по контуру';
const axis = (i: number) => new Vector3().setComponent(i, 1);
const axes = [0, 1, 2] as const;
const toArray = (v: Vector3): Vec3 => v.toArray();
const bounds = (box: Box3) => ({ min: toArray(box.min), max: toArray(box.max) });
const groupId = (motion?: string) => motion ? 'motion.' + motion : 'fixed';

function checkText(id: string, label?: string) {
  if (!/^[\p{L}\p{N}_~-][\p{L}\p{N}_.~-]{0,119}$/u.test(id) ||
      (label !== undefined && (!/^[\p{L}\p{N} ()№.,_+«»"’'×%–—-]{1,140}$/u.test(label) || !label.trim())))
    throw new WebError(422, 'Проверьте длину и символы названий и идентификаторов эскиза.');
}

function groupsFor(source: ApprovalScene) {
  const groups = new Map<string, Group & { properties: Record<string, string> }>();
  function add(id: string, name: string, properties: Record<string, string>) {
    groups.set(id, { id, moduleId, name, translation: [0, 0, 0], properties: { PERO_SKETCH_ONLY: '1', ...properties } });
  }
  if (source.parts.some(p => !p.motion)) add(groupId(), 'Неподвижные детали', { PHOTO_FIXED: 'true' });
  for (const m of source.motions) {
    checkText(m.id, m.name);
    const { id, kind } = m;
    const move = kind === 'slide' ? { id, kind, delta: m.delta } : { id, kind, pivot: m.pivot, angle: m.angle };
    add(groupId(id), m.name, { PHOTO_MOTION_JSON: JSON.stringify(move) });
  }
  return groups;
}

function ring(points: Vec2[]): Segment[] {
  return points.map((start, i) => ({ type: 'line', start, end: points[(i + 1) % points.length] }));
}

function rectangle(w: number, h: number, r: number): Segment[] {
  if (!r) return ring([[0, 0], [w, 0], [w, h], [0, h]]);
  const path: Segment[] = [];
  function corner(start: Vec2, end: Vec2, center: Vec2, next: Vec2) {
    path.push({ type: 'arc', start, end, center, clockwise: false });
    // При предельном радиусе две или все четыре дуги стыкуются напрямую.
    if (end[0] !== next[0] || end[1] !== next[1]) path.push({ type: 'line', start: end, end: next });
  }
  corner([w-r, 0], [w, r], [w-r, r], [w, h-r]);
  corner([w, h-r], [w-r, h], [w-r, h-r], [r, h]);
  corner([r, h], [0, h-r], [r, h-r], [0, r]);
  corner([0, r], [r, 0], [r, r], [w-r, 0]);
  return path;
}

function frame(center: Vec3, rotation: Quaternion, offset: Vec3): Frame {
  return { origin: toArray(new Vector3(...offset).applyQuaternion(rotation).add(new Vector3(...center))),
    rotation: rotation.toArray() };
}

function boxPart(p: Part, base: Identity, turn: Quaternion, grain: number, details: Details, member?: CarcassMember): SketchPart {
  const { size, center, radius = 0 } = p;
  const shortest = Math.min(...size);
  // У узкой полки ширина может быть меньше толщины плиты.
  if (member?.axis === grain)
    throw new WebError(422, 'Волокна направлены по толщине плиты корпуса. Уточните направление текстуры детали ' + p.id + '.');
  const normal = member?.axis ?? axes.find(i => i !== grain && size[i] === shortest);
  const handle = p.role === 'handle';
  const extrusion = handle || normal === undefined;
  if (!handle && extrusion) details.extrudedBoxes++;
  // Для ручек лицевая плоскость XY. У декора с волокнами поперёк
  // наименьшего размера оставляем фактическую плоскость его широких граней.
  const n = handle ? 2 : normal ?? grain;
  const u = extrusion ? (n + 1) % 3 : grain;
  const v = 3 - n - u;
  const width = size[u], height = size[v], thickness = size[n];
  const x = axis(u).applyQuaternion(turn), y = axis(v).applyQuaternion(turn);
  const z = x.clone().cross(y);
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z)).normalize();
  const pose = frame(center, rotation, [-width / 2, -height / 2, -thickness / 2]);
  if (radius > 0) {
    details.roundedContours++;
    details.maxRadiusMm = Math.max(details.maxRadiusMm, radius);
  } else if (p.radius === undefined && Math.min(1.05, shortest * .12) > 0) details.visualOnlyRadii++;
  // Опорная функция скруглённого прямоугольника равна сумме проекций
  // внутреннего прямоугольника и диска. Пустые углы не входят в габарит.
  const extent = new Vector3();
  for (const i of axes) {
    const a = x.getComponent(i), b = y.getComponent(i);
    extent.setComponent(i, Math.abs(a) * (width / 2 - radius) + Math.abs(b) * (height / 2 - radius) +
      radius * Math.hypot(a, b) + Math.abs(z.getComponent(i)) * thickness / 2);
  }
  const limits = bounds(new Box3().setFromCenterAndSize(new Vector3(...center), extent.multiplyScalar(2)));
  const contours = [rectangle(width, height, radius)];
  if (extrusion) return { ...base, ...limits, frame: pose, geometry: { kind: 'extrusion', contours, height: thickness } };
  return { ...base, ...limits, plane: 'xy', role: 'panel', frame: { ...pose, width, height, thickness },
    contours, edges: [], holes: [] };
}

function prism(p: Part, base: Identity, turn: Quaternion): Solid {
  const height = p.size[1];
  const box = new Box3(), center = new Vector3(...p.center);
  const points = p.outline!;
  for (const [x, z] of points) {
    for (const y of [-height / 2, height / 2]) box.expandByPoint(new Vector3(x, y, z).applyQuaternion(turn).add(center));
  }
  // Координаты контура XZ сохраняются, положительная ось выдавливания направлена вниз.
  const rotation = turn.clone().multiply(new Quaternion().setFromAxisAngle(axis(0), Math.PI / 2));
  return { ...base, ...bounds(box), frame: frame(p.center, rotation, [0, 0, -height / 2]),
    geometry: { kind: 'extrusion', height, contours: [ring(points)] } };
}

function meridian(radius: number, half: number, details: Details): Vec2[] {
  // После масштабирования единичной окружности ошибка хорды не больше
  // max(a,b) * (1 - cos(π/(2N))) ≤ max(a,b) * π²/(8N²). Половина допуска
  // на каждую сторону обеспечивает точность полного габарита до 0,001 мм.
  const scale = Math.max(radius, half);
  const count = 2 * Math.ceil(Math.PI / 2 * Math.sqrt(scale / (8 * .0005)));
  if (count > 1024) throw new WebError(422, 'Размер тела вращения превышает предел точности профиля эскиза.');
  details.turnedProfiles++;
  details.profileErrorMm = Math.max(details.profileErrorMm, scale * Math.PI ** 2 / (8 * count ** 2));
  return Array.from({ length: count + 1 }, (_, i): Vec2 => {
    if (!i) return [0, 0];
    if (i === count) return [0, 2 * half];
    if (2 * i === count) return [radius, half];
    const angle = Math.PI * i / count;
    return [radius * Math.sin(angle), half * (1 - Math.cos(angle))];
  });
}

function roundPart(p: Part, base: Identity, turn: Quaternion, details: Details): Solid {
  const [x, y, z] = p.size;
  const cylinder = p.shape === 'cylinder';
  if (x !== (cylinder ? z : y)) throw new WebError(422, 'Для экспорта требуется круговое сечение тела вращения.');
  const height = cylinder ? y : z, radius = x / 2;
  const rotation = cylinder ? turn.clone().multiply(new Quaternion().setFromAxisAngle(axis(0), -Math.PI / 2)) : turn;
  const pose = frame(p.center, rotation, [0, 0, -height / 2]);
  const points: Vec2[] = cylinder ? [[radius, 0], [radius, height]] : meridian(radius, height / 2, details);
  const [a, b, normal] = axes.map(i => axis(i).applyQuaternion(rotation));
  const box = new Box3();
  // На каждой хорде оба предела проекции линейны. Проверяем окружности во всех вершинах.
  for (const i of axes) {
    const spread = Math.hypot(a.getComponent(i), b.getComponent(i));
    for (const [r, h] of points) {
      const center = pose.origin[i] + h * normal.getComponent(i);
      box.min.setComponent(i, Math.min(box.min.getComponent(i), center - r * spread));
      box.max.setComponent(i, Math.max(box.max.getComponent(i), center + r * spread));
    }
  }
  return { ...base, ...bounds(box), frame: pose, geometry: cylinder
    ? { kind: 'revolution', height, bottomRadius: radius, topRadius: radius }
    : { kind: 'turned', profile: ring(points) } };
}

export function sketchGeometry(source: ApprovalScene, members?: CarcassMember[]): { scene: SketchScene; details: Details } {
  if (sceneErrors(source).length) throw new WebError(422, 'Проверьте форму, радиус, материал и движение деталей эскиза.');
  const groups = groupsFor(source);
  const carcass = new Map(members?.map(member => [member.partId, member]));
  const details: Details = { panels: 0, solids: 0, groups: groups.size, roundedContours: 0, visualOnlyRadii: 0,
    maxRadiusMm: 0, turnedProfiles: 0, profileErrorMm: 0, extrudedBoxes: 0 };
  const materials = new Map<string, Material>();
  const panels: ScenePanel[] = [], solids: Solid[] = [];
  const total = new Box3();
  let segments = 0;
  for (const p of source.parts) {
    checkText(p.id, p.name);
    checkText(p.material);
    if (Math.min(...p.size) <= 1e-6 || Math.max(...p.size) > 1e6)
      throw new WebError(422, 'Размер детали выходит за допустимые пределы эскиза.');
    const { color, texture, roughness } = source.materials[p.material];
    materials.set(p.material, { id: p.material, name: 'Эскиз ' + p.material + ' ' + color,
      kind: 'component', unit: 'шт', thickness: 0, color, roughness, appearanceEstimate: true });
    const group = groups.get(groupId(p.motion))!;
    const grain = p.grain ? 'xyz'.indexOf(p.grain) : p.size.indexOf(Math.max(...p.size));
    group.properties['PHOTO_PART_' + p.id] = JSON.stringify({ grain: 'xyz'[grain], radius: p.radius, texture, roughness, role: p.role });
    // PERO_PANEL_ID или PERO_SOLID_ID сохраняет исходный ключ целиком.
    // Дублирующее поле PERO_ORIGIN_PART_ID допускает только ASCII.
    const base = { id: p.id, moduleId, groupId: group.id, name: p.name, materialId: p.material,
      ...(/^[a-zA-Z0-9._~-]+$/.test(p.id) ? { sourcePartId: p.id } : {}) };
    const turn = new Quaternion().setFromEuler(new Euler(...(p.rotation ?? [0, 0, 0]), 'XYZ'));
    const part = p.shape === 'prism' ? prism(p, base, turn)
      : p.shape === 'cylinder' || p.shape === 'sphere' ? roundPart(p, base, turn, details)
      : boxPart(p, base, turn, grain, details, carcass.get(p.id));
    if ('geometry' in part) {
      const shape = part.geometry;
      segments += shape.kind === 'turned' ? shape.profile.length : shape.kind === 'extrusion' ? shape.contours[0].length : 4;
      solids.push(part);
    } else {
      segments += part.contours![0].length;
      panels.push(part);
    }
    if (segments > 100_000) throw new WebError(422, 'Слишком много участков контура для одного эскиза.');
    total.expandByPoint(new Vector3(...part.min));
    total.expandByPoint(new Vector3(...part.max));
  }
  details.panels = panels.length;
  details.solids = solids.length;
  return { scene: { name, units: 'mm', explicitGroupFrames: true, sketchView: initialView(source), modules: [{ id: moduleId, name }],
    groups: [...groups.values()], materials: [...materials.values()], panels, solids, bounds: bounds(total) }, details };
}
