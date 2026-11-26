import assert from 'node:assert/strict';
import { Box3, Ray, Triangle, Vector3 } from 'three';
import { nativeChild, nativeContour, nativeValue, readNativeArtifact } from '../../packages/web-model/src/native-artifact.ts';

const probeRadius = 9;
const clearEntry = 21;
const minimumLip = 6;
const minimumEnd = 20;
const vertices = triangle => [triangle.a, triangle.b, triangle.c];
const near = (value, expected, tolerance = .07) => Number.isFinite(value) && Math.abs(value - expected) <= tolerance;

export function firstSurface(triangles, from, direction) {
  const ray = new Ray(new Vector3(...from), new Vector3(...direction)), point = new Vector3();
  let hit;
  for (const triangle of triangles) {
    if (!ray.intersectTriangle(triangle.a, triangle.b, triangle.c, false, point)) continue;
    const distance = point.distanceTo(ray.origin);
    if (!hit || distance < hit.distance) hit = { point: point.clone(), normal: triangle.getNormal(new Vector3()), distance };
  }
  return hit;
}

function nativeGrip(part) {
  assert(part?.kind === 'panel' && nativeValue(part.node, 'Type') === 4002, 'Отсутствует нативный фасад.');
  const grips = nativeChild(part.node, 'Cuts')?.children.filter(cut => nativeValue(cut, 'Sign') === 'PERO_MILLING_V1:finger-pull') ?? [];
  assert.equal(grips.length, 1, 'Нужна ровно одна нативная фрезеровка захвата.');
  const path = nativeContour(grips[0], 'Trajectory'), profile = nativeContour(grips[0], 'Contour');
  assert(path.length === 1 && path[0].type === 'line' && profile.length >= 3 && profile.every(segment => segment.type === 'line'),
    'Захват должен иметь траекторию вдоль торца и замкнутое сечение.');
  const { start: [u, v], end: [U, V] } = path[0];
  const length = Math.hypot(U - u, V - v);
  assert(length > 2 * probeRadius + 26.05, 'Захват слишком короткий.');
  const point = (x, y, z) => new Vector3(x, y, z).applyMatrix4(part.world);
  return { length, stock: nativeValue(part.node, 'Thick'), material: part.properties.get('PERO_MATERIAL_ID'),
    ends: [point(u, v, 0), point(U, V, 0)],
    profile: profile.map(({ start: [offset, normal] }) => point(u - (V - v) * offset / length, v + (U - u) * offset / length, normal)) };
}

function atHeight(profile, y) {
  const boundaries = profile.flatMap(([d, a], i) => {
    const [D, b] = profile[(i + 1) % profile.length];
    return a <= y && y < b || b <= y && y < a ? [d + (D - d) * (y - a) / (b - a)] : [];
  }).sort((a, b) => a - b);
  assert.equal(boundaries.length, 2, 'Сечение не образует одну выемку.');
  return boundaries[0];
}

function section(drawer, triangles, cut, rotate) {
  const bounds = new Box3().setFromPoints(triangles.flatMap(triangle => vertices(triangle).map(rotate)));
  const stock = bounds.max.z - bounds.min.z;
  assert(near(cut.stock, stock) && cut.material === drawer.materialId, 'Изменились материал или толщина фасада.');
  const origin = new Vector3(0, bounds.max.y, bounds.min.z), project = point => rotate(point).sub(origin);
  const [a, b] = cut.ends.map(project).sort((a, b) => a.x - b.x);
  const profile = cut.profile.map(point => { const p = project(point); return [p.z, p.y]; });
  const depth = -Math.min(...profile.map(([, y]) => y));
  assert(near(b.x - a.x, cut.length) && near(a.y, b.y) && Math.min(a.x - bounds.min.x, bounds.max.x - b.x) >= minimumEnd - .07,
    'Изменилась направляющая выборки или длина целого материала у концов.');
  assert(profile.some(([, y]) => y > .04) && depth > 10 &&
    Math.min(...profile.map(([z]) => z)) >= minimumLip - .07 && Math.max(...profile.map(([z]) => z)) >= stock - .05,
  'Паз должен выходить сзади, оставлять наружную губу и пересекать верхний торец.');
  const x = (a.x + b.x) / 2;
  const lipY = -Math.min(probeRadius + 1, depth - probeRadius - 2), lip = atHeight(profile, lipY);
  assert(lipY <= -probeRadius && lip >= minimumLip - .07, 'Недостаточно материала для зацепа.');
  const mesh = triangles.map(t => new Triangle(...vertices(t).map(project)));
  const probes = [.12, .30, .50, .69].map(fraction => {
    const y = -depth * fraction, nativeMm = atHeight(profile, y);
    const glbMm = firstSurface(mesh, [x, y, stock + 2], [0, 0, -1])?.point.z;
    assert(near(glbMm, nativeMm), 'Сечение B3D расходится с треугольниками GLB.');
    return { y, nativeMm, glbMm };
  });
  assert(near(firstSurface(mesh, [x, lipY, -5], [0, 0, 1])?.point.z, 0) &&
    near(firstSurface(mesh, [x, -depth - 1, stock + 5], [0, 0, -1])?.point.z, stock), 'Наружная губа или материал ниже захвата отсутствуют.');
  return { project, stock, x, lip, lipY, depth, probes };
}

