import type { CompoundPhotoNode, CompoundPhotoPerception } from './compound-photo-perception.js';
import { statedCaseworkDepthDatum } from './dimensions.js';
import { literalReferenceAxes } from './reference-measurements.js';

type Group = { label: string; quote: string; nodeIds: string[] };
export type CompoundWrittenGroup = Group & (
  { kind: 'per-unit'; widthMm: number; heightMm: number; depthMm: number } |
  { kind: 'row'; orderedNodeIds?: string[]; spanNodeId?: string; widthMm?: number; heightMm?: number;
    bodyDepthMm?: number; closedDepthMm?: number }
);

type Assembly = CompoundPhotoPerception['assembly'];
type Contact = Extract<Assembly['relations'][number], { kind: 'contact' }>;
type Orientation = 'upper' | 'lower' | 'left' | 'right';
const text = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
const words = (value: string): string[] => text(value).match(/[\p{L}]+/gu) ?? [];
const collective = /^(?:ряд(?:а|у|ом|е|ы|ов)?|групп(?:а|ы|у|е|ой)?|лини(?:я|и|ю|ей)|row|bank|group|run)$/u;
const mounted = /^(?:навесн|подвесн|настенн|wall|hanging)/u;
const nouns = [
  /^(?:куб(?:а|у|ом|е|ы|ов|ам|ами|ах)?|cubes?)$/u,
  /^(?:шкаф\p{L}*|пенал\p{L}*|cabinets?|cupboards?)$/u,
  /^(?:тумб\p{L}*|комод\p{L}*|pedestals?|sideboards?)$/u,
  /^(?:стеллаж\p{L}*|shelving)$/u,
  /^(?:модул\p{L}*|секц\p{L}*|блок\p{L}*|корпус\p{L}*|modules?|sections?|units?|blocks?)$/u,
] as const;
const pluralNoun = /^(?:кубы|кубов|кубам|кубами|шкафы|шкафов|шкафами|пеналы|пеналов|тумбы|тумб|тумбами|комоды|комодов|стеллажи|стеллажей|модули|модулей|секций|секции|блоки|блоков|корпусы|корпуса|корпусов|cubes|cabinets|cupboards|pedestals|sideboards|modules|sections|units|blocks)$/u;
const number = String.raw`\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?`;
const unit = String.raw`(?:мм|см|mm|cm|м|m)(?!\p{L})`;
const measure = `(${number})\\s*(${unit})?`;
const headDimension = new RegExp(`(?<![\\p{L}\\d])(?:[швгwhd]\\s*)?${number}(?=\\s*(?:${unit}|[xх×]|(?:в|по)\\s+(?:ширин|высот|глубин|длин)\\p{L}*))`, 'u');
const uncertain = /(?<!\p{L})(?:около|примерно|приблизительно|ориентировочно|порядка|плюс-минус|about|approx\p{L}*|или|or)(?!\p{L})|[≈~±]\s*\d|\d\s*[-–…]\s*\d/u;
const points = (node: CompoundPhotoNode) => node.planes.find(plane => plane.face === 'front')?.quad;

function orientation(tokens: string[]): Orientation | undefined {
  if (tokens.some(word => /^(?:верхн\p{L}*|upper|top)$/u.test(word))) return 'upper';
  if (tokens.some(word => /^(?:нижн\p{L}*|lower|bottom)$/u.test(word))) return 'lower';
  if (tokens.some(word => /^(?:лев\p{L}*|left)$/u.test(word))) return 'left';
  if (tokens.some(word => /^(?:прав\p{L}*|right)$/u.test(word))) return 'right';
}

