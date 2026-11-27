import { samePublishedShape as same } from './edit-scope.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { webSpecSchema, type Scene, type ScenePanel, type Segment, type Solid } from './spec.js';
import { checkpointKey } from './validated-step-cache.js';

type Proposal = Extract<WebTurnResult, { kind: 'propose' }>;
type Translation = { kind: 'depth'; count: number; deltaZ: number; direction: string; continuedLining?: true };
type Check = Translation | { kind: 'same' | 'uncertain' };
export type PendingHookPlane = { bodyId: string; base: string; candidate: string; plan: Proposal };
type Footprint = [left: number, bottom: number, right: number, top: number];
type Face = { panel: ScenePanel; outer: Footprint; openings: Footprint[] };
type Contact = Face & { normal: 1 | -1; depth: number };
const near = (a: number, b: number) => Math.abs(a - b) <= .001;
const hooks = (scene: Scene) => (scene.solids ?? []).filter(part => part.role === 'hardware' && /крючок|\bhook\b/iu.test(part.name));
const withoutDepth = (part: Solid) => ({ ...part, min: part.min.slice(0, 2), max: part.max.slice(0, 2),
  frame: { ...part.frame, origin: part.frame.origin.slice(0, 2) } });

const footprint = ({ min, max }: ScenePanel | Solid): Footprint => [min[0], min[1], max[0], max[1]];
const contains = (outer: Footprint, inner: Footprint) => outer.every((value, i) => i < 2 ? value <= inner[i] + .001 : value >= inner[i] - .001);
const sameFootprint = (a: Footprint, b: Footprint) => a.every((value, i) => near(value, b[i]));
const intersects = (a: Footprint, b: Footprint) =>
  Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > .001 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > .001;

