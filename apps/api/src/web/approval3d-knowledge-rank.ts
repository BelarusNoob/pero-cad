import type { KnowledgeItem, KnowledgeMotion, KnowledgeQuery } from '../../../../scripts/approval3d/knowledge.js';
import { codes, type KnowledgeCard } from './approval3d-knowledge-index.js';

type Motion = NonNullable<KnowledgeCard['m']>[number];
type Mechanism = NonNullable<KnowledgeQuery['mechanism']>;
type Movement = { raw: Motion; summary: KnowledgeMotion };

function has(mask: number, names: readonly string[], name: string) {
  const i = names.indexOf(name);
  return i >= 0 && Math.floor(mask / 2 ** i) % 2 === 1;
}

// Допускаем небольшой поворот локальных осей при экспорте. Косой сдвиг не
// доказывает ни выдвижения, ни раздвижения дверей.
function parallel(vector: readonly number[], axis: number) {
  return Math.abs(vector[axis]) > 0 && vector.every((v, i) => i === axis || Math.abs(v) <= Math.abs(vector[axis]) / 100);
}

function classify(card: KnowledgeCard, motion: Motion): KnowledgeMotion | undefined {
  const [flags, origin, vector, angle, , , refs] = motion;
  if (!(flags & 2) || !origin || !vector) return;
  const panels = refs.map(i => card.p![i]);
  if (!panels.length || panels.some(p => !(p[2] & 1) || !p[6])) return;
  if (flags & 12) {
    if (panels.some(panel => codes.role[panel[0]] === 'front')) return { kind: 'complex' };
    return;
  }
  const translation = flags & 1;
  const travel = () => Math.round(Math.hypot(...vector) * 1000) / 1000;
  if (translation && panels.length >= 3 && panels.some(p => codes.role[p[0]] === 'bottom') &&
    (parallel(vector, 0) || parallel(vector, 2))) {
    return { kind: 'extension', travel: travel() };
  }
  if (panels.length !== 1 || codes.role[panels[0][0]] !== 'front') return;
  const [, , , thickness, , , min, size] = panels[0];
  if (!min || thickness <= 0 || size[1] <= thickness) return;
  const width = size[0] > size[2] ? 0 : 2;
  const normal = width === 0 ? 2 : 0;
  if (size[normal] > 2 * thickness || size[width] <= size[normal]) return;
  if (translation) {
    if (parallel(vector, width)) return { kind: 'sliding', travel: travel() };
    return;
  }
  if (!angle || origin[normal] < min[normal] - thickness || origin[normal] > min[normal] + size[normal] + thickness) return;
  // Положение оси относительно подвижной панели. Знак угла зависит от направления оси.
  const atEdge = (axis: number, far: boolean) =>
    Math.abs(origin[axis] - min[axis] - (far ? size[axis] : 0)) <= Math.min(thickness, size[axis] / 10);
  if (parallel(vector, 1) && (atEdge(width, false) || atEdge(width, true))) return { kind: 'side', angle };
  if (!parallel(vector, width)) return;
  if (atEdge(1, true)) return { kind: 'upper', angle };
  if (atEdge(1, false)) return { kind: 'lower', angle };
}

function mechanismBasis(card: KnowledgeCard, kind: Mechanism, movement?: Movement): KnowledgeItem['mechanism'] {
  const name = kind === 'runner' ? 'guide' : kind === 'slide' ? 'sliding' : kind;
  const fits = (i: number) => has(card.f![i][1], codes.fit, name);
  const linked = movement?.raw[7].some(fits);
  const direction = movement?.summary.kind;
  switch (kind) {
    case 'concealed': return; // В словарях нет такого подтверждения. Интервал не задаёт тип направляющей.
    case 'hinge': if (direction !== 'side') return; break;
    case 'lift': if (direction !== 'upper') return; break;
    case 'drop': if (direction !== 'lower') return; break;
    case 'slide': if (direction !== 'sliding' || card.d || codes.family[card.s[4]] === 'Ящик') return; break;
    case 'fold': if (direction !== 'complex' || !has(card.h[0], codes.hint, 'fold')) return; break;
    case 'runner':
      if (movement && direction !== 'extension') return;
      if (!card.d && direction !== 'extension' && codes.family[card.s[4]] !== 'Ящик') return;
      break;
  }
  if (linked) return { kind, basis: 'motionFitHint' };
  if (kind === 'lift' || kind === 'hinge' || kind === 'drop' || kind === 'slide') return { kind, basis: 'motion' };
  if (card.f?.some((_, i) => fits(i))) return { kind, basis: 'fitHint' };
  if (has(card.h[1], codes.hint, name)) return { kind, basis: 'rootHint' };
  if (has(card.h[0], codes.hint, name)) return { kind, basis: 'subgroupHint' };
}

