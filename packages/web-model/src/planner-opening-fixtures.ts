import { line } from './contours.js';
import { geometryBounds } from './frames.js';
import type { PlannerRoom } from './planner-room-schema.js';
import type { PlannerWallSpan } from './planner-wall-graph.js';
import type { Frame, Group, Material, Solid, Vec2 } from './spec.js';

type FixtureMaterial = 'frame' | 'glass' | 'oak' | 'hardware';
type AddPiece = (id: string, role: string, name: string, material: FixtureMaterial,
  x: number, y: number, z: number, width: number, height: number, depth: number) => void;

function windowPieces(add: AddPiece, width: number, height: number, thickness: number) {
  const trim = Math.min(53, width / 8, height / 8);
  const depth = Math.min(76, thickness * .9);
  const recess = (thickness - depth) / 2;
  const outer: AddPiece = (id, role, name, material, x, y, z, w, h, d) =>
    add(id, 'room-window-' + role, name, material, x, y, z, w, h, d);
  const sashWidth = (width - 3 * trim) / 2;
  const sashHeight = height - 2 * trim;
  const profile = trim * .7;
  outer('left', 'frame', 'Левая стойка рамы', 'frame', 0, 0, recess, trim, height, depth);
  outer('right', 'frame', 'Правая стойка рамы', 'frame', width - trim, 0, recess, trim, height, depth);
  outer('top', 'frame', 'Верхняя перекладина рамы', 'frame', trim, height - trim, recess, width - 2 * trim, trim, depth);
  outer('bottom', 'frame', 'Нижняя перекладина рамы', 'frame', trim, 0, recess, width - 2 * trim, trim, depth);
  outer('post', 'post', 'Средняя стойка окна', 'frame', trim + sashWidth, trim, recess, trim, sashHeight, depth);

  const sashDepth = depth * .65, sashZ = (thickness - sashDepth) / 2;
  for (const [index, x] of [trim, 2 * trim + sashWidth].entries()) {
    const prefix = 'sash-' + (index + 1);
    outer(prefix + '-left', 'sash', 'Стойка створки', 'frame', x, trim, sashZ, profile, sashHeight, sashDepth);
    outer(prefix + '-right', 'sash', 'Стойка створки', 'frame', x + sashWidth - profile, trim, sashZ, profile, sashHeight, sashDepth);
    const lightWidth = sashWidth - 2 * profile;
    outer(prefix + '-bottom', 'sash', 'Перекладина створки', 'frame', x + profile, trim, sashZ, lightWidth, profile, sashDepth);
    outer(prefix + '-top', 'sash', 'Перекладина створки', 'frame', x + profile, height - trim - profile, sashZ, lightWidth, profile, sashDepth);
    const glass = Math.min(13, sashDepth * .45);
    outer(prefix + '-glass', 'glass', 'Стеклопакет', 'glass', x + profile, trim + profile,
      (thickness - glass) / 2, lightWidth, sashHeight - 2 * profile, glass);
  }
}

function doorPieces(add: AddPiece, width: number, height: number, thickness: number) {
  const trim = Math.min(42, width / 8, height / 8);
  const depth = Math.min(96, thickness * .96), recess = (thickness - depth) / 2;
  add('left', 'room-door-frame', 'Левая стойка коробки', 'frame', 0, 0, recess, trim, height, depth);
  add('right', 'room-door-frame', 'Правая стойка коробки', 'frame', width - trim, 0, recess, trim, height, depth);
  add('top', 'room-door-frame', 'Верхняя перекладина коробки', 'frame', trim, height - trim, recess, width - 2 * trim, trim, depth);
  const gap = Math.min(3, trim / 8);
  const leafWidth = width - 2 * (trim + gap), leafHeight = height - trim - 2 * gap;
  const leafDepth = Math.min(42, thickness * .55), leafZ = (thickness - leafDepth) / 2;
  add('leaf', 'room-door-leaf', 'Дубовое полотно', 'oak', trim + gap, gap, leafZ, leafWidth, leafHeight, leafDepth);

  // Рычажная ручка с квадратной розеткой, обе стороны полотна.
  const rosette = Math.min(46, leafHeight / 6, leafWidth / 6);
  const lever = Math.min(115, leafWidth * .4), stemDepth = Math.min(39, rosette * .85);
  const baseDepth = Math.min(6, stemDepth / 3), barDepth = Math.min(20, stemDepth * .6);
  const x = width - trim - gap - Math.min(90, leafWidth * .23), y = gap + Math.min(1010, leafHeight * .49);
  for (const [side, z] of [['inside', leafZ], ['outside', leafZ + leafDepth]] as const) {
    const inside = side === 'inside';
    const stem = rosette * .44, barHeight = rosette * .38;
    add(side + '-rosette', 'room-door-handle', 'Квадратная розетка', 'hardware', x - rosette / 2, y - rosette / 2,
      inside ? z - baseDepth : z, rosette, rosette, baseDepth);
    add(side + '-stem', 'room-door-handle', 'Основание ручки', 'hardware', x - stem / 2, y - stem / 2,
      inside ? z - baseDepth - stemDepth : z + baseDepth, stem, stem, stemDepth);
    add(side + '-lever', 'room-door-handle', 'Рычаг ручки', 'hardware', x - lever + stem / 2, y - barHeight / 2,
      inside ? z - baseDepth - stemDepth - barDepth : z + baseDepth + stemDepth, lever, barHeight, barDepth);
  }
}

