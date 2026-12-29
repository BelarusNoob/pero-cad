import { projectClassifiedJointAxes, type projectApprovalAxes } from './approval-b3d-axes.js';
import { minimumTravel, roundoff, type Stock } from './approval-b3d-axes-clip.js';
import { coordinate, positioned, supported } from './approval-b3d-bounds.js';
import { roundedStock } from './approval-b3d-joint-rounded.js';
import { jointObstacle } from './approval-b3d-joint-solids.js';
import type { readApproval } from './approval-b3d-model.js';
import { catalogBoundsAndIndices } from './b3d-fastener-catalog.js';
import type { GeometryBudget } from './b3d-import-geometry.js';
import { measureB3dCatalogSurfaces, readB3dCatalogMeshGeometry, type B3dMeshBudget } from './b3d-triangle-mesh.js';
import { identity } from './frames.js';
import { nativeChild, nativeFrame, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

type Box = { min: Vec3; max: Vec3 };
type Model = ReturnType<typeof readApproval>;
export type JointProjection = ReturnType<typeof projectApprovalAxes> & {
  corners: Map<number, number>;
  obstacles: (Box & { uid: number })[];
  envelopes: Map<number, Box>;
  frames: Map<number, Frame>;
};

function reject(uid?: number): never {
  throw new Error(uid === undefined ? 'Неполная геометрия сборки.' : 'Геометрия объекта ' + uid + ' не подтверждена.');
}

// Локальные границы учитывают и головку, и каналы. Сетка может описывать только
// выступающую часть крепежа. Рёбра не являются объёмом, но проверяем формат записей.
function envelope(entry: NativeNode, budget: B3dMeshBudget): Box {
  const declared = catalogBoundsAndIndices(entry);
  if (!declared) return reject();
  const box = { min: [...declared.min], max: [...declared.max] };
  const mesh = nativeValue(entry, 'TriData');
  const edges = nativeValue(entry, 'Edges');
  if (nativeChild(entry, 'TriData')) {
    if (!Buffer.isBuffer(mesh)) return reject();
    const bounds = measureB3dCatalogSurfaces(entry, { origin: [0, 0, 0], rotation: identity }, budget);
    if (!bounds) return reject();
    // В 10.13 встречается Edges ровно из четырёх байтов. В этой проверке
    // одно слово не доказывает наличие или отсутствие рёбер. Для габарита
    // используем проверенные поверхности TriData, границы каталога и оси.
    // Если за словом идёт полезная нагрузка, её формат проверяет штатный декодер.
    if (nativeChild(entry, 'Edges')) {
      if (!Buffer.isBuffer(edges) || edges.length < 4) return reject();
      if (edges.length > 4) readB3dCatalogMeshGeometry(entry, budget, '10.13');
    }
    for (let k = 0; k < 3; k++) {
      box.min[k] = Math.min(box.min[k], bounds.min[k]);
      box.max[k] = Math.max(box.max[k], bounds.max[k]);
    }
  } else if (nativeChild(entry, 'Edges')) return reject();

  for (const hole of nativeChild(entry, 'Holes')?.children ?? []) {
    const start = ['X', 'Y', 'Z'].map(key => nativeValue(hole, key));
    const axis = ['DirX', 'DirY', 'DirZ'].map(key => nativeValue(hole, key));
    const depth = nativeValue(hole, 'Depth'), radius = nativeValue(hole, 'Radius');
    if (!start.every(coordinate) || !axis.every(coordinate) || !coordinate(depth) || !coordinate(radius) ||
        radius <= roundoff || depth <= minimumTravel) return reject();
    const norm = Math.hypot(...axis);
    if (Math.abs(norm - 1) > roundoff) return reject();
    for (let i = 0; i < 3; i++) {
      const delta = depth * axis[i];
      const end = start[i] + delta / norm;
      // Оба конца должны быть в исходных границах до учёта сетки и радиусов.
      // Проверяем запись и её нормализованное направление в расчёте осей.
      if (Math.min(start[i], start[i] + delta, end) < declared.min[i] - roundoff ||
          Math.max(start[i], start[i] + delta, end) > declared.max[i] + roundoff) return reject();
      // Проекция круглого сечения на i. Вдоль самой оси торец не удлиняется.
      const spread = radius * Math.hypot(axis[(i + 1) % 3], axis[(i + 2) % 3]) / norm;
      box.min[i] = Math.min(box.min[i], Math.min(start[i], end) - spread);
      box.max[i] = Math.max(box.max[i], Math.max(start[i], end) + spread);
    }
  }
  if (!box.min.every(coordinate) || !box.max.every(coordinate)) return reject();
  return { min: box.min as Vec3, max: box.max as Vec3 };
}

export function projectJointGeometry(model: Model): JointProjection {
  const { members, catalog, summary, tree } = model;
  if (summary.profile !== '10.13' || !tree.valid || summary.issues || summary.ownHoles ||
      summary.objects !== members.size || summary.worldAxes !== summary.holes) reject();
  const budget: GeometryBudget & B3dMeshBudget = {
    segments: 80_000, triangles: 800_000, holeChecks: 2_000_000, contourChecks: 4_000_000,
    edgeSegments: 120_000, bytes: 88 * 1024 * 1024,
  };
  const corners = new Map<number, number>(), rounded = new Map<number, Stock>();
  const frames = new Map<number, Frame>(), envelopes = new Map<number, Box>();
  const obstacles: JointProjection['obstacles'] = [];
  const byFastId = new Map<number, Box>();
  for (const [uid, { node, world, parent }] of members) {
    const type = nativeValue(node, 'Type');
    if (uid > 0x7fff_ffff || !positioned(node, world) || nativeChild(node, 'Holes') ||
        Math.abs(Math.hypot(...nativeFrame(node).rotation) - 1) > roundoff) reject(uid);
    if (parent !== undefined) {
      const owner = nativeValue(members.get(parent)?.node, 'Type');
      if (owner !== 1005 && owner !== 4001) reject(uid);
    }
    if (type === 2001 || type === 2004) {
      obstacles.push(jointObstacle(uid, node, type, world, budget));
      continue;
    }
    if (type !== 1005 && type !== 4001 && type !== 4002 && type !== 3001) reject(uid);
    if (!supported(node, type, model.animations)) reject(uid);
    if (type === 4002) {
      const data = nativeValue(node, 'Contour');
      if (!Buffer.isBuffer(data) || data.length < 4) reject(uid);
      const count = data.readUInt32LE();
      // Разрешены только 4 прямые или 4 прямые и 4 дуги без дополнительных данных.
      if ((count !== 4 && count !== 8) || data.length !== 4 + 4 * 33 + (count - 4) * 50) reject(uid);
      budget.segments -= count;
      if (budget.segments < 0) reject(uid);
      if (count === 8) {
        const { stock, radius } = roundedStock(uid, node, world);
        rounded.set(uid, stock);
        corners.set(uid, radius);
      } else corners.set(uid, 0);
    }
    if (type === 3001) {
      const id = nativeValue(node, 'FastID');
      if (typeof id !== 'number' || id > 0x7fff_ffff) reject(uid);
      let box = byFastId.get(id);
      if (!box) {
        const entry = catalog.get(id);
        if (!entry) reject(uid);
        try { box = envelope(entry, budget); }
        catch { reject(uid); }
        byFastId.set(id, box);
      }
      envelopes.set(uid, box);
      frames.set(uid, world);
    }
  }
  const axes = projectClassifiedJointAxes(model, { rounded, obstacles: new Set(obstacles.map(o => o.uid)) });
  if (axes.counts.usedPanels !== summary.panels || axes.counts.usedAxes !== summary.holes) reject();
  const projection = { ...axes, corners, obstacles, envelopes, frames };
  if (Buffer.byteLength(JSON.stringify(projection)) > 8 * 1024 * 1024) reject();
  return projection;
}
