import { clipAxis, minimumTravel, roundoff, type Axis, type Hit, type Stock } from './approval-b3d-axes-clip.js';
import { isDeepStrictEqual } from 'node:util';
import { confirmNativeFrames, confirmNativeHits } from './approval-b3d-axes-native.js';
import { coordinate, groupTypes, positioned, supported } from './approval-b3d-bounds.js';
import { readApproval } from './approval-b3d-model.js';
import { catalogBoundsAndIndices, entryFields } from './b3d-fastener-catalog.js';
import { nativeChild, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame, Vec2, Vec3 } from './spec.js';

const treatments = ['Butts', 'Cuts', 'Plastics'];
const holeFields = new Set(['X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ', 'Depth', 'Radius', 'DrillMode', 'Tag']);
const mirrored = (n: NativeNode) => ['Symmetrize', 'Symmetrized'].some(key => {
  const prop = nativeChild(n, key);
  return prop && (prop.value !== false || prop.children.length);
});

function blank(uid: number, node: NativeNode, world: Frame): Stock | undefined {
  if (['Bent', 'BentContour', 'BentDirection', 'Objs'].some(key => nativeChild(node, key)) ||
      nativeChild(node, 'Contour')?.children.length || nativeChild(node, 'Thick')?.children.length) return;
  const processed = treatments.some(key => {
    const list = nativeChild(node, key);
    return list && (list.value !== undefined || list.children.length > 0);
  });
  try {
    const thickness = nativeValue(node, 'Thick'), contour = nativeContour(node, 'Contour', 4);
    if (!coordinate(thickness) || thickness <= minimumTravel || contour.length !== 4) return;
    const points: Vec2[] = [];
    for (const edge of contour) {
      if (edge.type !== 'line' || !edge.start.every(coordinate) || !edge.end.every(coordinate)) return;
      points.push(edge.start, edge.end);
    }
    const u = points.map(p => p[0]), v = points.map(p => p[1]);
    const min: Vec3 = [Math.min(...u), Math.min(...v), 0], max: Vec3 = [Math.max(...u), Math.max(...v), thickness];
    if (max[0] - min[0] <= minimumTravel || max[1] - min[1] <= minimumTravel) return;

    // Два бита номера угла задают выбор минимума или максимума U и V.
    // Концы стороны различаются ровно одним битом. Направление произвольно.
    const corners: number[] = [], adjusted: Stock['adjusted'] = [];
    for (const point of points) {
      let corner = 0;
      for (let i = 0; i < 2; i++) {
        const value = point[i];
        const high = max[i] - value <= roundoff;
        if (high) corner |= 1 << i;
        else if (value - min[i] > roundoff) return;
        const face = high ? max[i] : min[i];
        if (value !== face) adjusted.push([i, face]);
      }
      corners.push(corner);
    }
    const sides = new Set<number>();
    for (let i = 0; i < corners.length; i += 2) {
      const a = corners[i], b = corners[i + 1], change = a ^ b;
      if (change !== 1 && change !== 2) return;
      sides.add(4 * Math.min(a, b) + Math.max(a, b));
    }
    if (sides.size === 4) return { panel: { uid, min, max, ...world, processed }, adjusted };
  } catch {
    // Непрочитанный контур остаётся в числе пропущенных панелей.
  }
}

// Установка с THole может не иметь сетки. Для её осей нужны однозначная
// ссылка, поза владельца и определения из самой записи каталога.
function validHoles(node: NativeNode) {
  const list = nativeChild(node, 'Holes');
  return !list || (list.value === undefined && list.children.every(h => h.name === 'Hole'));
}

function knownCatalogField({ name, value, children }: NativeNode) {
  if (name === 'Vis') return value === true && !children.length;
  if (name === 'Holes') return value === undefined;
  if (!entryFields.has(name) || children.length) return false;
  switch (name) {
    case 'DatumMode': return value === 1 || value === 2 || value === 3 || value === 5;
    case 'ParamType': return value === 1 || value === 2 || value === 3 || value === 5 || value === 6;
    case 'SalonType': return value === 0 || value === 2;
    case 'Symmetrize': return value === false;
    case 'ParData': return value === undefined;
    case 'TriData': case 'Edges': return Buffer.isBuffer(value);
    case 'Name': return typeof value === 'string';
    default: return Number.isFinite(value);
  }
}

