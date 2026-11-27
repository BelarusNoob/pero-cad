import { isDeepStrictEqual } from 'node:util';
import { buildReviewedCasework, prepareCaseworkDimensions, reviewedCaseworkInput } from './dimension-casework.js';
import type { DimensionReviewDraft, MeasuredHandleReview, MeasuredHandleSide } from './dimension-review-types.js';
import { compileFastCasework, type CaseworkInput } from './fast-casework.js';
import type { FastSources } from './fast-sources.js';
import type { PendingMeasuredPulls } from './measured-casework-photo-facts.js';
import { compileScene } from './scene.js';
import { storageOrder } from './storage-order.js';

type Box = MeasuredHandleReview['hint'];
type CaseworkDraft = DimensionReviewDraft & {
  snapshot: Extract<DimensionReviewDraft['snapshot'], { kind: 'casework' }> & { measuredHandle: MeasuredHandleReview };
};
type Placement = MeasuredHandleReview['choices'][number];

export function measuredHandleDraft(draft: DimensionReviewDraft | null | undefined): draft is CaseworkDraft {
  return draft?.snapshot.kind === 'casework' && draft.snapshot.closurePlacement === 'measured-slots' && !!draft.snapshot.measuredHandle;
}

const across = (box: Box) => box[2] - box[0];
const down = (box: Box) => box[3] - box[1];
const area = (box: Box) => across(box) * down(box);
const center = (box: Box) => (box[0] + box[2]) / 2;
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const within = (outer: Box, inner: Box) => inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
const validBox = (box: Box) => box.length === 4 && box.every(Number.isFinite) && across(box) > 0 && down(box) > 0;
const normalized = (b: Box, size: MeasuredHandleReview['pixelSize']): Box => [
  Math.round(b[0] * 1000 / size.width), Math.round(b[1] * 1000 / size.height),
  Math.round(b[2] * 1000 / size.width), Math.round(b[3] * 1000 / size.height),
];