const declaredName = (heading: string) => /[«"]([^»"]+)[»"]/u.exec(heading)?.[1] ??
  /(?<!\p{L})(?:серии|коллекции|series|collection)\s+([\p{L}\p{N}-]+)/u.exec(heading)?.[1];
function nameMatches(node: CompoundPhotoNode, name: string) {
  const tokens: string[] = text(node.name).match(/[\p{L}\p{N}]+/gu) ?? [];
  const signature: string[] = text(name).match(/[\p{L}\p{N}]+/gu) ?? [];
  return signature.length > 0 && signature.every(token => tokens.includes(token));
}

const mmFactor = (value: string) => /^(?:см|cm)$/u.test(value) ? 10 : /^(?:м|m)$/u.test(value) ? 1000 : 1;
const mm = (value: string, scale: number) => Number(value.replace(/[ \u00a0]/gu, '').replace(',', '.')) * scale;
const valid = (value: number): boolean => value > 0 && value <= 12000;

function tuple(quote: string) {
  const axis = '[швгwhd]';
  const token = `(${axis})?\\s*${measure}`;
  const join = '\\s*[xх×]\\s*';
  const pattern = new RegExp(`(?<![\\p{L}\\d])${token}${join}${token}${join}${token}(?![\\p{L}\\d]|${join}\\d)`, 'gu');
  const matches = [...quote.matchAll(pattern)];
  if (matches.length !== 1) return;
  const match = matches[0], after = quote.slice(match.index + match[0].length);
  const order = new RegExp(`^\\s*\\(\\s*(${axis})${join}(${axis})${join}(${axis})\\s*\\)`, 'u').exec(after);
  const keys: Record<string, 'width' | 'height' | 'depth'> = { ш: 'width', w: 'width', в: 'height', h: 'height', г: 'depth', d: 'depth' };
  const axes = [match[1] || order?.[1] || 'ш', match[4] || order?.[2] || 'в', match[7] || order?.[3] || 'г'].map(key => keys[key]);
  const units = [match[3], match[6], match[9]], scales = new Set(units.filter(Boolean).map(mmFactor));
  if (new Set(axes).size !== 3 || scales.size > 1 && units.some(value => !value)) return;
  const values = [match[2], match[5], match[8]].map((value, index) => mm(value, units[index] ? mmFactor(units[index]) : [...scales][0] ?? 1));
  if (!values.every(valid)) return;
  return Object.fromEntries(axes.map((key, i) => [key, values[i]])) as Record<'width' | 'height' | 'depth', number>;
}

function permittedHeading(quote: string) {
  const start = quote.search(headDimension);
  const before = (start >= 0 ? quote.slice(0, start) : '').trim();
  // A nearby prop may mention a row in its location. The measurement still belongs to that prop.
  return before.split(/\s+(?:на|над|под|около|возле|перед|рядом с|above|below|under|next to)\s+/u, 1)[0];
}

function depthDatums(quote: string, fallback: number | undefined) {
  const depth = /(?<!\p{L})(?:глубин\p{L}*|depth)(?!\p{L})/u.exec(quote);
  const body = String.raw`(?:корпус\p{L}*|каркас\p{L}*|(?:без\s+(?:установленн\p{L}*\s+)?фасад\p{L}*)|carcass|body|without\s+(?:the\s+)?fronts?)`;
  const closed = String.raw`(?:с\s+(?:(?:закрыт|установлен|навешенн)\p{L}*\s+)?фасад(?:ом|ами)|с\s+учетом\s+фасад\p{L}*|включая\s+фасад\p{L}*|(?:with|including)\s+(?:the\s+)?(?:closed\s+)?fronts?)`;
  if (!depth) return { closedDepthMm: fallback };
  const clause = quote.slice(depth.index).split(/,(?!\d)\s*(?=(?:ширин|высот|длин|width|height|length)\p{L}*)/u, 1)[0];
  const allUnits = new Set([...clause.matchAll(new RegExp(`${number}\\s*(${unit})`, 'gu'))].map(match => mmFactor(match[1])));
  const inherited = allUnits.size === 1 ? [...allUnits][0] : 1;
  function read(qualifier: string) {
    const prefix = new RegExp(`(?<!\\p{L})${qualifier}(?!\\p{L})\\s*(?:[:=—–-]\\s*)?${measure}`, 'gu');
    const suffix = new RegExp(`(?<![\\p{L}\\d])${measure}\\s*${qualifier}(?!\\p{L})`, 'gu');
    return new Set([...clause.matchAll(prefix), ...clause.matchAll(suffix)]
      .map(match => mm(match[1], match[2] ? mmFactor(match[2]) : inherited)).filter(valid));
  }
  const primary = [...read(body)], inclusive = [...read(closed)];
  if (primary.length > 1 || inclusive.length > 1 || primary[0] !== undefined && inclusive[0] !== undefined && inclusive[0] < primary[0]) return;
  const plain = primary[0] === undefined && statedCaseworkDepthDatum(clause) !== 'including-hardware' ? fallback : undefined;
  return { bodyDepthMm: primary[0], closedDepthMm: inclusive[0] ?? plain };
}

const contacts = (assembly: Assembly) => assembly.relations.filter((relation): relation is Contact => relation.kind === 'contact');
function connected(starts: readonly string[], eligible: ReadonlySet<string>, links: readonly Contact[]) {
  const found = new Set(starts);
  for (const member of found) for (const link of links) {
    const neighbor = link.lowerId === member ? link.upperId : link.upperId === member ? link.lowerId : undefined;
    if (neighbor && eligible.has(neighbor)) found.add(neighbor);
  }
  return [...found];
}

function perUnitMembers(assembly: Assembly, heading: string): string[] {
  const terms = words(heading);
  if (!terms.some(term => pluralNoun.test(term) || /^(?:кажд\p{L}*|each)$/u.test(term))) return [];
  const what = nouns.find(match => terms.some(term => match.test(term)));
  if (!what) return [];
  const name = declaredName(heading);
  const matching = assembly.nodes.filter(node => node.kind === 'casework' && (!name || nameMatches(node, name)) &&
    words(node.name.split(/[,;:]|\s+с\s+/u, 1)[0]).some(term => what.test(term)));
  const position = orientation(terms), asksMounted = terms.some(term => mounted.test(term));
  if (!position && !asksMounted) return matching.map(node => node.id);
  const grounded = new Set(assembly.relations.flatMap(relation => relation.kind === 'ground' ? [relation.nodeId] : []));
  const opposite = position === 'left' ? 'right' : position === 'right' ? 'left' : position === 'lower' ? 'upper' : undefined;
  const members = matching.filter(node => (!opposite || orientation(words(node.name)) !== opposite) &&
    ((position !== 'upper' && !asksMounted) || !grounded.has(node.id)));
  const named = members.filter(node => orientation(words(node.name)) === position);
  const seeds = named.length && position ? named : members.filter(node => (asksMounted || position === 'upper') && words(node.name).some(term => mounted.test(term)));
  if (!seeds.length) return [];
  // The named top band and attached units belong to one bank even when their own labels mention its lower tiers.
  return connected(seeds.map(node => node.id), new Set(members.map(node => node.id)), contacts(assembly));
}

type Run = { members: string[]; covers: string[] };
function orderedRun(members: string[], links: Contact[]) {
  const ids = new Set(members), ties = links.filter(link => ids.has(link.lowerId) && ids.has(link.upperId) && link.axis && link.axis !== 'y');
  if (ties.length !== members.length - 1 || new Set(ties.map(tie => tie.axis)).size !== 1 ||
      new Set(ties.map(tie => tie.lowerId)).size !== ties.length || new Set(ties.map(tie => tie.upperId)).size !== ties.length) return;
  const first = members.find(member => !ties.some(tie => tie.upperId === member));
  const order: string[] = [];
  for (let id = first; id && order.length < members.length; id = ties.find(tie => tie.lowerId === id)?.upperId) order.push(id);
  if (order.length === members.length) return order;
}

function rowMembers(assembly: Assembly, heading: string) {
  const nodes = new Map(assembly.nodes.map(node => [node.id, node]));
  const cabinet = new Set(assembly.nodes.filter(node => node.kind === 'casework').map(node => node.id));
  const links = contacts(assembly), runs = new Map<string, Run>();
  const add = (members: string[], cover?: string) => {
    if (members.length < 2) return;
    const key = [...new Set(members)].sort().join(':');
    const run = runs.get(key) ?? { members: [...new Set(members)], covers: [] };
    if (cover) run.covers.push(cover);
    runs.set(key, run);
  };
  for (const axis of ['x', 'z']) for (const member of cabinet) {
    add(connected([member], cabinet, links.filter(link => link.axis === axis)));
  }
  for (const node of assembly.nodes) {
    if (!['worktop', 'panel'].includes(node.kind) || !node.planes.some(plane => plane.face === 'top')) continue;
    const below = links.filter(link => link.upperId === node.id && (link.axis ?? 'y') === 'y' && cabinet.has(link.lowerId));
    add(below.map(link => link.lowerId), node.id);
  }
  const position = orientation(words(heading)), name = declaredName(heading);
  const named = (id: string) => {
    const node = nodes.get(id)!;
    if (name) return nameMatches(node, name);
    const terms = words(node.name);
    return Boolean(position && orientation(terms) === position && terms.some(word => collective.test(word)));
  };
  const individuallyNamed = [...cabinet].filter(named);
  if (individuallyNamed.length > 1 && ![...runs.values()].some(run => run.members.length === individuallyNamed.length &&
    individuallyNamed.every(id => run.members.includes(id))))
    add(individuallyNamed);
  const ground = new Set(assembly.relations.flatMap(relation => relation.kind === 'ground' ? [relation.nodeId] : []));
  const candidates = [...runs.values()].flatMap(run => {
    const covers = run.covers.filter(named);
    const nameCount = run.members.filter(named).length;
    if (name && !covers.length && nameCount !== run.members.length) return [];
    const allGround = run.members.every(member => ground.has(member));
    const mountedRun = position === 'upper' && ground.size > 0 && !run.members.some(member => ground.has(member));
    const score = covers.length ? 4 : nameCount === run.members.length ? 3 : nameCount ? 2 : position === 'lower' && allGround || mountedRun ? 1 : 0;
    const floor = run.members.flatMap(member => points(nodes.get(member)!)?.map(point => point[1]) ?? []);
    return [{ ...run, covers: covers.length ? covers : run.covers, score, floor }];
  }).sort((a, b) => b.score - a.score);
  const best = candidates.filter(({ score }) => score === candidates[0]?.score);
  let selected = best.length === 1 && (!position || best[0].score > 0) ? best[0] : undefined;
  if (!selected && best.length > 1 && (position === 'lower' || position === 'upper')) {
    const separated = best.filter(a => a.floor.length && best.every(b => a === b || b.floor.length && (position === 'lower' ?
      Math.min(...a.floor) > Math.max(...b.floor) : Math.max(...a.floor) < Math.min(...b.floor))));
    if (separated.length === 1) selected = separated[0];
  }
  if (!selected) return;
  return { nodeIds: selected.members, orderedNodeIds: orderedRun(selected.members, links),
    spanNodeId: selected.covers.length === 1 ? selected.covers[0] : undefined };
}

/** Bind literal dimensions to casework members supported by the source labels and contacts. */
export function readCompoundGroupDimensions(observation: CompoundPhotoPerception, brief: string): CompoundWrittenGroup[] {
  const result: CompoundWrittenGroup[] = [];
  for (const clause of brief.split(/[;!?\n]|\.(?!\d)/u)) {
    const quote = clause.trim(), normalized = text(quote), heading = permittedHeading(normalized);
    if (!heading || uncertain.test(normalized)) continue;
    const axes = { ...tuple(normalized), ...literalReferenceAxes(normalized) };
    const label = quote.slice(0, heading.length).replace(/[\s:–—-]+$/u, '');
    const { width, height, depth } = axes;
    if (words(heading).some(term => collective.test(term)) && !/(?<!\p{L})(?:кажд\p{L}*|each)(?!\p{L})/u.test(heading)) {
      const members = rowMembers(observation.assembly, heading), datums = depthDatums(normalized, depth);
      if (members && datums && [width, height, datums.bodyDepthMm, datums.closedDepthMm].some(value => value !== undefined))
        result.push({ kind: 'row', label, quote, ...members, widthMm: width, heightMm: height, ...datums });
    } else if (width !== undefined && height !== undefined && depth !== undefined) {
      const nodeIds = perUnitMembers(observation.assembly, heading);
      if (nodeIds.length > 1) result.push({ kind: 'per-unit', label, quote, nodeIds, widthMm: width, heightMm: height, depthMm: depth });
    }
  }
  return result;
}
