import {
  BufferGeometry, CylinderGeometry, Float32BufferAttribute, Group,
  Mesh, MeshStandardMaterial, type Object3D,
} from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Локальный образец «Линия». Все координаты в миллиметрах, +Y вверх, +Z к зрителю.
type Point = [number, number, number];
type Surface = 'panel' | 'interior' | 'metal';
const pitch = 193;
const column = 343.5;
export const travel = 305;

export function slide(drawer: Object3D, fraction: number) {
  drawer.position.z = travel * fraction;
}

function box(size: Point, center: Point, radius = 2) {
  // В Three r178 нормали RoundedBox зависят от пропорций. Берём единичный
  // куб и разносим центры скруглений, сохраняя радиус и нормали фаски.
  const shape = new RoundedBoxGeometry(1, 1, 1, 2, 0.1);
  const { position, normal } = shape.attributes;
  for (let i = 0; i < position.count; i++) {
    for (let axis = 0; axis < 3; axis++) {
      const sign = Math.sign(position.getComponent(i, axis));
      position.setComponent(i, axis, center[axis] + sign * (size[axis] / 2 - radius)
        + normal.getComponent(i, axis) * radius);
    }
  }
  return shape;
}

// Направление волокон задаём по длинной стороне заготовки, масштаб общий для всех деталей.
function board(size: Point, center: Point, radius = 2, shade = 1) {
  const shape = box(size, center, radius);
  const { position, uv, normal } = shape.attributes;
  const vertical = size[1] > size[0] && size[1] > size[2];
  const colors = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
    const side = Math.abs(normal.getX(i)) > 0.7;
    const flat = Math.abs(normal.getY(i)) > 0.7;
    const u = vertical && !flat ? y : side ? z : x;
    const v = flat || (side && vertical) ? z : vertical ? x : y;
    uv.setXY(i, (u + center[0] * 0.35) / 1600, (v + center[1] * 0.61) / 800);
    let occlusion = vertical && side ? 1 - 0.21 * Math.exp((y - 776) / 10) : 1;
    if (vertical && x * normal.getX(i) < 0) occlusion *= 0.22;
    colors.fill(shade * occlusion, i * 3, i * 3 + 3);
  }
  return shape.setAttribute('color', new Float32BufferAttribute(colors, 3));
}

// Собственный профиль фрезеровки, со скруглёнными кромками и затенением в пазах.
// У всех каннелюр один связный буфер, их рельеф виден даже при взгляде сверху.
function front(xOffset: number, yOffset: number) {
  const points: number[] = [], uv: number[] = [], colors: number[] = [], indices: number[] = [];
  const profile = [
    [0, 0, 0.28], [0.05, 0.9, 0.48], [0.09, 3.8, 0.83], [0.17, 5.3, 0.98],
    [0.32, 5.9, 1], [0.5, 6, 1], [0.68, 5.9, 1], [0.83, 5.3, 0.98],
    [0.91, 3.8, 0.83], [0.95, 0.9, 0.48],
  ];
  const rows = [-94, -93.8, -93, -91, -78, -37, -23, -12, -6, 0, 8, 25, 77, 89, 92, 93.5, 94];
  const flutes = 36;
  for (let i = 0; i <= flutes * profile.length; i++) {
    const [offset, relief, shade] = profile[i % profile.length];
    const x = 681 * ((Math.floor(i / profile.length) + offset) / flutes - 0.5);
    const handle = Math.exp(-Math.max(0, Math.abs(x - 6) - 87) / 13);
    for (const [j, y] of rows.entries()) {
      const edge = 94 - Math.abs(y);
      const z = 190 + Math.max(0, relief - (edge === 0 ? 6 : edge < 1 ? 1.3 : edge < 3 ? 0.25 : 0));
      const shadow = 1 - handle * 0.47 * Math.exp(-(((y + 13) / 14) ** 2));
      const shadeOfEdge = edge === 0 ? 0.07 : edge < 1 ? 0.5 : 1;
      const falloff = 1 - 0.12 * (x + xOffset) / 700 + 0.14 * (y + yOffset - 450) / 340;
      const ao = shade * shadow * shadeOfEdge * falloff * (1 - 0.35 * Math.exp((y - 94) / 9));
      points.push(x, y, z);
      colors.push(ao, ao, ao);
      uv.push((y + yOffset) / 1600, (x + xOffset + yOffset * 0.048) / 800);
      if (i && j) {
        const a = i * rows.length + j, b = a - rows.length;
        indices.push(b - 1, a - 1, a, b - 1, a, b);
      }
    }
  }
  const grooves = new BufferGeometry()
    .setAttribute('position', new Float32BufferAttribute(points, 3))
    .setAttribute('uv', new Float32BufferAttribute(uv, 2))
    .setAttribute('color', new Float32BufferAttribute(colors, 3))
    .setIndex(indices);
  grooves.computeVertexNormals();
  const backing = board([681, 188, 17], [0, 0, 181.5], 1.5, 0.1);
  backing.setIndex(Array.from({ length: backing.attributes.position.count }, (_, i) => i));
  return mergeGeometries([backing, grooves]);
}

