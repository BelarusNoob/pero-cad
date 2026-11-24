import { createHash } from 'node:crypto';
import { z } from 'zod';
import { flatPoint, line, rectangle } from './contours.js';
import { framePoint, multiplyRotation } from './frames.js';
import { id, size } from './geometry-schema.js';
import { compileScene } from './scene.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { freePanelSchema, material, modelError, type Frame, type Material, type ScenePanel, type Segment,
  type Vec2, type Vec3, type WebSpec } from './spec.js';

const epsilon = 0.02;
const defaultGap = 3;
const defaultTopOffset = 35;
const sillName = 'Подоконник';

export const kitchenSillChangeSchema = z.object({
  mode: z.enum(['separate', 'remove', 'keep', 'restore']),
  worktopId: z.string().regex(/^[A-Za-z0-9_.~:/-]{1,256}$/).optional(),
  start: z.number().finite().min(0).max(12000).optional(),
  width: size.optional(),
  depth: size.optional(),
  topOffset: z.number().finite().min(-2000).max(2000).refine(value => Math.abs(value) >= 0.1).optional(),
  gap: z.number().finite().min(0.1).max(1000).optional(),
  thickness: size.max(150).optional(),
  materialId: id.optional(),
}).strict();
export type KitchenSillChange = z.input<typeof kitchenSillChangeSchema>;

type Span = { start: number; width: number; depth: number };
type Row = { length: number; depth: number; along: Vec2; rear: Vec2 };
type Straight = Extract<Segment, { type: 'line' }>;
const near = (a: number, b: number) => Math.abs(a - b) < epsilon;
const samePoint = (a: Vec2, b: Vec2) => near(a[0], b[0]) && near(a[1], b[1]);
const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];

