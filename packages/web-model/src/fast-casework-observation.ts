import { photoCaseworkHardware } from './fast-casework-hardware.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { modelError } from './spec.js';
import { specifiedStorageInventory } from './storage-inventory.js';

type Box = readonly [number, number, number, number];
const overlap = (a: Box, b: Box, axis: 0 | 1) => Math.max(0, Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]));
const span = (box: Box, axis: 0 | 1) => box[axis + 2] - box[axis];
const coincides = (a: Box, b: Box) => overlap(a, b, 0) >= .82 * Math.max(span(a, 0), span(b, 0)) &&
  overlap(a, b, 1) >= .7 * Math.max(span(a, 1), span(b, 1));

function groupFingerPullDoors(block: FastPerception['blocks'][number]) {
  type Face = typeof block.faces[number];
  const candidates = block.faces.filter(face => face.kind === 'door' && (face.count ?? 1) === 1)
    .sort((a, b) => a.bbox[0] - b.bbox[0]);
  const pairs: [Face, Face, NonNullable<Face['pull']>][] = [];
  for (let i = 1; i < candidates.length; i++) {
    const a = candidates[i - 1], b = candidates[i];
    const w1 = span(a.bbox, 0), w2 = span(b.bbox, 0), h = Math.max(span(a.bbox, 1), span(b.bbox, 1));
    if (a.finish !== b.finish || Math.abs(a.bbox[2] - b.bbox[0]) > Math.min(w1, w2) * .045 ||
        Math.abs(w1 - w2) > Math.max(w1, w2) * .12 || Math.abs(a.bbox[1] - b.bbox[1]) > h * .035 ||
        Math.abs(a.bbox[3] - b.bbox[3]) > h * .035) continue;
    if ([a, b].some(face => face.pull && face.pull.kind !== 'recessed')) continue;
    const seam = (a.bbox[2] + b.bbox[0]) / 2;
    const grip = [a.pull, b.pull].find(pull => pull?.kind === 'recessed' && pull.bbox &&
      Math.abs((pull.bbox[0] + pull.bbox[2]) / 2 - seam) < Math.min(w1, w2) * .18);
    if (grip) pairs.push([a, b, grip]);
  }
  for (const [a, b, pull] of pairs) {
    if (pairs.filter(pair => pair.includes(a) || pair.includes(b)).length !== 1) continue;
    const envelope: Face = { ...a, count: 2, repeat: 'x', pull,
      bbox: [a.bbox[0], Math.min(a.bbox[1], b.bbox[1]), b.bbox[2], Math.max(a.bbox[3], b.bbox[3])] };
    block.faces = block.faces.flatMap(face => face === a ? [envelope] : face === b ? [] : [face]);
  }
}

/** Resolve independent observations about the same visible component before dimension confirmation. */
export function reconcilePhotoCaseworkLayout(source: FastPerception, brief: string, notes: readonly SourceNote[] = []): FastPerception {
  if (!source.sources.some(image => image.image === source.visualImage && image.role === 'appearance')) return source;
  const layout = structuredClone(source);
  const literal = [brief, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed)).flatMap(note => note.requirements)];
  const hardware = photoCaseworkHardware(literal);
  const ordered = new Set([hardware.drawers?.count, specifiedStorageInventory(brief, notes).drawers,
    verifiedReferenceCounts(brief).drawers].filter((n): n is number => n !== undefined));
  if (ordered.size > 1) throw modelError('MODEL_INVALID', 'Количество выдвижных ящиков и комплектов направляющих в задании различается.');
  const expected = [...ordered][0];
  const expectedIsVisible = !/внутренн\p{L}*\s+(?:выдвижн\p{L}*\s+)?ящик|ящик\p{L}*\s+за\s+двер/iu.test(brief);
  let found = 0;
  const duplicates = new Set<FastPerception['blocks'][number]['faces'][number]>();
  for (const block of layout.blocks) {
    groupFingerPullDoors(block);
    const addons = layout.accessories.filter(addon => addon.parentId === block.id);
    const shelves = addons.filter(addon => addon.kind === 'shelf');
    const measuredDrawers = block.faces.filter(face => face.kind === 'drawer');
    for (const drawer of measuredDrawers) {
      found += drawer.count ?? 1;
      if ((drawer.count ?? 1) === 1 && shelves.some(shelf => coincides(drawer.bbox, shelf.bbox))) duplicates.add(drawer);
    }
    const missingLights = !addons.some(addon => addon.kind === 'light');
    const litOpening = block.faces.filter(face => face.kind === 'open' && /led|подсветк/iu.test(face.finish ?? ''));
    if (hardware.lightKelvin !== undefined && missingLights && litOpening.length === 1) {
      const [left, top, right, bottom] = litOpening[0].bbox;
      const y = top + Math.round((bottom - top) * .1);
      const stem = block.id.slice(0, 22) + '-led';
      let id = stem;
      for (let n = 2; layout.accessories.some(addon => addon.id === id) || layout.blocks.some(other => other.id === id); n++) id = stem + '-' + n;
      layout.accessories.push({ id, kind: 'light', parentId: block.id, bbox: [left, y, right, Math.min(bottom, y + 5)] });
    }
  }
  if (duplicates.size && (expected === undefined || found - duplicates.size === expected)) {
    for (const block of layout.blocks) block.faces = block.faces.filter(face => !duplicates.has(face));
    found -= duplicates.size;
  }
  if (expected !== undefined && expectedIsVisible && found !== expected) {
    throw modelError('MODEL_INVALID', `Нужна локальная сверка фасадов. В ТЗ ${expected} выдвижных ящиков, на разметке ${found}. Укажи отдельные видимые ящики, полки и неподвижные детали.`);
  }
  for (const block of layout.blocks) {
    const seats = layout.accessories.filter(addon => addon.parentId === block.id && addon.kind === 'seat');
    for (const seat of seats) {
      const owned = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1 &&
        overlap(face.bbox, seat.bbox, 0) >= .8 * span(seat.bbox, 0) &&
        seat.bbox[3] > face.bbox[1] && seat.bbox[3] < face.bbox[3] - 4);
      if (owned.length !== 1) continue;
      const drawer = owned[0];
      const below = [...block.faces].filter(face => face.kind === 'open' && face.bbox[1] < seat.bbox[1] && face.bbox[3] <= seat.bbox[3] &&
        overlap(face.bbox, seat.bbox, 0) >= .8 * span(seat.bbox, 0)).sort((a, b) => b.bbox[3] - a.bbox[3]);
      if (!below.length) continue;
      drawer.bbox[1] = seat.bbox[3];
      below[0].bbox[3] = seat.bbox[3];
    }
    const drawers = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1);
    for (const opening of block.faces.filter(face => face.kind === 'open')) {
      const under = drawers.filter(drawer => overlap(opening.bbox, drawer.bbox, 0) >= .78 * Math.max(span(opening.bbox, 0), span(drawer.bbox, 0)) &&
        drawer.bbox[1] > opening.bbox[1] + span(opening.bbox, 1) * .5 && drawer.bbox[1] < opening.bbox[3] &&
        drawer.bbox[3] >= opening.bbox[3] - span(drawer.bbox, 1) * .2);
      if (under.length === 1) opening.bbox[3] = under[0].bbox[1];
    }
  }
  return layout;
}
