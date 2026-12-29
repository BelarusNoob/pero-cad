import { readApproval } from './approval-b3d-model.js';
import { readFastenerCatalogEntry } from './b3d-fastener-catalog.js';
import { readPanelGeometry } from './b3d-import-geometry.js';
import { measureB3dCatalogSurfaces } from './b3d-triangle-mesh.js';
import { framedPanelBounds } from './frames.js';
import { nativeChild, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame } from './spec.js';

type Size = { width: number; height: number; depth: number };
type PanelSize = Size & { measured: number; total: number };
type Geometry = { physical?: Size; panels?: PanelSize };
type Model = ReturnType<typeof readApproval>;

export const groupTypes = new Set([1004, 1005, 4001, 4004]);
const groupFields = ['Objs', 'JointLength', 'BazisFlags'];
const fields = new Map<number, string[]>([
  [4002, ['Mat', 'Thick', 'TexDir', 'TexAngle', 'MtWidth', 'Contour', 'Butts', 'Cuts', 'Plastics']],
  [3001, ['FastID', 'SalonType', 'BazisFlags', 'Symmetrize', 'Symmetrized']],
  [1001, ['Width', 'Height', 'Depth', 'GridSize', 'LDistance', 'DatumMode']],
  [6000, []],
  [9000, ['Size', 'Length', 'Value', 'TextOffset', 'SignOffset', 'TextSize']],
]);
const common = ['Type', 'ID', 'Name', 'Trans', 'Params', 'ArtPos', 'Des', 'Color', 'Vis'];
export const coordinate = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1_000_000;

function metadata(params: NativeNode) {
  return params.value === undefined && params.children.every(section => {
    if (section.value !== undefined) return false;
    if (section.name === 'User') return section.children.every(row =>
      row.name === 'Var' && row.value === undefined && row.children.length === 2 &&
      row.children.every(c => (c.name === 'Name' || c.name === 'Value') && !c.children.length && typeof c.value === 'string'));
    if (section.name === 'MaterialAttendance') return section.children.length === 1 &&
      section.children[0].name === 'List' && !section.children[0].children.length && section.children[0].value === undefined;
    return ['ObjectNotes', 'CutSections'].includes(section.name) && !section.children.length;
  });
}

// Неизвестная обработка, геометрия внутри метаданных или другой вид детали
// делают непроверяемым общий габарит, даже если остальные детали прочитаны.
export function supported(node: NativeNode, type: number, animations?: ReadonlySet<NativeNode>) {
  const allowed = groupTypes.has(type) ? groupFields : fields.get(type);
  if (!allowed || node.value !== undefined) return false;
  if (groupTypes.has(type) && !nativeChild(node, 'Objs')?.children.length) return false;
  return node.children.every(child => {
    const { name, value, children } = child;
    if (name === 'Anim') return type === 1005 && animations?.has(child) === true;
    if (!common.includes(name) && !allowed.includes(name)) return false;
    if (name === 'Objs') return value === undefined;
    if (name === 'Trans') return value === undefined && children.length === 7 &&
      children.every(c => !c.children.length && coordinate(c.value));
    if (name === 'Params') return metadata(child);
    if (children.length) return false;
    if (['Butts', 'Cuts', 'Plastics'].includes(name)) return value === undefined;
    if (['Symmetrize', 'Symmetrized'].includes(name)) return value === false;
    if (name === 'Vis') return value === true;
    if (name === 'Contour') return Buffer.isBuffer(value);
    if (['Name', 'ArtPos', 'Des', 'Mat'].includes(name)) return typeof value === 'string';
    if (name === 'JointLength' || name === 'SalonType') return value === 0;
    if (name === 'BazisFlags') return type === 3001 ? value === 2 || value === 18 : value === 1;
    return Number.isFinite(value);
  });
}

function panelBounds(node: NativeNode, frame: Frame) {
  const thickness = nativeValue(node, 'Thick');
  if (!coordinate(thickness) || thickness <= 0) return;
  const contour = nativeContour(node, 'Contour', 4);
  // Отрезки БАЗИС могут идти в обратном направлении. У прямоугольника
  // ровно две разные горизонтали и две вертикали с общими углами.
  const x = new Set<number>(), y = new Set<number>(), vertical = new Set<number>(), horizontal = new Set<number>();
  for (const segment of contour) {
    if (segment.type !== 'line') return;
    const { start: [a, b], end: [c, d] } = segment;
    if (![a, b, c, d].every(coordinate)) return;
    if (a === c && b !== d) vertical.add(a);
    else if (b === d && a !== c) horizontal.add(b);
    else return;
    x.add(a).add(c);
    y.add(b).add(d);
  }
  if ([x, y, vertical, horizontal].every(set => set.size === 2)) return framedPanelBounds([contour], thickness, frame);
}