export function matchMovements(card: KnowledgeCard, query: KnowledgeQuery) {
  const movements: Movement[] = [];
  for (const raw of card.m ?? []) {
    const summary = classify(card, raw);
    if (summary) movements.push({ raw, summary });
  }
  const extensionAxes = new Set<'X' | 'Z'>();
  const drawers = new Set<number>();
  const doors = new Set<number>();
  for (const { raw, summary } of movements) {
    if (summary.kind === 'complex') continue;
    if (summary.kind === 'extension') extensionAxes.add(parallel(raw[2]!, 0) ? 'X' : 'Z');
    (summary.kind === 'extension' ? drawers : doors).add(raw[6][0]);
  }
  // Нулевое число распознанных движений не доказывает отсутствие створок или ящиков.
  const drawerCount = drawers.size || (card.d ? 1 : undefined);
  const doorCount = doors.size || undefined;
  if (query.drawers !== undefined && query.drawers !== drawerCount) return;
  if (query.doors !== undefined && query.doors !== doorCount) return;
  const estimated = drawerCount || doorCount ? {
    ...(drawerCount && { drawers: drawerCount }), ...(doorCount && { doors: doorCount }),
  } : undefined;
  const { mechanism, travel } = query;
  const candidates = movements.filter(({ summary }) => {
    if (travel !== undefined && summary.travel === undefined) return false;
    // Запрошенное движение определяем по виду механизма, затем по составу.
    // Движения фурнитуры и сложные траектории не заменяют выдвижения и повороты.
    if (mechanism && ['hinge', 'lift', 'drop', 'slide', 'fold', 'runner'].includes(mechanism)) return true;
    if (query.drawers || query.family === 'drawer') return summary.kind === 'extension';
    if (query.doors) return summary.kind !== 'extension' && summary.kind !== 'complex';
    return summary.kind !== 'complex';
  });
  if (travel !== undefined) candidates.sort((a, b) => Math.abs(a.summary.travel! - travel) - Math.abs(b.summary.travel! - travel));
  if (!mechanism) {
    if (travel !== undefined && !candidates.length) return;
    return { extensionAxes, estimated, motion: candidates[0]?.summary, mechanism: undefined };
  }
  for (const candidate of candidates) {
    const match = mechanismBasis(card, mechanism, candidate);
    if (!match) continue;
    if (match.basis === 'motionFitHint' || match.basis === 'motion' || mechanism === 'fold' ||
      (mechanism === 'runner' && candidate.summary.kind === 'extension')) {
      return { extensionAxes, estimated, motion: candidate.summary, mechanism: match };
    }
  }
  if (travel !== undefined) return;
  const match = mechanismBasis(card, mechanism);
  if (match) return { extensionAxes, estimated, motion: undefined, mechanism: match };
}

export function foldHint(card: KnowledgeCard) {
  if (codes.scope[card.s[2]] === 'mechanism' && has(card.h[1], codes.hint, 'fold') &&
      card.m?.some(m => (m[0] & 12) && m[7].length) && card.m.every(m => !m[6].length)) {
    return 'В названии узла упоминается складной механизм.';
  }
}

// Метки относятся только к самому механизму. Указание на опускание в любой
// части группы исключает даже предположение о подъёмнике.
export function liftHint(card: KnowledgeCard) {
  if (codes.scope[card.s[2]] !== 'mechanism' || !card.f?.length || card.m?.length || card.n?.[11]) return;
  const [all, root] = card.h;
  if (!has(root, codes.hint, 'lift') || has(root, codes.hint, 'drop') || has(all, codes.hint, 'drop') ||
      card.f.some(fit => has(fit[1], codes.fit, 'drop'))) return;
  if (has(root, codes.hint, 'aventos')) return 'В названии узла упоминается Aventos.';
  if (has(root, codes.hint, 'gas')) return 'В названии узла упоминается газовый подъёмник.';
}