function validPanelProperties(node: NativeNode) {
  const direction = nativeValue(node, 'TexDir'), angle = nativeValue(node, 'TexAngle'), width = nativeValue(node, 'MtWidth');
  return (direction === undefined || (typeof direction === 'number' && Number.isSafeInteger(direction) && direction >= 0)) &&
    (angle === undefined || coordinate(angle)) && (width === undefined || (coordinate(width) && width >= 0));
}

// Только для проверки стыков. Дополнительные формы подтверждаются по исходному дереву
// до расчёта отрезков. Обычная и нативная карты работают без этих дополнений.
type JointShapes = { rounded: ReadonlyMap<number, Stock>; obstacles: ReadonlySet<number> };

function collect({ members, catalog, summary, tree, animations }: ReturnType<typeof readApproval>, shapes?: JointShapes) {
  if (!tree.valid || summary.duplicates || summary.misplaced || summary.objects !== members.size)
    throw new Error('Неоднозначное дерево объектов B3D.');
  const warnings = new Set<string>();
  const blanks: Stock[] = [], axes: Axis[] = [];
  const groups = new Set<number>(), linked = new Set<number>();
  for (const [id, entry] of catalog) {
    const vis = nativeChild(entry, 'Vis');
    if (entry.value !== undefined || !validHoles(entry) || mirrored(entry) || (vis && !knownCatalogField(vis)) ||
        nativeChild(entry, 'FastID')?.children.length || nativeChild(entry, 'Trans')) {
      warnings.add('Есть скрытые или неоднозначные записи каталога крепежа.');
      continue;
    }
    if (!entry.children.every(knownCatalogField)) warnings.add('В каталоге крепежа есть неподдержанные свойства или коды.');
    if (!catalogBoundsAndIndices(entry)) warnings.add('Есть неверные границы или индексы в каталоге крепежа.');
    linked.add(id);
  }
  for (const [uid, { node, world, parent, axes: lines }] of members) {
    if (parent !== undefined && !groups.has(parent)) continue;
    const type = nativeValue(node, 'Type');
    if (typeof type !== 'number') continue;
    if ((type === 2001 || type === 2004) && shapes?.obstacles.has(uid)) continue;
    // Проверяем знакомую структуру объекта отдельно от определений и обработки.
    const base = { ...node, children: node.children.filter(c => c.name !== 'Holes' && !(type === 4002 && treatments.includes(c.name))) };
    if (!supported(base, type, animations)) warnings.add('Есть скрытые объекты или неподдержанные свойства модели.');
    if (type !== 4002 && type !== 3001 && !groupTypes.has(type)) continue;
    if (!positioned(node, world) || mirrored(node)) {
      warnings.add('Часть объектов исключена из-за положения, видимости или зеркального отражения.');
      continue;
    }
    if (groupTypes.has(type)) groups.add(uid);
    if (type === 4002) {
      if (!validPanelProperties(node)) warnings.add('Есть неверные параметры текстуры или размера материала панели.');
      const stock = shapes?.rounded.get(uid) ?? blank(uid, node, world);
      if (shapes && stock?.adjusted.length) throw new Error('Требуется уточнить прямоугольный контур панели ' + uid + '.');
      if (stock) blanks.push(stock);
    }
    if (!validHoles(node)) continue;
    const fastId = nativeValue(node, 'FastID');
    const resolved = typeof fastId === 'number' && linked.has(fastId) && !nativeChild(node, 'FastID')?.children.length;
    for (const { start, end, projection } of lines) {
      if (!projection || (projection.linked && !resolved)) continue;
      const { hole, index } = projection;
      const mode = nativeValue(hole, 'DrillMode'), radius = nativeValue(hole, 'Radius'), depth = nativeValue(hole, 'Depth');
      if ((mode !== 1 && mode !== 2) || !coordinate(radius) || !coordinate(depth) || depth <= minimumTravel ||
          !start.every(coordinate) || !end.every(coordinate) || hole.value !== undefined ||
          !hole.children.every(c => holeFields.has(c.name) && !c.children.length && coordinate(c.value) &&
            (c.name !== 'Tag' || c.value === -1))) continue;
      axes.push({ ownerUid: uid, index, mode, diameter: radius * 2, start, end });
    }
  }
  const panels = blanks.map(stock => stock.panel);
  if (summary.issues) warnings.add('При чтении B3D обнаружены неполные или неподдержанные данные.');
  if (summary.unresolved) warnings.add('Не разрешено ссылок на крепёж — ' + summary.unresolved + '.');
  if (tree.panels > panels.length) warnings.add('Пропущено панелей без надёжной прямоугольной геометрии или положения — ' + (tree.panels - panels.length) + '.');
  if (summary.holes > axes.length) warnings.add('Пропущено осей без надёжных определений или положения — ' + (summary.holes - axes.length) + '.');
  if (!panels.length) warnings.add('Нет доступных прямоугольных панелей.');
  // Для стыка можно вернуть пустой эскиз или отдельное спорное попадание,
  // но не частично прочитанные объекты.
  if (shapes && warnings.size) throw new Error('Геометрия сборки прочитана не полностью.');
  if (!axes.length) warnings.add('Нет доступных осей.');
  if (panels.some(panel => panel.processed)) warnings.add('Показана исходная форма панелей без учёта кромок, выборок и накладок.');
  return { panels, blanks, axes, warnings, summary };
}