function rectangle(loop: readonly Segment[]): Footprint | undefined {
  if (loop.length !== 4) return;
  const lines = loop.filter(side => side.type === 'line');
  if (lines.length !== 4 || !lines.every(({ start, end }, i) =>
    (near(start[0], end[0]) !== near(start[1], end[1])) && end.every((value, axis) => near(value, lines[(i + 1) % 4].start[axis])))) return;
  const x = lines.map(({ start }) => start[0]), y = lines.map(({ start }) => start[1]);
  const rim: Footprint = [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
  if (rim[2] > rim[0] && rim[3] > rim[1] && new Set(lines.map(({ start }) => start.join(','))).size === 4 &&
    lines.every(({ start: [u, v] }) => (near(u, rim[0]) || near(u, rim[2])) && (near(v, rim[1]) || near(v, rim[3])))) return rim;
}

function mountingFace(panel: ScenePanel): Face | undefined {
  if (!['fixed-fascia', 'back'].includes(panel.role) || panel.plane !== 'xy' || panel.frame || panel.bend ||
      panel.holes.length || panel.milling?.length) return;
  const outer = footprint(panel);
  if (!panel.contours?.length) return { panel, outer, openings: [] };
  const [rim, ...cuts] = panel.contours;
  const boundary = rectangle(rim);
  if (!boundary || !sameFootprint(boundary, [0, 0, outer[2] - outer[0], outer[3] - outer[1]])) return;
  const openings: Footprint[] = [];
  for (const cut of cuts) {
    const box = rectangle(cut);
    if (!box) return;
    const world = box.map((value, i) => value + outer[i % 2]) as Footprint;
    if (world.some((value, i) => i < 2 ? value <= outer[i] + .001 : value >= outer[i] - .001) ||
        openings.some(other => intersects(other, world))) return;
    openings.push(world);
  }
  return { panel, outer, openings };
}

const supports = (face: Face, box: Footprint) => contains(face.outer, box) && !face.openings.some(cut => intersects(cut, box));

function supportedFaces(scene: Scene, part: Solid): Contact[] {
  const box = footprint(part);
  return scene.panels.flatMap<Contact>(panel => {
    if (panel.moduleId !== part.moduleId) return [];
    const face = mountingFace(panel);
    if (!face || !supports(face, box)) return [];
    if (near(panel.min[2], part.max[2])) return [{ ...face, normal: 1 as const, depth: panel.min[2] }];
    if (near(panel.max[2], part.min[2])) return [{ ...face, normal: -1 as const, depth: panel.max[2] }];
    return [];
  });
}

function supportedFace(scene: Scene, part: Solid) {
  const contacts = supportedFaces(scene, part);
  return contacts.length === 1 ? contacts[0] : undefined;
}

export const liningAtMount = (scene: Scene, part: Solid) => supportedFace(scene, part)?.panel.role === 'fixed-fascia';

function behindLining(scene: Scene, part: Solid, normal: Contact['normal']) {
  return scene.panels.some(panel => {
    if (panel.moduleId!==part.moduleId || panel.role!=='fixed-fascia' ||
        (normal===1 ? panel.max[2]>part.min[2]+.001 : panel.min[2]<part.max[2]-.001)) return false;
    const face = mountingFace(panel);
    return !!face && supports(face, footprint(part));
  });
}

/** Prove a new lined opening inside one continuous footprint, including a frame made from joined panels. */
function enclosedOpening(faces: readonly Face[], outer: Footprint) {
  if (!faces.length || faces.length > 8 || faces.some(face => face.openings.length > 1)) return false;
  const outlines = faces.flatMap(face => [face.outer, ...face.openings]);
  const divisions = (axis: 0 | 1) => [outer[axis], outer[axis + 2], ...outlines.flatMap(box => [box[axis], box[axis + 2]])]
    .sort((a, b) => a - b).filter((value, i, sorted) => !i || !near(value, sorted[i - 1]));
  const x = divisions(0), y = divisions(1);
  const empty: Footprint[] = [];
  for (let i = 1; i < x.length; i++) for (let j = 1; j < y.length; j++) {
    const box: Footprint = [x[i - 1], y[j - 1], x[i], y[j]];
    const covered = faces.filter(face => supports(face, box)).length;
    if (covered > 1) return false;
    if (covered === 1) continue;
    if (box.some((value, edge) => near(value, outer[edge]))) return false;
    empty.push(box);
  }
  if (!empty.length) return false;
  const w = Math.max(...empty.map(box => box[2])) - Math.min(...empty.map(box => box[0]));
  const h = Math.max(...empty.map(box => box[3])) - Math.min(...empty.map(box => box[1]));
  return near(empty.reduce((area, [l, b, r, t]) => area + (r - l) * (t - b), 0), w * h);
}

type Move = { original: Solid; next: Solid; source: Contact; target: Contact; deltaZ: number };
function followsLining(after: Scene, moves: readonly Move[]) {
  const [{ source, target, deltaZ, original }] = moves;
  if (source.openings.length || source.panel.role !== 'fixed-fascia' || target.panel.role !== 'fixed-fascia' ||
      moves.some(move => move.source.panel !== source.panel || move.target.panel !== target.panel ||
        move.deltaZ * source.normal >= 0 || (source.normal === 1 ?
          move.original.min[2] < target.panel.max[2] - .001 : move.original.max[2] > target.panel.min[2] + .001))) return false;
  const z = (panel: ScenePanel) => source.normal === 1 ? panel.min[2] : panel.max[2];
  const thickness = ({ min, max }: ScenePanel) => max[2] - min[2];
  const faces = after.panels.flatMap(panel => {
    const face = panel.moduleId === original.moduleId && mountingFace(panel);
    return face ? [face] : [];
  });
  const extendsOriginal = ({ panel, outer }: Face) => panel.role === 'fixed-fascia' && panel.materialId === source.panel.materialId &&
    near(thickness(panel), thickness(source.panel)) && contains(source.outer, outer);
  const rear = faces.filter(face => near(z(face.panel), source.depth) && !face.openings.length && extendsOriginal(face) &&
    sameFootprint(face.outer, source.outer));
  const front = faces.filter(face => near(z(face.panel), target.depth) && extendsOriginal(face));
  if (rear.length !== 1 || !front.some(face => face.panel === target.panel) || !enclosedOpening(front, source.outer)) return false;
  // The old mount is now behind the covering front. Any other bearing face in front of it needs its own decision.
  return !faces.some(face => face.panel !== rear[0].panel && !front.some(panel => panel.panel === face.panel) &&
    (z(face.panel) - source.depth) * source.normal <= .001 && moves.some(move => supports(face, footprint(move.next))));
}

/** Locate each retained mounting surface by contact and solid stock at the installed hardware. */
export function checkHookPlane(before: Scene, after: Scene, bodyId: string): Check {
  const old = hooks(before), revised = hooks(after), byId = new Map(revised.map(part => [part.id, part]));
  const no = { kind: 'uncertain' } as const;
  if (byId.size !== old.length || revised.length !== old.length) return no;
  const moves: Move[] = [];
  for (const original of old) {
    const next = byId.get(original.id);
    if (!next || !same(before.materials.find(mat => mat.id === original.materialId), after.materials.find(mat => mat.id === next.materialId))) return no;
    const group = (scene: Scene) => scene.groups?.find(item => item.id === original.groupId);
    const owner = group(before);
    if (!same(owner, group(after))) return no;
    if (same(original, next)) {
      const source = original.moduleId === bodyId && supportedFace(before, original);
      if (source && (supportedFace(after, next)?.normal !== source.normal ||
          behindLining(after, next, source.normal) && !behindLining(before, original, source.normal))) return no;
      continue;
    }
    if (!original.groupId || original.moduleId !== bodyId || !same(withoutDepth(original), withoutDepth(next))) return no;
    const deltaZ = next.frame.origin[2] - original.frame.origin[2];
    if (near(deltaZ, 0) || !near(next.min[2] - original.min[2], deltaZ) || !near(next.max[2] - original.max[2], deltaZ)) return no;
    const source = supportedFace(before, original), target = supportedFace(after, next);
    if (!source || !target || source.normal !== target.normal || owner?.moduleId !== bodyId ||
        !near(source.depth, original.frame.origin[2]) || !near(target.depth, next.frame.origin[2])) return no;
    moves.push({ original, next, source, target, deltaZ });
  }
  if (!moves.length) return { kind: 'same' };
  const [first] = moves;
  const shell = (scene: Scene) => scene.panels.filter(part => part.moduleId === bodyId &&
    ['side-l', 'side-r', 'top', 'bottom', 'back'].includes(part.role)).sort((a, b) => a.id.localeCompare(b.id));
  const originalShell = shell(before);
  if (!originalShell.length || !same(before.bounds, after.bounds) || !same(originalShell, shell(after)) ||
    moves.some(move => move.original.groupId !== first.original.groupId || move.source.normal !== first.source.normal || !near(move.deltaZ, first.deltaZ)) ||
    old.filter(part => part.groupId === first.original.groupId).length !== moves.length) return no;
  return { kind: 'depth', count: moves.length, deltaZ: first.deltaZ,
    direction: first.deltaZ * first.source.normal < 0 ? 'к фасадам' : 'вглубь корпуса',
    ...(followsLining(after, moves) && { continuedLining: true }) };
}

const signature = (...values: unknown[]) => checkpointKey('casework-hook-plane-v1', JSON.parse(JSON.stringify(values)));
const distance = (move: Translation) => new Intl.NumberFormat('ru', { maximumFractionDigits: 3 }).format(Math.abs(move.deltaZ));
export const hookPlaneReport = (move: Translation) =>
  `Перенёс крепления крючков (${move.count} шт.) на ${distance(move)} мм ${move.direction} вместе с облицовкой.`;

export function hookPoseConstraint(clause: string) {
  const fixed = /не\s+(?:двиг|перенос|перемещ|сдвиг|смещ|трога)\p{L}*/iu.test(clause) ||
    /(?:сохрани|остав|остать|остан|не\s+меняй|зафиксируй|без\s+изменени)\p{L}*[^.!?;\n]{0,38}(?:координат|прежн\p{L}*\s+(?:положен|позици|мест)|положен\p{L}*\s+по\s+глубин)|(?:same|keep|fixed)\s+(?:world\s+)?coordinates/iu.test(clause);
  if (!fixed) return;
  const axes = clause.toLowerCase().match(/(?<![\p{L}\d])[xyz](?![\p{L}\d])/gu);
  return !axes?.length || axes.includes('z') ? 'depth' : 'front-plane';
}

export function askHookPlane(before: Scene, after: Scene, bodyId: string, request: string, move: Translation, plan: Proposal): WebTurnResult {
  return { kind: 'clarify', execution: plan.execution,
    pendingEdit: { request, missing: [], caseworkHookPlane: { bodyId, base: signature(before), candidate: signature(after, plan), plan } },
    text: `Для новой облицовки нужно перенести крепления крючков (${move.count} шт.) на ${distance(move)} мм ${move.direction}. ` +
      'Перенести их вместе с облицовкой или оставить текущую редакцию?' };
}

export function hookPlaneDecision(text: string, pending: PendingHookPlane | undefined) {
  const answer = text.trim().toLowerCase().replace(/[.!]+$/u, '').trim();
  if (/^(?:да[, ]+)?перенес(?:ти|и)(?: (?:их|крючки))? вместе с облицовкой$/u.test(answer)) return 'apply';
  if (/^остав(?:ить|ь) текущую редакцию$/u.test(answer) || pending &&
    /^(?:нет|отмена|не двигать|не двигай(?: крючки)?|крючки не двигай)$/u.test(answer)) return 'cancel';
}

export function answerHookPlane(input: WebTurnInput): WebTurnResult | undefined {
  const pending = input.pendingEdit?.caseworkHookPlane;
  const choice = hookPlaneDecision(input.text, pending);
  if (!input.current || !choice || input.images.some(image => image.source !== 'project')) return;
  if (choice === 'cancel') return { kind: 'answer', execution: 'local-parameters', text: 'Текущая редакция сохранена.' };
  const stale: WebTurnResult = { kind: 'answer', execution: 'local-parameters',
    text: 'Подтверждение переноса больше не действует для текущей редакции. Крепления сохранил.' };
  if (!pending) return stale;
  try {
    const before = input.previousScene ?? compileScene(input.current);
    if (signature(before) !== pending.base || pending.plan.kind !== 'propose') return stale;
    const after = compileScene(webSpecSchema.parse(pending.plan.spec));
    const move = checkHookPlane(before, after, pending.bodyId);
    if (move.kind !== 'depth' || signature(after, pending.plan) !== pending.candidate) return stale;
    return { ...pending.plan, execution: 'local-parameters', text: pending.plan.text + '\n' + hookPlaneReport(move) };
  } catch {
    return stale;
  }
}