// Оценка по геометрии файла в сохранённом положении. Оси THole, рамки,
// размерные линии и служебные точки не участвуют в габарите изделия.
function physicalSize({ members, catalog, summary, animations }: Model): Size | undefined {
  try {
    if (summary.issues) return;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const budget = { triangles: 800_000, bytes: 88 * 1024 * 1024 };
    const checked = new Set<number>();
    for (const { node, world } of members.values()) {
      const type = nativeValue(node, 'Type');
      if (!world || typeof type !== 'number' || !supported(node, type, animations)) return;
      if ((type === 4002 || type === 3001 || groupTypes.has(type)) && !positioned(node, world)) return;
      let box;
      if (type === 4002) box = panelBounds(node, world);
      else if (type === 3001) {
        const id = nativeValue(node, 'FastID');
        if (typeof id !== 'number') return;
        const entry = catalog.get(id);
        if (!entry) return;
        if (!checked.has(id)) {
          if (!readFastenerCatalogEntry(entry, id).hasMesh) return;
          checked.add(id);
        }
        box = measureB3dCatalogSurfaces(entry, world, budget);
      } else continue;
      if (!box || !box.min.every(coordinate) || !box.max.every(coordinate)) return;
      for (let i = 0; i < 3; i++) {
        if (box.max[i] <= box.min[i]) return;
        min[i] = Math.min(min[i], box.min[i]);
        max[i] = Math.max(max[i], box.max[i]);
      }
    }
    const [width, height, depth] = max.map((n, i) => n - min[i]);
    if ([width, height, depth].every(n => Number.isFinite(n) && n > 0)) return { width, height, depth };
  } catch {
    // Частичный разбор не даёт безопасной оценки.
    return undefined;
  }
}

export function positioned(node: NativeNode, world: Frame | undefined): world is Frame {
  const trans = nativeChild(node, 'Trans'), visible = nativeChild(node, 'Vis');
  return !!world && world.origin.every(coordinate) && Math.abs(Math.hypot(...world.rotation) - 1) <= 1e-6 &&
    !!trans && trans.value === undefined && trans.children.length === 7 &&
    trans.children.every(c => !c.children.length && coordinate(c.value)) &&
    !nativeChild(node, 'ID')?.children.length && (!visible || visible.value === true && !visible.children.length);
}

function panelSize({ members, tree, summary }: Model): PanelSize | undefined {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const budget = { segments: 80_000, triangles: 800_000, holeChecks: 2_000_000, contourChecks: 4_000_000 };
  const groups = new Set<number>();
  let measured = 0;
  // readApproval обходит родителей раньше детей. Пропущенная группа исключает всё вложение.
  for (const [uid, { node, world, parent }] of members) {
    if (parent !== undefined && !groups.has(parent)) continue;
    const type = nativeValue(node, 'Type');
    if (typeof type !== 'number' || !positioned(node, world)) continue;
    if (groupTypes.has(type)) groups.add(uid);
    if (type !== 4002 || nativeChild(node, 'Bent') || nativeChild(node, 'BentContour') ||
        nativeChild(node, 'BentDirection') || nativeChild(node, 'Objs')) continue;
    const contour = nativeChild(node, 'Contour'), thick = nativeChild(node, 'Thick');
    if (!contour || !thick || contour.children.length || thick.children.length) continue;
    try {
      // Проверяем только исходный силуэт и толщину штатным чтением геометрии.
      // Не включаем в эту справку кромки, выборки и поверхности других объектов.
      const blank = { ...node, children: [contour, thick] };
      const { shape } = readPanelGeometry(blank, world, budget, () => '', summary.profile);
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], shape.min[i]);
        max[i] = Math.max(max[i], shape.max[i]);
      }
      measured++;
    } catch {
      // Непрочитанная панель остаётся в общем количестве.
    }
  }
  const [width, height, depth] = max.map((n, i) => n - min[i]);
  if (measured) return { width, height, depth, measured, total: tree.panels };
}

export function measureApprovalGeometry(bytes: Buffer): Geometry {
  try {
    const model = readApproval(bytes, 'measurement');
    const { summary, tree } = model;
    if (!tree.valid || summary.duplicates || summary.misplaced || summary.trailingBytes || summary.objects > 20_000) return {};
    const physical = physicalSize(model), panels = panelSize(model);
    return { ...(physical && { physical }), ...(panels && { panels }) };
  } catch {
    return {};
  }
}

export function measureApprovalB3d(bytes: Buffer) {
  return measureApprovalGeometry(bytes).physical;
}

export function measureApprovalPanels(bytes: Buffer) {
  return measureApprovalGeometry(bytes).panels;
}