export function projectApprovalAxes(bytes: Buffer) {
  return project(readApproval(bytes, 'projection'));
}

export function projectNativeApprovalAxes(bytes: Buffer, snapshot: unknown, identity: string) {
  const model = readApproval(bytes, 'projection');
  const native = confirmNativeFrames(bytes, model, snapshot, identity);
  const direct = project(model);
  const { usedPanels, usedAxes, crossings, touches, uncertain, missed } = direct.counts;
  const original = { usedPanels, usedAxes, crossings, touches, uncertain, missed };
  const projection = project(readApproval(bytes, 'projection', native.groups), native, direct.warnings);
  // Порядок обхода прежних элементов одинаков при обоих расчётах.
  function unchanged(before: unknown[], after: unknown[]) {
    let index = 0;
    for (const item of after) if (index < before.length && isDeepStrictEqual(before[index], item)) index++;
    if (index !== before.length) throw new Error('После дополнения изменилась прежняя геометрия карты осей.');
  }
  unchanged(direct.panels, projection.panels);
  unchanged(direct.axes, projection.axes);
  unchanged(direct.hits, projection.hits);
  return { projection, confirmedGroups: native.groups.size, original };
}

export function projectClassifiedJointAxes(model: ReturnType<typeof readApproval>, shapes: JointShapes) {
  return project(model, undefined, undefined, shapes);
}

function project(model: ReturnType<typeof readApproval>, native?: ReturnType<typeof confirmNativeFrames>, prior?: string[], shapes?: JointShapes) {
  const { panels, blanks, axes, warnings, summary } = collect(model, shapes);
  if (panels.length * axes.length > 2_000_000) throw new Error('Превышен предел числа пар осей и панелей.');
  const hits: Hit[] = [];
  const counts = { panels: summary.panels, usedPanels: panels.length, axes: summary.holes, usedAxes: axes.length,
    crossings: 0, touches: 0, uncertain: 0, missed: 0 };
  for (const axis of axes) {
    const before = hits.length;
    for (const stock of blanks) {
      const hit = clipAxis(stock, axis);
      if (!hit) continue;
      if (hits.length >= 25_000) throw new Error('Превышен предел числа попаданий осей в панели.');
      hits.push(hit);
      if (hit.kind === 'touch') counts.touches++;
      else if (hit.kind === 'crossing') counts.crossings++;
      else counts.uncertain++;
    }
    if (hits.length === before) counts.missed++;
  }
  if (counts.uncertain) warnings.add('Есть неоднозначные участки. Проверьте наклон, глубину и расстояние до края панели.');
  if (native) {
    confirmNativeHits(native, blanks, axes, hits);
    for (const warning of prior ?? []) {
      if (!warnings.has(warning)) warnings.add('Предупреждение исходной карты «' + warning + '»');
    }
  }
  const coverage: 'partial' | 'complete' = native || warnings.size ? 'partial' : 'complete';
  const projection = { profile: summary.profile, coverage, counts, panels, axes, hits, warnings: [...warnings] };
  if (Buffer.byteLength(JSON.stringify(projection)) > 8 * 1024 * 1024) throw new Error('Превышен предел размера отчёта об осях.');
  return projection;
}