function positions(meshes, moving, track, pose, { project, x, stock }) {
  const target = track.offset.clone().multiplyScalar(pose - track.motion.base), placed = new Map();
  for (const [id, triangles] of meshes) {
    const part = moving.get(id), amount = part?.motion.id === track.motion.id ? pose : 0;
    const shift = part ? part.offset.clone().multiplyScalar(amount - part.motion.base).sub(target) : target.clone().negate();
    const point = vertex => project(vertex.clone().add(shift));
    const bounds = new Box3().setFromPoints(triangles.flatMap(t => vertices(t).map(point)));
    if (bounds.min.x > x + probeRadius + 16 || bounds.max.x < x - probeRadius - 16 || bounds.min.y > 45 || bounds.max.y < -43 ||
        bounds.max.z < -29 || bounds.min.z > Math.max(stock + 28, 52)) continue;
    placed.set(id, triangles.map(t => new Triangle(...vertices(t).map(point))));
  }
  return placed;
}

function approachPath(entry, lip, y) {
  const raised = entry / 2, behind = lip + probeRadius + .75;
  const arc = Array.from({ length: 13 }, (_, i) => {
    const angle = i * Math.PI / 24;
    return [behind - probeRadius * (1 - Math.sin(angle)), raised - probeRadius * (1 - Math.cos(angle))];
  });
  return [[-26, raised], ...arc, [behind, y], [lip + probeRadius, y]];
}

function sweepClearance(triangles, x, route) {
  let minimum = Infinity, approach = Infinity;
  const point = new Vector3(), nearest = new Vector3();
  for (let i = 1; i < route.length; i++) {
    const [a, b] = route.slice(i - 1, i + 1).map(([z, y]) => new Vector3(x, y, z));
    const count = Math.max(1, Math.ceil(a.distanceTo(b) * 5));
    for (let j = 0; j <= count; j++) {
      point.lerpVectors(a, b, j / count);
      for (const triangle of triangles) {
        const distance = triangle.closestPointToPoint(point, nearest).distanceTo(point) - probeRadius;
        minimum = Math.min(minimum, distance);
        if (i < route.length - 1) approach = Math.min(approach, distance);
      }
    }
  }
  return { minimum, approach };
}

function access(placed, id, { x, lip, lipY }) {
  const mesh = [...placed.values()].flat(), panel = placed.get(id);
  assert(panel, 'Missing drawer in the exported pose.');
  return [x - 13, x + 13].map(axis => {
    const gap = Math.min(...[.5, 4, 8, 12, 16, 20, 24, 28].filter(z => z <= lip + 2)
      .map(z => firstSurface(mesh, [axis, .02, z], [0, 1, 0])?.point.y ?? Infinity));
    assert(gap >= clearEntry - .03, 'Просвет над захватом меньше 21 мм.');
    const route = approachPath(Math.max(clearEntry, Math.min(gap, 26)), lip, lipY);
    const { minimum, approach } = sweepClearance(mesh, axis, route);
    const contact = firstSurface(panel, [axis, lipY, lip + probeRadius], [0, 0, -1]);
    assert(minimum >= -.035 && approach > .20, 'Проба Ø18 мм касается меша на пути к захвату.');
    assert(near(contact?.point.z, lip) && contact.normal.z > .98, 'У готовой детали нет удерживающей обратной поверхности.');
    return { axis, gapMm: Number.isFinite(gap) ? gap : null, minimumClearanceMm: minimum, approachClearanceMm: approach, normalZ: contact.normal.z };
  });
}

/** Read real rear cuts and test a physical finger envelope in closed and open poses. */
export function verifyRearGrips({ scene, native, meshes, drawerCount }) {
  const drawers = [], panels = readNativeArtifact(native), moving = new Map();
  try {
    for (const motion of scene.motions ?? []) {
      if (motion.kind !== 'drawer') continue;
      assert(!motion.requiresOpen?.length && [0, 1].includes(motion.base), 'Нужна самостоятельная траектория ящика.');
      for (const track of motion.tracks) {
        const offset = new Vector3(...track.offset ?? []);
        assert(track.type === 'slide' && offset.length() > 0 && Math.abs(offset.y) < .001, 'Нужна горизонтальная траектория ящика.');
        for (const id of track.partIds) {
          assert(meshes.has(id) && !moving.has(id), 'Часть траектории отсутствует или назначена дважды.');
          moving.set(id, { offset, motion });
        }
      }
    }
    const fronts = scene.panels.filter(panel => panel.role === 'drawer-front');
    assert.equal(fronts.length, drawerCount);
    const tracks = fronts.map(front => moving.get(front.id));
    assert(tracks.every(Boolean) && new Set(tracks.map(track => track.motion.id)).size === drawerCount, 'Ящики должны открываться независимо.');
    assert(!(scene.motionWarnings ?? []).some(warning => tracks.some(track => warning.motionId === track.motion.id)), 'Зафиксировано пересечение траектории ящика.');
    for (const front of fronts) {
      const track = moving.get(front.id), cut = nativeGrip(panels.get(front.id));
      const back = track.offset.clone().normalize().negate(), right = new Vector3(0, 1, 0).cross(back).normalize();
      const rotate = point => new Vector3(point.dot(right), point.y, point.dot(back));
      const profile = section(front, meshes.get(front.id), cut, rotate);
      const [closed, open] = [0, 1].map(pose => access(positions(meshes, moving, track, pose, profile), front.id, profile));
      drawers.push({ id: front.id, travelMm: track.offset.length(), lengthMm: cut.length, depthBelowTopMm: profile.depth,
        retainedLipMm: profile.lip, sectionAgreement: profile.probes, closed, open });
    }
  } catch (error) {
    return { pass: false, drawers, reason: error.message };
  }
  return { pass: true, drawers };
}