export function prepareMeasuredHandleReview(input: CaseworkInput & Pick<FastSources, 'views'>, sources: FastSources,
  pending: PendingMeasuredPulls): DimensionReviewDraft | undefined {
  const { image, pixelSize, items } = pending;
  if (items.length !== 1 || image !== input.layout.visualImage || !Number.isInteger(image) || image < 1 ||
      sources.sizes[image - 1]?.width !== pixelSize.width || sources.sizes[image - 1]?.height !== pixelSize.height ||
      !input.views?.length || input.views.length !== input.layout.blocks.length) return;
  const [item] = items;
  const block = input.layout.blocks.find(row => row.id === item.unit), photo: Box = [0, 0, pixelSize.width, pixelSize.height];
  if (!block || !validBox(item.hint) || !within(photo, item.hint) || item.nearby.length !== 2) return;
  const ordered = [...item.nearby].sort((a, b) => center(a.bbox) - center(b.bbox));
  if (!ordered.some(leaf => leaf.slot === item.declaredSlot && leaf.faceIndex === item.faceIndex) ||
      new Set(ordered.map(leaf => leaf.slot)).size !== 2 || new Set(ordered.map(leaf => leaf.faceIndex)).size !== 2) return;
  const [left, right] = ordered.map(leaf => leaf.bbox);
  if (Math.abs(left[2] - right[0]) > 2 || Math.min(left[3], right[3]) - Math.max(left[1], right[1]) < Math.min(down(left), down(right)) * .65 ||
      !ordered.every(leaf => validBox(leaf.bbox) && within(photo, leaf.bbox) && overlap(leaf.bbox, item.hint) > 0)) return;

  // Geometry refinement can reorder fronts. Rebind to the validated source boxes, not their old ordinals.
  const leaves: MeasuredHandleReview['leaves'] = [];
  const mapped = new Map<string, typeof leaves[number]>();
  for (const [i, leaf] of ordered.entries()) {
    const bbox = normalized(leaf.bbox, pixelSize);
    const matches = block.faces.flatMap((face, index) => (face.kind === 'door' || face.kind === 'mirror') &&
      (face.count ?? 1) === 1 && (!face.surface || face.surface === 'front') &&
      overlap(face.bbox, bbox) >= Math.max(area(face.bbox), area(bbox)) * .88 ? [index] : []);
    if (matches.length !== 1 || leaves.some(saved => saved.faceIndex === matches[0])) return;
    const bound = { side: i === 0 ? 'left' as const : 'right' as const, faceIndex: matches[0], bbox: leaf.bbox };
    leaves.push(bound);
    mapped.set(leaf.slot, bound);
  }
  if (leaves.every(leaf => block.faces[leaf.faceIndex].pull)) return;
  const registered = [...input.layout.blocks].sort((a, b) => center(a.bbox) - center(b.bbox));
  const rank = registered.indexOf(block);
  const location = registered.length === 1 ? undefined : rank === 0 ? 'в левом корпусе' : rank === registered.length - 1 ?
    'в правом корпусе' : `в корпусе №${rank + 1} слева`;
  const needsEdgePulls = storageOrder(input.brief, input.notes ?? []).edgeMirrorPull;
  const missingMirrorPull = needsEdgePulls ? input.layout.blocks.flatMap(body => body.faces.filter(face => face.kind === 'mirror' && !face.pull?.bbox)) : [];
  const mirrorTarget = missingMirrorPull.length === 1 && leaves.some(leaf => block.faces[leaf.faceIndex] === missingMirrorPull[0]);
  if (missingMirrorPull.length && (!mirrorTarget || item.kind === 'knob')) return;
  const review: MeasuredHandleReview = { image, pixelSize, unit: item.unit, location, kind: mirrorTarget ? 'edge' : item.kind,
    sameFinish: item.sameFinish, hint: item.hint, leaves, choices: [] };
  const prepared = prepareCaseworkDimensions(input.layout, input.brief, { ...sources, notes: [...(input.notes ?? [])], views: [...input.views] });
  if (prepared.snapshot.kind !== 'casework') return;
  const bindings = prepared.snapshot.bindings.filter(binding => binding.kind === 'block');
  const rows = new Set(bindings.map(binding => binding.row));
  const groups = prepared.groups.map(group => ({ ...group, dimensions: group.dimensions.filter(row => rows.has(row.id)) }))
    .filter(group => group.dimensions.length);
  if (groups.length !== input.layout.blocks.length || groups.some(group => group.dimensions.length !== 3 ||
      group.dimensions.some(row => row.source !== 'measured' && row.source !== 'user'))) return;
  const draft: CaseworkDraft = { groups, snapshot: { ...prepared.snapshot, closurePlacement: 'measured-slots',
    depthDatum: input.depthDatum, requestText: input.requestText, bindings, measuredHandle: review } };
  const spec = measuredHandlePreflight(draft);
  if (item.choices.length !== 2) return draft;
  const base = compileScene(spec);
  const candidates = item.choices.flatMap(choice => {
    const leaf = mapped.get(choice.slot);
    if (!leaf || !ordered.some(member => member.slot === choice.slot && member.faceIndex === choice.faceIndex)) return [];
    const candidate = { side: leaf.side, faceIndex: leaf.faceIndex, bbox: choice.bbox };
    return checkedMeasuredPlacement(draft, candidate, 'reply', image, base) ? [candidate] : [];
  });
  if (candidates.length === 2 && new Set(candidates.map(choice => choice.side)).size === 2) review.choices = candidates;
  return draft;
}

export function measuredHandleSide(text: string): MeasuredHandleSide | undefined {
  const reply = text.trim().toLocaleLowerCase('ru').replace(/[.!?]+$/u, '').trim();
  if (/^(?:(?:на|к) )?лев(?:ая|ой|ую) (?:створк[аеу]|дверц[аеу])$/u.test(reply)) return 'left';
  if (/^(?:(?:на|к) )?прав(?:ая|ой|ую) (?:створк[аеу]|дверц[аеу])$/u.test(reply)) return 'right';
}

export function measuredHandleReply(draft: DimensionReviewDraft, text: string): DimensionReviewDraft | undefined {
  if (!measuredHandleDraft(draft)) return;
  const saved = draft.snapshot.measuredHandle;
  const side = measuredHandleSide(text), choice = saved.choices.find(item => item.side === side);
  return !saved.resolution && saved.choices.length === 2 && choice ? measuredPlacement(draft, choice, 'reply', saved.image) : undefined;
}