function handle() {
  return mergeGeometries([
    box([192, 12, 12], [0, 0, 219], 4),
    ...[-76, 76].map(x => box([11, 11, 23], [x, 0, 204], 2)),
  ]);
}

function tray() {
  return mergeGeometries([
    board([644, 10, 350], [0, -70, -2], 1, 0.85),
    board([618, 127, 13], [0, -1.5, -170.5], 1.5, 0.76),
    ...[-315.5, 315.5].map(x => board([13, 127, 350], [x, -1.5, -2], 1.5, 0.91)),
  ]);
}

export const feet: Point[] = [];
for (const x of [-604, 604]) {
  for (const z of [-162, 134]) feet.push([x, 0, z]);
}

function stand() {
  const shapes: BufferGeometry[] = [
    ...[-162, 134].map(z => box([1208, 31, 21], [0, 152.5, z])),
    ...[-604, 604].map(x => box([21, 31, 296], [x, 152.5, -14])),
  ];
  for (const [x, , z] of feet) {
    shapes.push(new CylinderGeometry(18, 10, 168, 24).toNonIndexed().translate(x, 84, z));
  }
  return mergeGeometries(shapes);
}

function surface(name: Surface, geometry: BufferGeometry) {
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ vertexColors: name !== 'metal' }));
  mesh.name = name;
  return mesh;
}

export function selectablePart(hit: Object3D) {
  const id = hit.parent?.name;
  if (hit.name === 'interior' || (hit.name === 'metal' && id !== 'legs')) return null;
  return id ?? null;
}

export function createCabinet() {
  const model = new Group();
  function part(id: string, ...meshes: Mesh[]) {
    const group = new Group();
    group.name = id;
    group.add(...meshes);
    model.add(group);
    return group;
  }
  part('top', surface('panel', board([1400, 24, 426], [0, 788, -12], 4)));
  part('base', surface('panel', board([1384, 24, 416], [0, 180, -13], 3, 0.82)));
  part('divider', surface('panel', board([20, 584, 377], [0, 484, -19.5], 1, 0.14)));
  const back = board([1334, 584, 12], [0, 484, -215]);
  const { color, normal } = back.attributes;
  for (let i = 0; i < color.count; i++) {
    if (normal.getZ(i) > 0) color.setXYZ(i, 0.15, 0.15, 0.15);
  }
  part('back', surface('panel', back));
  for (const side of [-1, 1]) {
    part(side === -1 ? 'left' : 'right',
      surface('panel', board([21, 584, 392], [677.5 * side, 484, -25], 2.5)));
  }
  part('legs', surface('metal', stand()));
  const pull = handle(), interior = tray();
  for (let i = 0; i < 6; i++) {
    const x = i % 2 ? column : -column;
    const y = 677 - pitch * Math.floor(i / 2);
    const drawer = part(`drawer-${i + 1}`,
      surface('panel', front(x, y)), surface('metal', pull), surface('interior', interior));
    drawer.position.set(x, y, 0);
  }
  return model;
}
