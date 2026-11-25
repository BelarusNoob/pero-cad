import { axes, projectedRange } from './contours.js';
import { readDimensionCorrections } from './dimension-review-edits.js';
import type { DimensionGroup, DimensionReviewDraft, DimensionReviewSnapshot } from './dimension-review-types.js';
import { editExisting } from './edit-plan.js';
import { framePoint } from './frames.js';
import { size } from './geometry-schema.js';
import type { WebTurnInput } from './planner.js';
import { compileScene } from './scene.js';
import { modelError, type Scene, type ScenePanel, type Vec2, type Vec3, type WebSpec } from './spec.js';

type ComponentSnapshot = Extract<DimensionReviewSnapshot, { kind: 'component' }>;
type Axis = ComponentSnapshot['bindings'][number]['axis'];
type Measure = { label: string; axis: Axis; valueMm: number };
type Resize = { u?: number; v?: number; thickness?: number };
const localAxes = ['uSize', 'vSize', 'thickness'] as const;
const resizeAxes = ['u', 'v', 'thickness'] as const;
const unitAxes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const measureLabels = ['Ширина', 'Высота', 'Глубина', 'Толщина'] as const;
const measureWords = [/ширин|шире/u, /высот|выше|ниже/u, /глубин|глубже/u, /толщ|толст|тоньше/u] as const;
const partWords = {
  shelf: 'пол(?:к[а-я]*|ок)',
  partition: 'перегород(?:к[а-я]*|ок)',
  door: 'створ(?:к[а-я]*|ок)|двер[а-яь]*|полотн[а-я]*',
  front: 'фасад(?:а|у|е|ом|ы|ов|ам|ами|ах)?',
  panel: 'панел[а-яь]*|плит(?:а|ы|е|у|ой|ами)?',
  side: 'боковин[а-я]*',
  countertop: 'столешниц[а-я]*',
  part: 'детал(?:ь|и|ей|ям|ями|ях)',
} as const;
type PartKind = keyof typeof partWords;
const word = (pattern: string) => new RegExp(`(?<![\\p{L}])(?:${pattern})(?![\\p{L}])`, 'u');
const partWord = Object.values(partWords).join('|');
const partKinds = (s: string) => (Object.keys(partWords) as PartKind[]).filter(kind => word(partWords[kind]).test(s));
const heading = /(?:оцен(?:и|ить|им|ите|к)|прикин|измер|замер|определи|согласу|предложи|рассчита)/u;
const dimensional = /(?:габарит|размер|ширин|высот|глубин|толщин|(?:по|ось)\s+[uvxyz](?!\p{L}))/u;
const position = /от\s+пола|до\s+пола|уров\p{L}*\s+установки|(?:глубин|ширин)\p{L}*\s+(?:паза|фрезер|сверлен|отверст)|диаметр/u;
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/gu, ' ');
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\d_/-])${escape(name)}(?![\\p{L}\\d_/-])`, 'u').test(text);
const selectorId = /(?<!\p{L})(?:id|идентификатор)\s*[:=]?\s*([a-z0-9][a-z0-9_.~:/-]*)/u;
const partPath = /(?<![\p{L}\d_/-])([a-z0-9_.~-]+\/[a-z0-9_.~:/-]+)(?![\p{L}\d_/-])/gu;
const quoted = /«([^»]+)»|"([^"]+)"|“([^”]+)”|„([^“]+)“|`([^`]+)`/gu;
const selectedTerms = (text: string) => [...text.matchAll(quoted)].map(match => normalize(match.slice(1).find(Boolean) ?? ''));
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

export function isExistingComponentDimensionRequest(input: WebTurnInput): boolean {
  const text = normalize(input.text);
  if (!input.current || !heading.test(text) || !dimensional.test(text) || word(`нов(?:ая|ую|ой|ого|ые)\\s+(?:${partWord})`).test(text)) return false;
  const plain = text.replace(quoted, ' ');
  const component = word(partWord);
  const root = word('шкаф[а-я]*|тумб[а-я]*|корпус[а-я]*|стеллаж[а-я]*|издели[а-я]*|модул[а-яь]*');
  return component.test(plain) || (!root.test(plain) && (selectorId.test(plain) || [...plain.matchAll(partPath)].length > 0 ||
    selectedTerms(text).some(name => component.test(name) || input.current!.panels.some(panel => [panel.id, panel.name].some(label => normalize(label) === name)))));
}

function matchesRole(panel: ScenePanel, kind: PartKind, text: string) {
  if (kind === 'part') return true;
  if (kind === 'door') return ['front', 'door', 'flap'].includes(panel.role) || word(partWords.door).test(normalize(panel.name));
  if (kind === 'front') return (word('ящик[а-я]*').test(text) ? ['drawer-front'] : ['front', 'drawer-front', 'fixed-fascia']).includes(panel.role);
  if (kind === 'side') return ['side', 'side-l', 'side-r'].includes(panel.role) || word(partWords.side).test(normalize(panel.name));
  if (kind === 'panel') return ['loose', 'side', 'side-l', 'side-r', 'top', 'bottom', 'back', 'partition', 'fixed-fascia'].includes(panel.role) ||
    word(partWords.panel).test(normalize(panel.name));
  return panel.role === kind || word(partWords[kind]).test(normalize(panel.name));
}

function stemName(value: string) {
  return (value.match(/[\p{L}\d]+/gu) ?? []).map(token => token.length > 4
    ? token.replace(/(?:ого|его|ому|ыми|ими|ым|им|ый|ий|ая|яя|ой|ей|ую|юю|ые|ие|ом|ем|[аеуяиы])$/u, '') : token).join(' ');
}

/** Match an unquoted multiword name through normal Russian case endings. */
function namesObject(text: string, name: string) {
  const stemmed = stemName(normalize(name));
  return stemmed.includes(' ') && mentions(stemName(text), stemmed);
}

function moduleYaw(panel: ScenePanel, spec: WebSpec) {
  const run = spec.sharedRuns?.find(shared => shared.id === panel.moduleId);
  const owner = run?.moduleIds[0] ?? (panel.id.startsWith(`${panel.moduleId}/`) ? panel.moduleId : undefined);
  return spec.modules.find(module => module.id === owner)?.yaw ?? 0;
}

function leafName(panel: ScenePanel, scene: Scene) {
  const owner = scene.modules.find(module => module.id === panel.moduleId);
  const prefix = owner ? `${owner.name} · ` : undefined;
  return prefix && panel.name.startsWith(prefix) ? panel.name.slice(prefix.length) : panel.name;
}

function selectPanels(scene: Scene, text: string, spec: WebSpec): ScenePanel[] | undefined {
  const objects = [...scene.modules, ...(scene.groups ?? [])];
  const parents = new Map(scene.groups?.map(group => [group.id, group.parentId]));
  const descendantsOf = (panel: ScenePanel, id: string) => {
    if (panel.moduleId === id) return true;
    for (let group = panel.groupId; group; group = parents.get(group)) if (group === id) return true;
    return false;
  };
  const countScoped = (...ids: string[]) => scene.panels.filter(panel => ids.some(id => descendantsOf(panel, id)));
  const alias = (panel: ScenePanel) => normalize(panel.id.replace(/\/panel$/u, ''));
  const namedParts = new Set<ScenePanel>();
  const scope = new Set<string>();
  const plain = text.replace(quoted, ' ');
  const titles = selectedTerms(text);
  const id = selectorId.exec(plain)?.[1].replace(/[.:]+$/u, '');
  const rawIds = [...plain.matchAll(partPath)].map(match => match[1].replace(/[.:]+$/u, ''));
  const terms = new Set([...titles, ...(id ? [id] : []), ...rawIds]);
  const specificTerms: ScenePanel[][] = [];
  for (const term of terms) {
    const part = scene.panels.filter(panel => normalize(panel.id) === term || alias(panel) === term ||
      (!id || term !== id) && [panel.name, leafName(panel, scene)].some(name => normalize(name) === term));
    const owners = objects.filter(object => normalize(object.id) === term || (!id || term !== id) && normalize(object.name) === term);
    if (!part.length && !owners.length) return;
    if (part.length) {
      specificTerms.push(part);
      part.forEach(panel => namedParts.add(panel));
    }
    else owners.forEach(owner => scope.add(owner.id));
  }
  for (const panel of scene.panels) if (mentions(plain, normalize(panel.id)) || alias(panel) !== normalize(panel.id) && mentions(plain, alias(panel))) namedParts.add(panel);
  if (!scope.size && !titles.length) for (const object of objects) {
    if (namesObject(plain, object.name) && !scene.panels.some(panel => panel.id === object.id + '/panel')) scope.add(object.id);
  }
  const kinds = partKinds(plain).filter(kind => kind !== 'part');
  const matching = scope.size ? countScoped(...scope) : scene.panels;
  let panels = (namedParts.size ? matching.filter(panel => namedParts.has(panel)) : matching)
    .filter(panel => !kinds.length || kinds.some(kind => matchesRole(panel, kind, plain)));
  if (!panels.length || !namedParts.size && kinds.length > 1) return;
  if (specificTerms.some(parts => !parts.some(part => panels.includes(part)))) return;

  const section = /(?<!\p{L})(?:секци[еяию]|отсек[аеу]?)\s*(?:№\s*)?(\d{1,2})(?![\d.,])/u.exec(plain)?.[1];
  if (section) {
    const sectionName = new RegExp(`(?:секци[еяию]|отсек)\\s*${section}(?!\\d)|(?:section|bay)[-_]?${section}(?!\\d)`, 'u');
    panels = panels.filter(panel => sectionName.test(normalize(panel.name)) || objects.some(object =>
      (sectionName.test(normalize(object.name)) || sectionName.test(normalize(object.id))) && descendantsOf(panel, object.id)));
  }
  const ordinals = ['перв', 'втор', 'трет', 'четверт', 'пят', 'шест', 'седьм', 'восьм', 'девят', 'десят'];
  const number = new RegExp(`(?:${partWord})\\s+(?:№\\s*|номер\\s+)?(\\d{1,2})(?![\\d.,]|\\s*(?:мм|см|mm|cm|м)(?!\\p{L}))`, 'u').exec(plain)?.[1];
  const order = ordinals.findIndex(prefix => word(`${prefix}[а-яь]+\\s+(?:${partWord})`).test(plain));
  const ordinal = number ? Number(number) : order >= 0 ? order + 1 : undefined;
  const placement = ['верхн', 'нижн', 'лев', 'прав'].find(prefix => word(`${prefix}[а-я]+\\s+(?:${partWord})`).test(plain));
  const everyone = word(`(?:все[хм]?|обе(?:их)?|оба|обоих|кажд[а-я]+)\\s+(?:из\\s+)?(?:${partWord})`).test(plain);
  if (ordinal === undefined && !placement) {
    const namedIndividually = specificTerms.length > 1 && specificTerms.every(parts => parts.filter(part => panels.includes(part)).length === 1);
    return panels.length === 1 || panels.length > 0 && (everyone || namedIndividually) ? panels : undefined;
  }
  if (!panels.length || !namedParts.size && new Set(panels.map(panel => panel.moduleId)).size > 1) return;
  let hasNamedOrdinal = false;
  if (ordinal !== undefined) {
    const ordinalName = new RegExp(`^(?:${partWord})\\s+${ordinal}(?!\\d)`, 'u');
    const numbered = panels.filter(panel => ordinalName.test(normalize(leafName(panel, scene))));
    hasNamedOrdinal = numbered.length > 0;
    if (numbered.length) panels = numbered;
    else if (namedParts.size) return;
  }
  if (!placement && hasNamedOrdinal) return panels.length === 1 ? panels : undefined;
  const yaw = moduleYaw(panels[0], spec);
  const vertical = placement ? placement === 'верхн' || placement === 'нижн' : kinds.includes('shelf');
  const coordinate = vertical ? 1 : yaw % 180 ? 2 : 0;
  const reversed = !vertical && (yaw === 90 || yaw === 180);
  const center = (panel: ScenePanel) => (panel.min[coordinate] + panel.max[coordinate]) * (reversed ? -.5 : .5);
  const sorted = [...panels].sort((left, right) => center(left) - center(right));
  const index = placement ? (placement === 'верхн' || placement === 'прав' ? sorted.length - 1 : 0) : ordinal! - 1;
  const panel = sorted[index];
  return panel && ![sorted[index - 1], sorted[index + 1]].some(other => other && close(center(other), center(panel))) ? [panel] : undefined;
}

function localSize(panel: ScenePanel): Vec3 {
  if (panel.bend) return [panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180, panel.max[1] - panel.min[1], panel.bend.thickness];
  const values = panel.frame ? [panel.frame.width, panel.frame.height, panel.frame.thickness] as Vec3
    : axes[panel.plane].map(axis => panel.max[axis] - panel.min[axis]) as Vec3;
  const outer = panel.contours?.[0];
  if (outer) for (const [index, direction] of ([[1, 0], [0, 1]] as Vec2[]).entries()) {
    const [min, max] = projectedRange(outer, direction);
    values[index] = max - min;
  }
  return values;
}

function measureIndices(panel: ScenePanel, basis: ScenePanel, spec: WebSpec) {
  const yaw = moduleYaw(panel, spec);
  if (basis.bend) return [0, 1];
  if (!basis.frame) return axes[basis.plane].slice(0, 2).map(axis => yaw % 180 && axis !== 1 ? 2 - axis : axis);
  const origin: Vec3 = [0, 0, 0];
  const frame = { origin, rotation: basis.frame.rotation };
  const uVertical = Math.abs(framePoint(frame, [1, 0, 0])[1]);
  const vVertical = Math.abs(framePoint(frame, [0, 1, 0])[1]);
  if (Math.max(uVertical, vVertical) < .7) return [0, 2];
  const other = ['partition', 'side', 'side-l', 'side-r'].includes(panel.role) ? 2 : 0;
  return uVertical > vVertical ? [1, other] : [other, 1];
}

function worldLocalAxis(panel: ScenePanel, axis: string) {
  if (panel.bend) return axis === 'y' ? 1 : -1;
  const world = ['x', 'y', 'z'].indexOf(axis);
  if (!panel.frame) return axes[panel.plane].indexOf(world);
  const frame = { origin: [0, 0, 0] as Vec3, rotation: panel.frame.rotation };
  return unitAxes.findIndex(vector => Math.abs(framePoint(frame, vector)[world]) > 1 - 1e-6);
}

function measures(panel: ScenePanel, basis: ScenePanel, spec: WebSpec, request: string): Measure[] | undefined {
  const [u, v, t] = localSize(panel);
  const indices = [...measureIndices(panel, basis, spec), 3];
  const options = [u, v, t].map((valueMm, i) => ({ valueMm, axis: localAxes[i],
    label: panel.bend && i === 0 ? 'Ширина развёртки' : measureLabels[indices[i]] }));
  const explicit = [...new Set([...request.matchAll(/(?:по\s+|ось\s+)([uvxyz])(?!\p{L})/gu)].map(found => found[1]))];
  const wanted = measureWords.flatMap((pattern, index) => pattern.test(request) ? [index] : []);
  if (explicit.length) {
    const mapped = explicit.map(axis => axis === 'u' ? 0 : axis === 'v' ? 1 : worldLocalAxis(panel, axis));
    if (mapped.some(index => index < 0) || new Set(mapped).size !== mapped.length || wanted.some(index => !mapped.some(local => indices[local] === index))) return;
    return mapped.map((index, i) => ({ ...options[index], label: wanted.length ? options[index].label : `Размер по ${explicit[i].toUpperCase()}` }));
  }
  if (wanted.some(index => !indices.includes(index) || panel.bend && index === 0 && !/развертк/u.test(request))) return;
  return wanted.length ? options.filter((_, index) => wanted.includes(indices[index])) : options;
}

function sharedAxes(text: string) {
  const axesByTarget = text.split(/\s+(?:и|а)\s+|;|\n/u).flatMap(clause => {
    const plain = clause.replace(quoted, ' ');
    if (!dimensional.test(plain) || !(word(partWord).test(plain) || selectedTerms(clause).length || selectorId.test(plain))) return [];
    const found = measureWords.flatMap((pattern, index) => pattern.test(plain) ? [index] : []);
    const coordinates = [...plain.matchAll(/(?:по|ось)\s+([uvxyz])(?!\p{L})/gu)].map(found => found[1]);
    return [JSON.stringify([...found, ...coordinates].sort())];
  });
  return new Set(axesByTarget).size <= 1;
}

export function reviewExistingComponent(input: WebTurnInput): DimensionReviewDraft | undefined {
  const spec = input.current;
  if (!spec || !isExistingComponentDimensionRequest(input)) return;
  const text = normalize(input.text);
  if (position.test(text)) return;
  const scene = compileScene(spec);
  const selected = selectPanels(scene, text, spec);
  if (!selected?.length || selected.length > 64 || selected.length > 1 && !sharedAxes(text)) return;
  // A later rigid edit may attach a frame to a manufactured panel. Its CAD U/V stay tied to the original installation.
  const base = selected.some(panel => panel.frame) && spec.objectEdits?.length
    ? compileScene({ ...spec, objectEdits: undefined }).panels : scene.panels;
  const groups: DimensionGroup[] = [];
  const bindings: ComponentSnapshot['bindings'] = [];
  const measureText = text.replace(quoted, ' ');
  const entries = selected.map(panel => {
    const parent = scene.modules.find(module => module.id === panel.moduleId);
    const name = leafName(panel, scene);
    const label = parent && parent.name !== name ? `${name} · ${parent.name}` : name;
    return { panel, label };
  });
  for (const { panel, label } of entries) {
    const options = measures(panel, base.find(before => panel.id === before.id) ?? panel, spec, measureText);
    if (!options) return;
    const rows = options.map(({ axis, valueMm, label }) => {
      const row = `${panel.id}:${axis}`;
      bindings.push({ row, partId: panel.id, axis });
      return { id: row, label, valueMm: Number(valueMm.toFixed(6)), source: 'measured' as const,
        basis: 'Измерено в текущей CAD-редакции детали.' };
    });
    groups.push({ id: panel.id, label: entries.some(other => other.panel !== panel && other.label === label) ? `${label} (${panel.id})` : label, dimensions: rows });
  }
  // Explicit millimetres in the original request take priority over dimensions of the current revision.
  const proposed = measureText.split(/;|\n|[,](?!\d)/u).filter(clause => /\d\s*(?:мм|см|mm|cm|м)(?!\p{L})|[=:]\s*\d/u.test(clause));
  for (const clause of proposed) {
    const clean = clause.replace(new RegExp(`(${partWord}|секци[еяию]|отсек)\\s*(?:№\\s*|номер\\s+)?\\d{1,2}(?![\\d.,]|\\s*(?:мм|см|mm|cm|м)(?!\\p{L}))`, 'gu'), '$1');
    const changes = readDimensionCorrections(clean, groups);
    if (!changes) return;
    for (const group of groups) for (const value of group.dimensions) {
      const change = changes.find(candidate => candidate.id === value.id);
      if (!change) continue;
      if (value.source !== 'measured') return;
      Object.assign(value, { valueMm: change.valueMm, source: 'user', basis: 'Размер прямо указан пользователем.' });
    }
  }
  return { groups, snapshot: { kind: 'component', spec: structuredClone(spec), bindings, brief: input.text.trim(), notes: [], imageSizes: [] } };
}

function rectangularBody(panel: ScenePanel) {
  if (panel.frame || panel.bend || panel.holes.length || panel.milling?.length) return false;
  const bounds = localSize(panel);
  const corner = (point: Vec2) => point.every((value, axis) => close(value, 0) || close(value, bounds[axis]));
  return !panel.contours || panel.contours.length === 1 && panel.contours[0].length === 4 &&
    panel.contours[0].every(segment => segment.type === 'line' && corner(segment.start) && corner(segment.end) &&
      (close(segment.start[0], segment.end[0]) || close(segment.start[1], segment.end[1])));
}

function verifyGeometry(before: Scene, after: Scene, changed: Set<string>) {
  const old = new Map(before.panels.map(panel => [panel.id, panel]));
  const boxes = after.panels.filter(rectangularBody);
  const intersect = (left: ScenePanel, right: ScenePanel) => left.min.every((min, axis) =>
    Math.min(left.max[axis], right.max[axis]) - Math.max(min, right.min[axis]) > .05);
  for (const panel of boxes.filter(panel => changed.has(panel.id))) for (const other of boxes) {
    if (panel.id !== other.id && intersect(panel, other) && !intersect(old.get(panel.id)!, old.get(other.id)!))
      throw modelError('MODEL_INVALID', `После правки «${panel.name}» пересекает деталь «${other.name}». Уточните размер или положение.`);
  }
  for (const warning of after.motionWarnings ?? []) {
    if (!changed.has(warning.partId) && !changed.has(warning.againstId)) continue;
    if (!(before.motionWarnings ?? []).some(old => old.motionId === warning.motionId && old.partId === warning.partId && old.againstId === warning.againstId))
      throw modelError('MODEL_INVALID', warning.message);
  }
}

function panelResizeOperations(panel: ScenePanel, scene: Scene, size: Resize) {
  const track = scene.motions?.flatMap(motion => motion.tracks).find(track => track.type === 'hinge' && track.partIds.includes(panel.id));
  const min: Resize = {}, max: Resize = {};
  const extents = localSize(panel);
  for (const [axis, key] of resizeAxes.entries()) {
    const value = size[key];
    if (value === undefined) continue;
    let pivotCoordinate = 0;
    if (track?.type === 'hinge') {
      if (panel.frame) {
        const { origin, rotation } = panel.frame;
        const direction = framePoint({ origin: [0, 0, 0], rotation }, unitAxes[axis]);
        pivotCoordinate = direction.reduce((sum, cos, i) => sum + cos * (track.pivot[i] - origin[i]), 0);
      } else {
        const world = axes[panel.plane][axis];
        pivotCoordinate = track.pivot[world] - panel.min[world];
      }
    }
    const anchored = pivotCoordinate >= extents[axis] - .1 ? max : min;
    anchored[key] = value;
  }
  return ([['min', min], ['max', max]] as const).flatMap(([anchor, dimensions]) => Object.keys(dimensions).length
    ? [{ action: 'resizePanel', target: { kind: 'part', id: panel.id }, params: { size: dimensions, anchor } }] : []);
}

export function buildReviewedComponent(draft: DimensionReviewDraft): { spec: WebSpec; text: string } {
  const snapshot = draft.snapshot;
  if (snapshot.kind !== 'component') throw modelError('MODEL_INVALID', 'Для правки нужна карточка размеров детали.');
  const scene = compileScene(snapshot.spec);
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  const values = draft.groups.flatMap(group => group.dimensions.map(value => [value.id, { group, value }] as const));
  const rows = new Map(values);
  const edits = new Map<string, Resize>();
  if (rows.size !== values.length || rows.size !== snapshot.bindings.length || !rows.size)
    throw modelError('MODEL_INVALID', 'Проверьте привязки размеров детали.');
  for (const binding of snapshot.bindings) {
    const entry = rows.get(binding.row);
    const panel = panels.get(binding.partId);
    const axis = localAxes.indexOf(binding.axis);
    if (!entry || !panel || entry.group.id !== panel.id || binding.row !== `${panel.id}:${binding.axis}` || axis < 0 || !size.safeParse(entry.value.valueMm).success)
      throw modelError('MODEL_INVALID', 'Не удалось привязать согласованный размер к оси детали.');
    rows.delete(binding.row);
    if (close(localSize(panel)[axis], entry.value.valueMm)) continue;
    const patch = edits.get(panel.id) ?? {};
    patch[resizeAxes[axis]] = entry.value.valueMm;
    edits.set(panel.id, patch);
  }
  if (!edits.size) return { spec: snapshot.spec, text: 'Размеры деталей согласованы.' };
  const operations = [...edits].flatMap(([id, size]) => panelResizeOperations(panels.get(id)!, scene, size));
  const result = editExisting(snapshot.spec, { operations });
  verifyGeometry(scene, result.scene, new Set(edits.keys()));
  return { spec: result.spec, text: 'Согласованные размеры применены к выбранным деталям.' };
}