export function plannerOpeningFixtures(room: PlannerRoom, spans: readonly PlannerWallSpan[], moduleId: string) {
  const groups: Group[] = [], solids: Solid[] = [];
  if (!room.openings.length) return { groups, solids, materials: [] as Material[] };
  const prefix = moduleId + '/fixtures/';
  const byWall = new Map(spans.map(span => [span.id, span]));
  for (const opening of [...room.openings].sort((a, b) => a.id < b.id ? -1 : 1)) {
    const span = byWall.get(opening.wall);
    if (!span) continue;
    const groupId = prefix + encodeURIComponent(JSON.stringify(opening.id));
    const isWindow = opening.kind === 'window';
    groups.push({ id: groupId, moduleId, parentId: moduleId + '/' + opening.wall,
      name: isWindow ? 'Окно' : 'Дверь', properties: { openingId: opening.id } });
    const [tx, tz] = span.tangent, [nx, nz] = span.outward;
    const yaw = Math.atan2(-tz, tx);
    const rotation: Frame['rotation'] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
    const add: AddPiece = (id, role, name, material, x, y, z, width, height, depth) => {
      const along = opening.offsetMm + x;
      const frame: Frame = { rotation, origin: [span.start.xMm + tx * along + nx * z,
        opening.bottomMm + y, span.start.zMm + tz * along + nz * z] };
      const corners: Vec2[] = [[0, 0], [width, 0], [width, height], [0, height]];
      const geometry: Solid['geometry'] = { kind: 'extrusion', height: depth,
        contours: [corners.map((corner, index) => line(corner, corners[(index + 1) % corners.length]))] };
      solids.push({ id: groupId + '/' + id, groupId, moduleId, name, role, materialId: prefix + material,
        frame, geometry, ...geometryBounds(geometry, frame) });
    };
    (isWindow ? windowPieces : doorPieces)(add, opening.widthMm, opening.heightMm, room.wallThicknessMm);
  }

  const materials: Material[] = [
    { id: prefix + 'frame', name: 'Матовый белый профиль', kind: 'component', color: '#e5e9e9', thickness: 1, unit: 'шт', roughness: .34 },
    { id: prefix + 'glass', name: 'Прозрачное стекло окон', kind: 'component', baseMaterialId: 'front-glass-clear-6',
      color: '#b3d2db', thickness: 6, unit: 'шт', roughness: .1 },
    { id: prefix + 'oak', name: 'Дверь из светлого дуба', kind: 'component', color: '#bd9e75', thickness: 42, unit: 'шт',
      texture: { image: 'pale-oak-grain', scaleMm: 580, scaleMmY: 930, rotationDeg: 90 } },
    { id: prefix + 'hardware', name: 'Сатинированная чёрная фурнитура', kind: 'metal', color: '#383e43', thickness: 1,
      unit: 'шт', roughness: .27 },
  ];
  const used = new Set(solids.map(piece => piece.materialId));
  return { groups, solids, materials: materials.filter(material => used.has(material.id)) };
}
