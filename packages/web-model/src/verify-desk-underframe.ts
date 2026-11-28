import type { DeskUnderframeProof } from './compound-desk-underframe.js';
import { readCompoundContactSurfaces } from './compound-geometry-mesh.js';
import { readGlbTriangles } from './glb-artifact.js';
import { modelError, type Scene, type Vec2 } from './spec.js';

const tolerance = .1;
const flatFloor = (y: number) => Math.abs(y) <= tolerance;
const cross = ([ax, az]: Vec2, [bx, bz]: Vec2, [cx, cz]: Vec2) => (bx - ax) * (cz - az) - (bz - az) * (cx - ax);

function footprint(points: Vec2[]) {
  const sorted = [...points].sort(([x, z], [otherX, otherZ]) => x - otherX || z - otherZ);
  const chain = (order: Vec2[]) => {
    const result: Vec2[] = [];
    for (const point of order) {
      while (result.length >= 2 && cross(result[result.length - 2], result[result.length - 1], point) <= 0) result.pop();
      result.push(point);
    }
    return result.slice(0, -1);
  };
  return [...chain(sorted), ...chain(sorted.reverse())];
}

/** Verify the geometry of the load path in the actual closed viewer mesh. This is not a load rating. */
export function verifyDeskUnderframe(scene: Scene, glb: Buffer, proof: DeskUnderframeProof) {
  const stock = [...scene.panels, ...(scene.solids ?? [])];
  function require(condition: unknown, reason: string): asserts condition {
    if (!condition) throw modelError('MODEL_INVALID', 'Проверка подстолья. ' + reason);
  }
  function part(owner: string, role: string) {
    const matches = stock.filter(member => member.moduleId === owner && member.role === role);
    require(matches.length === 1, 'Отдельная деталь узла «' + owner + '» отсутствует в выгрузке.');
    return matches[0];
  }
  const table = part(proof.worktopId, 'countertop'), rib = part(proof.ribId, 'stiffening-rib');
  const legs = proof.lowerIds.map(id => part(id, 'floor-support'));
  const uppers = proof.upperIds.map(id => part(id, 'upper-support'));
  const core = proof.worktopCoreId ? part(proof.worktopCoreId, 'worktop-core') : undefined;
  const extension = proof.ribExtensionId ? part(proof.ribExtensionId, 'stiffening-rib-extension') : undefined;
  const right = part(proof.rightBearingId, 'right-bearing');
  const body = core ?? table;
  require(new Set([...legs, ...uppers, rib, right, table, ...(core ? [core] : []), ...(extension ? [extension] : [])]
    .map(member => member.id)).size === 7 + Number(Boolean(core)) + Number(Boolean(extension)), 'Опоры повторно используют одну деталь.');
  const side = proof.along === 0 ? 2 : 0;
  const center = (member: typeof table, axis: number) => (member.min[axis] + member.max[axis]) / 2;
  const offset = Math.abs(center(table, side) - center(rib, side));
  require(offset <= .5 && (!extension || Math.abs(center(extension, side) - center(table, side)) <= .5),
    'Продольное ребро смещено от середины глубины столешницы.');
  const area = readCompoundContactSurfaces(scene, glb);
  const joints: { from: string; to: string; areaMm2: number }[] = [];
  function joint(from: typeof table, to: typeof table, axis: number = 1) {
    const direction = center(to, axis) >= center(from, axis) ? 1 : -1;
    const areaMm2 = area(from.id, to.id, axis, direction);
    require(areaMm2 > 1, 'Нет площадки контакта между «' + from.name + '» и «' + to.name + '».');
    joints.push({ from: from.id, to: to.id, areaMm2 });
  }
  if (core) joint(core, table);
  for (const leg of legs) {
    require(flatFloor(leg.min[1]) && leg.max[1] < body.min[1] - tolerance, 'Нижняя ножка должна заканчиваться у ребра.');
    joint(leg, rib);
  }
  for (const support of uppers) {
    require(support.min[1] > tolerance, 'Верхняя опора должна начинаться на ребре.');
    joint(rib, support);
    joint(support, body);
  }
  if (extension) joint(rib, extension, proof.along);
  const terminal = extension ?? rib;
  const cabinet = stock.filter(part => part.moduleId === proof.caseworkId);
  if (proof.ribWallPartIds) {
    const walls = cabinet.filter(part => proof.ribWallPartIds!.includes(part.id) &&
      ['side-l', 'side-r', 'back', 'partition'].includes(part.role ?? ''));
    require(walls.length === proof.ribWallPartIds.length && walls.length > 0,
      'В файле отсутствует наружная стенка тумбы для стыка с ребром.');
    require(!extension || extension.min[1] <= rib.min[1] + tolerance && extension.max[1] >= rib.max[1] - tolerance &&
      Math.abs(extension.min[side] - rib.min[side]) <= tolerance && Math.abs(extension.max[side] - rib.max[side]) <= tolerance,
    'Продолжение должно сохранять полную ширину и перекрывать высоту основного ребра.');
    joint(terminal, body);
    const seats = walls.map(wall => {
      const direction = center(wall, proof.along) >= center(terminal, proof.along) ? 1 : -1;
      return { from: terminal.id, to: wall.id, areaMm2: area(terminal.id, wall.id, proof.along, direction) };
    }).filter(row => row.areaMm2 > 1);
    require(seats.length > 0, 'Коробчатое ребро не имеет площадки контакта с наружной стенкой тумбы.');
    joints.push(...seats);
  } else joint(terminal, right, proof.along);
  joint(right, body);
  const contact = cabinet.map(part => ({ part, areaMm2: area(part.id, right.id, 1, 1) })).filter(row => row.areaMm2 > 1);
  require(contact.length > 0, 'Правая опора не опирается на тумбу.');
  joints.push(...contact.map(({ part, areaMm2 }) => ({ from: part.id, to: right.id, areaMm2 })));
  const bypass = stock.some(part => flatFloor(part.min[1]) && area(part.id, body.id, 1, 1) > 1);
  require(!bypass, 'Найдена напольная деталь с прямым выходом на столешницу.');
  const grounded = new Set([...legs, ...cabinet].filter(part => flatFloor(part.min[1])).map(part => part.id));
  const points: Vec2[] = [];
  const proved = new Set<string>();
  for (const { partId, triangle } of readGlbTriangles(glb, scene, undefined, grounded)) {
    if (!partId || !triangle.every(point => flatFloor(point[1]))) continue;
    proved.add(partId);
    points.push(...triangle.map(([x, , z]): Vec2 => [x, z]));
  }
  require(legs.every(leg => proved.has(leg.id)), 'Обе нижние ножки должны иметь отдельные площадки на полу.');
  const support = footprint(points), middle: Vec2 = [center(table, 0), center(table, 2)];
  require(support.length >= 3 && support.every((point, i) => cross(point, support[(i + 1) % support.length], middle) >= 0),
    'Проекция середины столешницы находится вне контура опирания.');
  return { ribOffsetMm: offset, contacts: joints, footprint: support };
}
