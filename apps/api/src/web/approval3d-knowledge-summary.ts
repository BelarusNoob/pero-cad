import type { KnowledgeItem } from '../../../../scripts/approval3d/knowledge.js';
import { codes, type KnowledgeCard } from './approval3d-knowledge-index.js';

export function dimensions(card: KnowledgeCard, extensionAxes: ReadonlySet<'X' | 'Z'>): KnowledgeItem['dimensions'] {
  if (card.d) {
    const [, axis, , width, height, depth] = card.d;
    return { basis: 'drawer', orientation: 'drawer', widthAxis: axis === 0 ? 'X' : 'Z', width, height, depth };
  }
  if (!card.b) return;
  // Ось выдвижения и нормаль к фасаду задают глубину. Разнонаправленные
  // группы не имеют единственной доказанной ориентации всей огибающей.
  const depthAxes = new Set(extensionAxes);
  for (let i = 0; i < (card.n?.[1] ?? 0); i++) {
    const [role, , flags, thickness, , , min, size] = card.p![i];
    if (codes.role[role] !== 'front' || !(flags & 1) || !min || thickness <= 0 || size[1] <= thickness) continue;
    const axis = size[0] < size[2] ? 0 : 2;
    if (size[axis] <= 2 * thickness && size[0] !== size[2]) depthAxes.add(axis === 0 ? 'X' : 'Z');
  }
  if (depthAxes.size > 1) return;
  const [mode, x, height, z] = card.b;
  const turned = depthAxes.has('X');
  return {
    basis: mode === 1 ? 'panels' : mode === 2 ? 'partial' : 'component',
    orientation: extensionAxes.size ? 'extension' : depthAxes.size ? 'front' : 'assumed',
    widthAxis: turned ? 'Z' : 'X', width: turned ? z : x, height, depth: turned ? x : z,
  };
}

function drawer(d: NonNullable<KnowledgeCard['d']>): KnowledgeItem['drawer'] {
  const [scheme, , , , , , wall, , , bottom, rise, first, last, , , a, b] = d;
  return { scheme, wall, bottom, rise, overlap: [first, last], ...(a !== null || b !== null ? { gaps: [a, b] } : {}) };
}

const movement = {
  side: 'Вертикальная ось у боковой кромки фасада.',
  lower: 'Горизонтальная ось у нижней кромки фасада.',
  upper: 'Горизонтальная ось у верхней кромки фасада.',
  sliding: 'Фасад сдвигается вдоль своей плоскости.',
  extension: 'Группа панелей с дном выдвигается вместе.',
  complex: 'В образце есть сложное или вложенное движение.',
};

const evidence = {
  motionFitHint: 'В том же движении есть фурнитура с подходящей пометкой.',
  motion: 'Подбор по движению. Тип фурнитуры не установлен.',
  fitHint: 'У фурнитуры есть подходящая пометка. Связь с движением не установлена.',
  rootHint: 'Назначение подсказано названием группы.',
  subgroupHint: 'Подходящая пометка есть во вложенной группе. Связь с узлом не установлена.',
};

const risks = [
  'Образец изучен частично.',
  'Не все размеры панелей подтверждены.',
  'Не для всех деталей известно положение.',
  'Часть фурнитуры не удалось прочитать.',
  'Для части осей сверления неизвестны положение или деталь.',
  'Некоторые оси сверления пересекают несколько деталей.',
  'Есть повторяющиеся оси сверления.',
  'Движения крепежа и детали расходятся.',
  'Часть движений сложна или не привязана к модели.',
  'Обработки и форма контуров требуют проверки.',
  'Боковые интервалы различаются или известны не полностью.',
  'Заход дна в боковины не подтверждает наличие паза.',
  'Известно только количество движений.',
  'Проверьте совместимость версии модели.',
  'Сведения из дополнительного каталога требуют проверки.',
];

function panelSummary(card: KnowledgeCard): KnowledgeItem['panels'] {
  const read = card.n?.[1];
  if (!read || !card.p) return;
  const groups = new Map<string, NonNullable<KnowledgeItem['panels']>['groups'][number]>();
  // После собственных панелей идут возможные цели из соседних групп.
  for (const [role, stock, , thickness, , cuts] of card.p.slice(0, read)) {
    const machined = cuts > 0;
    const key = JSON.stringify([role, stock, thickness, machined]);
    const group = groups.get(key);
    if (group) {
      group.count++;
      continue;
    }
    const roleHint = codes.role[role];
    const stockHint = codes.stock[stock];
    groups.set(key, {
      ...(roleHint !== 'unknown' && { roleHint }), ...(stockHint !== 'unknown' && { stockHint }),
      thickness, machined, count: 1,
    });
  }
  // В сводке стола единственная столешница важнее серии безымянных деталей.
  function priority(role?: string) {
    if (role === 'worktop') return 0;
    if (role === 'side' || role === 'bottom' || role === 'front') return 1;
    return role ? 2 : 3;
  }
  const ranked = [...groups.values()].sort((a, b) => priority(a.roleHint) - priority(b.roleHint) || b.count - a.count);
  return { read, groups: ranked.slice(0, 8), ...(ranked.length > 8 && { truncated: true }) };
}

export function summarize(card: KnowledgeCard, item: KnowledgeItem, differences: string[]) {
  const { reasons, warnings, dimensions, mechanism, motion } = item;
  const panels = panelSummary(card);
  if (panels) item.panels = panels;
  if (card.n) {
    item.placements = card.n[2];
    item.axisDefinitions = card.n[7];
  }
  const family = codes.family[card.s[4]];
  if (family !== 'unknown') {
    item.familyHint = family;
    reasons.push(`В каталоге группа помечена как «${family}».`);
  }
  if (card.d) {
    item.drawer = drawer(card.d);
    reasons.push('По пяти панелям определены размеры возможного короба. Высота указана без дна.');
    warnings.push('Боковые интервалы измерены до соседних плоскостей. Принадлежность стойкам не проверена.');
  } else if (dimensions?.basis === 'panels') {
    reasons.push('Размеры охватывают панели группы без фурнитуры.');
  } else if (dimensions?.basis === 'partial') {
    warnings.push('Размеры оценены по части панелей.');
  } else if (dimensions?.basis === 'component') {
    warnings.push('Указаны локальные размеры компонента.');
  }
  if (dimensions?.orientation === 'assumed') {
    warnings.push('Ориентация не установлена. Ширина условно указана по X, глубина по Z.');
  } else if (card.b && !dimensions) {
    warnings.push('Направления панелей или выдвижения различаются. Ширина и глубина группы не установлены.');
  }
  if (motion) reasons.push(movement[motion.kind]);
  if (mechanism) reasons.push(evidence[mechanism.basis]);
  if (item.estimated) warnings.push('Количество ящиков и дверей оценено по геометрии и движениям.');
  if (differences.length) warnings.push(`Близкий аналог. Есть отличия по ${differences.join(', ')}.`);
  const d = card.d;
  let risk = card.r;
  if (d && (d[15] === null || d[16] === null || d[15] !== d[16])) risk |= 1 << 10;
  if (d?.[0] === 3) risk |= 1 << 11;
  for (const [i, text] of risks.entries()) if (risk & (1 << i)) warnings.push(text);
  return item;
}
