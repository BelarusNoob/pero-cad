import { samePublishedShape as same } from './edit-scope.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { webSpecSchema, type Scene, type ScenePanel, type Solid } from './spec.js';
import { checkpointKey } from './validated-step-cache.js';

type Proposal = Extract<WebTurnResult, { kind: 'propose' }>;
type Translation = { kind: 'depth'; count: number; deltaZ: number; direction: string };
type Check = Translation | { kind: 'same' | 'uncertain' };
export type PendingHookPlane = { bodyId: string; base: string; candidate: string; plan: Proposal };
const near = (a: number, b: number) => Math.abs(a - b) <= .001;
const hooks = (scene: Scene) => (scene.solids ?? []).filter(part => part.role === 'hardware' && /крючок|\bhook\b/iu.test(part.name));
const withoutDepth = (part: Solid) => ({ ...part, min: part.min.slice(0, 2), max: part.max.slice(0, 2),
  frame: { ...part.frame, origin: part.frame.origin.slice(0, 2) } });

function rectangularFace(panel: ScenePanel) {
  if (panel.plane !== 'xy' || panel.frame || panel.bend || panel.holes.length || panel.milling?.length) return false;
  if (!panel.contours) return true;
  const [loop] = panel.contours;
  return panel.contours.length === 1 && loop.length === 4 && loop.every(side => side.type === 'line' &&
    (near(side.start[0], side.end[0]) !== near(side.start[1], side.end[1])));
}

function supportedFace(scene: Scene, part: Solid) {
  const contacts = scene.panels.flatMap(panel => {
    if (panel.moduleId !== part.moduleId || panel.groupId !== part.groupId || panel.role !== 'fixed-fascia' ||
      ![0, 1].every(i => part.min[i] >= panel.min[i] - .001 && part.max[i] <= panel.max[i] + .001) || !rectangularFace(panel)) return [];
    if (near(panel.min[2], part.max[2])) return [{ panel, normal: 1 }];
    if (near(panel.max[2], part.min[2])) return [{ panel, normal: -1 }];
    return [];
  });
  return contacts.length === 1 ? contacts[0] : undefined;
}

/** Only a common translation normal to a measured, solid lining can be consented to as a dependency. */
export function checkHookPlane(before: Scene, after: Scene, bodyId: string): Check {
  const old = hooks(before), revised = hooks(after), byId = new Map(revised.map(part => [part.id, part]));
  const no = { kind: 'uncertain' } as const;
  if (byId.size !== old.length || revised.length !== old.length) return no;
  const moves: { group: string; deltaZ: number; normal: number }[] = [];
  for (const original of old) {
    const next = byId.get(original.id);
    if (!next || !same(before.materials.find(mat => mat.id === original.materialId), after.materials.find(mat => mat.id === next.materialId))) return no;
    const group = (scene: Scene) => scene.groups?.find(item => item.id === original.groupId);
    const owner = group(before);
    if (!same(owner, group(after))) return no;
    if (same(original, next)) continue;
    if (!original.groupId || original.moduleId !== bodyId || !same(withoutDepth(original), withoutDepth(next))) return no;
    const deltaZ = next.frame.origin[2] - original.frame.origin[2];
    if (near(deltaZ, 0) || !near(next.min[2] - original.min[2], deltaZ) || !near(next.max[2] - original.max[2], deltaZ)) return no;
    const source = supportedFace(before, original), target = supportedFace(after, next);
    if (!source || !target || source.normal !== target.normal || owner?.moduleId !== bodyId) return no;
    moves.push({ group: original.groupId, deltaZ, normal: source.normal });
  }
  if (!moves.length) return { kind: 'same' };
  const [first] = moves;
  const shell = (scene: Scene) => scene.panels.filter(part => part.moduleId === bodyId &&
    ['side-l', 'side-r', 'top', 'bottom', 'back'].includes(part.role)).sort((a, b) => a.id.localeCompare(b.id));
  const originalShell = shell(before);
  if (!originalShell.length || !same(before.bounds, after.bounds) || !same(originalShell, shell(after)) ||
    moves.some(move => move.group !== first.group || move.normal !== first.normal || !near(move.deltaZ, first.deltaZ)) ||
    old.filter(part => part.groupId === first.group).length !== moves.length) return no;
  return { kind: 'depth', count: moves.length, deltaZ: first.deltaZ,
    direction: first.deltaZ * first.normal < 0 ? 'к фасадам' : 'вглубь корпуса' };
}

const signature = (...values: unknown[]) => checkpointKey('casework-hook-plane-v1', JSON.parse(JSON.stringify(values)));
const distance = (move: Translation) => new Intl.NumberFormat('ru', { maximumFractionDigits: 3 }).format(Math.abs(move.deltaZ));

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
    return { ...pending.plan, execution: 'local-parameters',
      text: pending.plan.text + `\nПеренёс крепления крючков на ${distance(move)} мм ${move.direction} вместе с облицовкой.` };
  } catch {
    return stale;
  }
}