function fail(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

function sillId(worktop: string) {
  return 'window-sill-' + createHash('sha256').update(worktop).digest('hex').slice(0, 20);
}

function rect(length: number, depth: number): Vec2[] {
  return [[0, 0], [length, 0], [length, depth], [0, depth]];
}

function fusedOutline(length: number, depth: number, sill: Span): Vec2[] {
  const { start, width } = sill;
  const end = start + width, back = depth + sill.depth;
  return [[0, 0], [length, 0], [length, depth], [end, depth], [end, back],
    [start, back], [start, depth], [0, depth]];
}

function essentialPoints(points: Vec2[]) {
  const unique = points.filter((point, i) => !samePoint(point, points[(i + points.length - 1) % points.length]));
  return unique.filter(([u, v], i) => {
    const a = unique[(i + unique.length - 1) % unique.length], b = unique[(i + 1) % unique.length];
    return !(near(a[0], u) && near(b[0], u) || near(a[1], v) && near(b[1], v));
  });
}

function sameOutline(left: Vec2[], right: Vec2[]) {
  const a = essentialPoints(left), b = essentialPoints(right);
  if (a.length !== b.length || a.length < 4) return false;
  const start = b.findIndex(point => samePoint(a[0], point));
  return start >= 0 && [1, -1].some(direction =>
    a.every((point, i) => samePoint(point, b[(start + direction * i + b.length) % b.length])));
}

function polygon(segments: Segment[]): Vec2[] | undefined {
  return segments.every(segment => segment.type === 'line') ? (segments as Straight[]).map(segment => segment.start) : undefined;
}

function rowFor(spec: WebSpec, panel: ScenePanel): Row | undefined {
  const shared = spec.sharedRuns?.find(run => run.kind === 'countertop' && run.id === panel.moduleId);
  const module = spec.modules.find(m => m.id === (shared?.moduleIds[0] ?? panel.moduleId) && m.countertop);
  if (!module || panel.plane !== 'xz' || panel.frame) return;
  const along: Vec2 = module.yaw === 0 ? [1, 0] : module.yaw === 90 ? [0, -1] : module.yaw === 180 ? [-1, 0] : [0, 1];
  const rear: Vec2 = [-along[1], along[0]];
  const extents: Vec2 = [panel.max[0] - panel.min[0], panel.max[2] - panel.min[2]];
  return { along, rear, length: Math.abs(dot(along, extents)), depth: Math.abs(dot(rear, extents)) };
}

/** An xz panel reflects V once when the scene ledger first promotes it to a 3D frame. */
function coordinates(row: Row, length: number, depth: number, reflected = false) {
  const along: Vec2 = [row.along[0], reflected ? -row.along[1] : row.along[1]];
  const rear: Vec2 = [row.rear[0], reflected ? -row.rear[1] : row.rear[1]];
  const origin = along.map((n, i) => Math.max(-length * n, 0) + Math.max(-depth * rear[i], 0)) as Vec2;
  return {
    toPanel: ([s, d]: Vec2): Vec2 => [origin[0] + s * along[0] + d * rear[0], origin[1] + s * along[1] + d * rear[1]],
    fromPanel: ([u, v]: Vec2): Vec2 => {
      const q: Vec2 = [u - origin[0], v - origin[1]];
      return [dot(q, along), dot(q, rear)];
    },
  };
}

function recipes(edits: SceneEdit[], targetId: string, row: Row): Span[] {
  const frame = coordinates(row, row.length, row.depth);
  const found: Span[] = [];
  for (const edit of edits) {
    if (edit.action !== 'replaceContours' || edit.target.id !== targetId) continue;
    const outer = polygon(edit.contours[0]);
    if (!outer) continue;
    const points = outer.map(frame.fromPanel);
    const back = Math.max(...points.map(([, d]) => d));
    if (back <= row.depth + epsilon) continue;
    const far = points.filter(([, d]) => near(d, back)).map(([s]) => s);
    const start = Math.min(...far), width = Math.max(...far) - start;
    if (start < -epsilon || width <= epsilon || start + width > row.length + epsilon) continue;
    const recipe = { start: Math.max(0, start), width, depth: back - row.depth };
    if (sameOutline(points, fusedOutline(row.length, row.depth, recipe)) &&
        !found.some(s => near(s.start, recipe.start) && near(s.width, width) && near(s.depth, recipe.depth))) found.push(recipe);
  }
  return found;
}

function panelSize(panel: ScenePanel) {
  return panel.frame ? [panel.frame.width, panel.frame.height, panel.frame.thickness] as Vec3
    : [panel.max[0] - panel.min[0], panel.max[2] - panel.min[2], panel.max[1] - panel.min[1]] as Vec3;
}

function bandedRectangle(points: Vec2[], edgeSegments: Straight[]) {
  return points.flatMap((start, i) => {
    const end = points[(i + 1) % points.length];
    const axis = near(start[0], end[0]) ? 1 : 0;
    const other = axis === 0 ? 1 : 0;
    const length = end[axis] - start[axis];
    const ends = edgeSegments.flatMap(segment => [segment.start, segment.end]);
    const onSide = ends.filter(point => near(start[other], point[other]))
      .map(point => (point[axis] - start[axis]) / length).filter(t => t > epsilon / Math.abs(length) && t < 1 - epsilon / Math.abs(length));
    const path = [0, ...onSide.sort((a, b) => a - b), 1].filter((t, n, all) => n === 0 || Math.abs(t - all[n - 1]) * Math.abs(length) > epsilon);
    const at = (t: number): Vec2 => [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t];
    return path.slice(0, -1).map((t, j) => line(at(t), at(path[j + 1])));
  });
}

export function reviseKitchenSill(source: WebSpec, input: KitchenSillChange): { spec: WebSpec; text: string } {
  const parsed = kitchenSillChangeSchema.safeParse(input);
  if (!parsed.success) fail('Проверьте размеры, уровень и зазор подоконника. Все размеры задаются в миллиметрах.');
  const change = parsed.data;
  const edits = source.objectEdits ?? [];
  const base = compileScene({ ...source, objectEdits: undefined });
  const scene = edits.length ? compileScene(source) : base;
  const worktops = base.panels.filter(panel => panel.role === 'countertop').flatMap(panel => {
    const row = rowFor(source, panel);
    if (!row) return [];
    const id = sillId(panel.id);
    return [{ panel, row, id, previous: source.panels.find(p => p.id === id), recipes: recipes(edits, panel.id, row) }];
  });
  const preferred = worktops.filter(candidate => candidate.recipes.length > 0 || candidate.previous);
  const matches = change.worktopId ? worktops.filter(({ panel }) => panel.id === change.worktopId || panel.moduleId === change.worktopId ||
    source.sharedRuns?.some(run => run.id === panel.moduleId && run.moduleIds.includes(change.worktopId!))) : preferred.length ? preferred : worktops;
  if (matches.length !== 1) fail('Укажите одну общую столешницу нужного ряда для правки подоконника.');
  const { panel, row, id: sillKey, previous, recipes: history } = matches[0];
  const sillPartId = sillKey + '/panel';
  if (previous && previous.name !== sillName) fail('Идентификатор подоконника занят другой деталью.');
  const updates = [change.start, change.width, change.depth, change.topOffset, change.gap, change.thickness, change.materialId]
    .some(value => value !== undefined);
  if (previous && change.mode !== 'remove' && (change.mode === 'keep' || !updates))
    return { spec: source, text: 'Подоконник уже выделен отдельной деталью.' };

  const live = scene.panels.find(part => part.id === panel.id)!;
  const [u, v, topThickness] = panelSize(live);
  const loops = live.contours ?? [rectangle(u, v)];
  const points = polygon(loops[0]);
  const length = Math.abs(dot(row.along, [u, v])), fullDepth = Math.abs(dot(row.rear, [u, v]));
  const uv = coordinates(row, length, fullDepth, !!live.frame);
  const current = points?.map(uv.fromPanel);
  const attached = !previous && current && history.find(ext => near(length, row.length) &&
    sameOutline(current, fusedOutline(length, row.depth, ext)));
  if (!attached && (!current || !sameOutline(current, rect(length, fullDepth))) && !previous)
    fail(`У столешницы «${live.name}» другой наружный контур. Укажите, какую выемку или ступень отделить.`);
  const rear = attached ? row.depth : fullDepth;
  const topEdits: SceneEdit[] = [];
  if (attached) {
    const banded = live.edges.flatMap(edge => {
      const segment = edge.contourIndex === 0 ? loops[0][edge.segmentIndex] : undefined;
      return segment?.type === 'line' ? [segment] : [];
    });
    topEdits.push({ action: 'replaceContours', target: { kind: 'part', id: live.id },
      contours: [bandedRectangle(rect(length, rear).map(uv.toPanel), banded), ...loops.slice(1)] });
  }

  const own = (identifier: string) => identifier === sillPartId || identifier === sillKey;
  const related = edits.filter(edit => own(edit.target.id));
  if (previous && (edits.some(edit => !own(edit.target.id) && (
      edit.action === 'align' && 'target' in edit.to && own(edit.to.target.id) ||
      edit.action === 'relocateMount' && (own(edit.host) || edit.fasteners?.some(item => own(item.id)))
    )) || source.motions?.some(motion => motion.tracks.some(track => track.partIds.some(own))) ||
      source.groups?.some(group => group.moduleId === sillKey)))
    fail('Подоконник связан с другой деталью или траекторией. Сначала уточните эту привязку.');
  const newEdits = [...edits.filter(edit => !own(edit.target.id)), ...topEdits];
  const notePrefix = `«${live.name}». Подоконник выделен отдельной плитой.`;
  const oldAssumptions = source.assumptions.filter(value => !value.startsWith(notePrefix));
  if (change.mode === 'remove') {
    if (!previous && !attached) return { spec: source, text: 'Общая столешница уже прямая.' };
    const spec = { ...source, panels: source.panels.filter(p => p.id !== sillKey), objectEdits: newEdits, assumptions: oldAssumptions };
    compileScene(spec);
    return { spec, text: 'Подоконник снят. Общая столешница прямая, вырезы сохранены.' };
  }
  if (previous && related.some(edit => edit.action !== 'setMaterial' && edit.action !== 'setAppearance'))
    fail('У подоконника есть отдельные геометрические правки. Измените расположение или размеры самой детали.');
  if (live.frame && framePoint({ ...live.frame, origin: [0, 0, 0] }, [0, 0, 1])[1] < 1 - 1e-6)
    fail('Для отдельного горизонтального подоконника нужна горизонтальная столешница.');

  const world = (s: number, d: number, height: number): Vec3 => {
    const q = uv.toPanel([s, d]);
    return live.frame ? framePoint(live.frame, [...q, height]) : flatPoint('xz', live.min, ...q, height);
  };
  const origin = world(0, 0, 0), forward = world(1, 0, 0), back = world(0, 1, 0);
  const along: Vec2 = [forward[0] - origin[0], forward[2] - origin[2]];
  const depthAxis: Vec2 = [back[0] - origin[0], back[2] - origin[2]];
  const currentSill = previous ? scene.panels.find(part => part.id === sillPartId) : undefined;
  const sillOrigin = currentSill?.frame?.origin;
  const oldRelative: Vec2 | undefined = sillOrigin && [sillOrigin[0] - origin[0], sillOrigin[2] - origin[2]];
  const oldWidth = currentSill?.frame?.width, oldDepth = currentSill?.frame?.height;
  const recipe = attached || (history.length === 1 ? history[0] : undefined);
  const start = change.start ?? (oldRelative ? dot(oldRelative, along) : recipe?.start);
  const width = change.width ?? oldWidth ?? recipe?.width;
  const depth = change.depth ?? oldDepth ?? recipe?.depth;
  if (start === undefined || width === undefined || depth === undefined)
    fail('Укажите начало окна вдоль ряда, ширину и глубину подоконника.');
  if (start < -epsilon || start + width > length + epsilon) fail('Ширина подоконника выходит за пределы выбранного ряда.');

  const stock = (id: string): Material => scene.materials.find(item => item.id === id) ?? material(id);
  const finish = stock(change.materialId ?? currentSill?.materialId ?? live.materialId);
  const original = stock(finish.baseMaterialId ?? finish.id);
  if (['edge', 'component', 'finish'].includes(original.kind)) fail('Выберите материал плоской плиты подоконника.');
  const thickness = change.thickness ?? (change.materialId ? original.thickness : currentSill?.frame?.thickness ?? topThickness);
  const oldGap = oldRelative && oldDepth ? dot(oldRelative, depthAxis) - rear - oldDepth : undefined;
  const gap = change.gap ?? (oldGap !== undefined && oldGap > epsilon ? oldGap : defaultGap);
  const oldOffset = currentSill && currentSill.max[1] - live.max[1];
  const offset = change.topOffset ?? (oldOffset !== undefined && Math.abs(oldOffset) >= 0.1 ? oldOffset : defaultTopOffset);
  const [x, y, z] = world(Math.max(start, 0), rear + gap + depth, topThickness + offset - thickness);
  const halfYaw = Math.atan2(-along[1], along[0]) / 2;
  const rotation = multiplyRotation([0, Math.sin(halfYaw), 0, Math.cos(halfYaw)], [-Math.SQRT1_2, 0, 0, Math.SQRT1_2]);
  const sill = freePanelSchema.parse({ id: sillKey, name: sillName, x, y, z, plane: 'xy', rotation,
    uSize: width, vSize: depth, thickness, materialId: original.id, role: 'countertop' });
  if (finish.baseMaterialId) newEdits.push({ action: 'setAppearance', target: { kind: 'part', id: sillPartId },
    color: finish.color, ...(finish.texture && { texture: finish.texture }) });
  const mm = (n: number) => Number(n.toFixed(3)).toLocaleString('ru-RU');
  const note = `Подоконник выделен отдельной плитой. Перепад верхних плоскостей ${mm(offset)} мм и зазор по заднему краю ${mm(gap)} мм${!previous && (change.topOffset === undefined || change.gap === undefined) ? ' приняты для эскиза' : ''}.`;
  const assumptions = oldAssumptions.length < 20 ? [...oldAssumptions, `«${live.name}». ${note}`.slice(0, 300)] : oldAssumptions;
  const spec = { ...source, panels: [...source.panels.filter(p => p.id !== sillKey), sill], objectEdits: newEdits, assumptions };
  compileScene(spec);
  return { spec, text: `${note} Общая столешница прямая, вырезы сохранены.` };
}