export function measuredHandleQuestion(review: MeasuredHandleReview): string {
  if (review.resolution) return 'По крупному плану определил, на какой створке ручка. Можно строить. Ответьте «Да».';
  const location = review.location ? ' ' + review.location : '';
  return review.choices.length === 2
    ? `На какой створке ручка у стыка${location}? Ответьте «На левой створке» или «На правой створке».`
    : `Для ручки у стыка${location} нужен крупный план. Пришлите кадр, где видны ручка, обе кромки створок и поперечный шов рядом. Конструкция по чертежу сохранена.`;
}

function measuredPlacement(draft: CaseworkDraft, choice: Placement, method: 'reply' | 'closeup', image: number): CaseworkDraft | undefined {
  const { snapshot } = draft, review = snapshot.measuredHandle;
  const leaf = review.leaves.find(item => item.side === choice.side && item.faceIndex === choice.faceIndex);
  if (!leaf || !validBox(choice.bbox) || !within(leaf.bbox, choice.bbox) ||
      overlap(review.hint, choice.bbox) < Math.min(area(review.hint), area(choice.bbox)) * .4) return;
  const bbox = normalized(choice.bbox, review.pixelSize), layout = structuredClone(snapshot.layout);
  const face = layout.blocks.find(block => block.id === review.unit)?.faces[choice.faceIndex];
  if (!face || face.pull || !validBox(bbox) || !within(face.bbox, bbox)) return;
  face.pull = { kind: review.kind, form: 'projecting', evidence: 'visual', bbox, sameFinish: review.sameFinish || undefined };
  return { ...draft, snapshot: { ...snapshot, layout, measuredHandle: { ...review, resolution: { method, side: choice.side, image } } } };
}

export function checkedMeasuredPlacement(draft: CaseworkDraft, choice: Placement, method: 'reply' | 'closeup', image: number,
  before?: ReturnType<typeof compileScene>): CaseworkDraft | undefined {
  const resolved = measuredPlacement(draft, choice, method, image);
  if (!resolved) return;
  try {
    const base = before ?? compileScene(measuredHandlePreflight(draft));
    const next = compileScene(buildReviewedCasework(resolved).spec);
    const oldSolids = base.solids ?? [], newSolids = next.solids ?? [];
    const existing = new Map(newSolids.map(part => [part.id, part]));
    const oldIds = new Set(oldSolids.map(part => part.id));
    const added = newSolids.filter(part => !oldIds.has(part.id));
    if (!isDeepStrictEqual(base.panels, next.panels) || oldSolids.some(part => !isDeepStrictEqual(part, existing.get(part.id))) ||
        added.filter(part => part.role === 'handle').length !== 1 || added.some(part => part.role !== 'handle' && part.role !== 'handle-post')) return;
    const ids = new Set(added.map(part => part.id));
    const owners = (next.motions ?? []).filter(motion => motion.tracks.some(track => track.partIds.some(id => ids.has(id))));
    if (owners.length !== 1 || !added.every(part => owners[0].tracks.some(track => track.partIds.includes(part.id)))) return;
    const oldOwner = base.motions?.find(motion => motion.id === owners[0].id);
    if (!oldOwner || !isDeepStrictEqual(oldOwner.tracks.map(track => [track.type, track.partIds]),
      owners[0].tracks.map(track => [track.type, track.partIds.filter(id => !ids.has(id))]))) return;
    const oldMotions = (base.motions ?? []).filter(motion => motion.id !== owners[0].id);
    const newMotions = (next.motions ?? []).filter(motion => motion.id !== owners[0].id);
    if (!isDeepStrictEqual(oldMotions, newMotions)) return;
    return resolved;
  } catch {
    return;
  }
}

function measuredHandlePreflight(draft: CaseworkDraft) {
  return compileFastCasework(reviewedCaseworkInput(draft), { verifySeatClearance: true, measuredHandlePreflight: true }).spec;
}
