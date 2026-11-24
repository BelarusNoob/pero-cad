import { z } from 'zod';
import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { isProviderError } from './model-limit.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import type { SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import type { ScenePanel, Vec3, WebSpec } from './spec.js';

const axis = z.enum(['x', 'y', 'z']);
const end = z.object({
  kind: z.enum(['part', 'group', 'floor']),
  id: z.string().optional(),
  face: z.enum(['min', 'max', 'center']),
}).strict();
const binding = z.object({ dimensionId: z.string(), axis, from: end, to: end }).strict();
const response = z.object({ bindings: z.array(binding).max(20) }).strict();
export type StorageDimensionBinding = z.infer<typeof binding>;
type End = z.infer<typeof end>;
type Axis = z.infer<typeof axis>;
type Hint = 'width' | 'height' | 'depth';
type Mode = 'clear' | 'shell-clear' | 'pitch' | 'tier' | 'clear-tier' | 'lower-box' | 'clear-lower-box' |
  'case-height' | 'below-tier' | 'plinth' | 'from-plinth' | 'top' | 'wall-shelf' | 'associated-wall-shelf';
type Dimension = {
  id: string; image?: number; label: string; mm: number; mode?: Mode; hint?: Hint; repeat?: number;
};

export type StorageDimensionCheck = {
  id: string;
  image?: number;
  label: string;
  expectedMm: number;
  actualMm: number;
  toleranceMm: number;
  intervalsMm?: number[];
  binding: StorageDimensionBinding;
};
export type StorageDimensionReview = {
  issues: string[];
  verified: StorageDimensionCheck[];
  unresolvedRequired: string[];
  unresolved: string[];
  bindings: StorageDimensionBinding[];
};

const TOLERANCE_MM = .1;
const COINCIDENCE_MM = 1e-6;
const PLANES = { xy: 'z', xz: 'y', yz: 'x' } as const;
const AXES = { x: 0, y: 1, z: 2 } as const;
const directions: Axis[] = ['x', 'y', 'z'];
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
  .replace(/(?:скамь|банкетк|сиден)\p{L}*|\bbench\b/gu, 'сиденье')
  .replace(/тумб\p{L}*|\bpedestal\b/gu, 'тумба')
  .replace(/["«»_.-]/g, ' ').replace(/\s+/g, ' ').trim();
const rounded = (mm: number) => Math.round(mm * 1000) / 1000;
const labelled = (d: Dimension) => (d.image === undefined ? '' : 'Изображение №' + d.image + ': ') + d.label;
const bindingTool = furnitureTool('furniture_bind_storage_dimensions',
  'Связать подпись чертежа с адресами двух измеряемых плоскостей в собранной модели.', response);

type WidthCount = { count: number; clearWidth: number };

/** Infer a nominal carcass and bay schedule from two complete, explicitly measured width chains. */
export function storageWidthBudget({ outerWidth, thickness, sections, compartments }: {
  outerWidth: number; thickness: number; sections: WidthCount; compartments: WidthCount;
}) {
  if (![outerWidth, thickness, sections.clearWidth, compartments.clearWidth].every(value => Number.isFinite(value) && value > 0) ||
      ![sections.count, compartments.count].every(value => Number.isSafeInteger(value) && value > 0)) return undefined;
  const compartmentsPerSection = compartments.count / sections.count;
  const sectionWidth = sections.clearWidth + 2 * thickness;
  if (!Number.isInteger(compartmentsPerSection) ||
      Math.abs(sections.count * sectionWidth - outerWidth) > TOLERANCE_MM ||
      Math.abs(compartmentsPerSection * compartments.clearWidth + (compartmentsPerSection - 1) * thickness -
        sections.clearWidth) > TOLERANCE_MM) return undefined;
  return {
    sectionCount: sections.count, sectionWidth, compartmentsPerSection,
    outerBayWidth: compartments.clearWidth + thickness * (compartmentsPerSection === 1 ? 2 : 1.5),
    innerBayWidth: compartments.clearWidth + thickness,
  };
}

const countWords = new Map(Object.entries({ один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5,
  шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10 }));
const widthChain = new RegExp(`(?<![\\p{L}\\p{N}~≈])(?<count>\\d+|${[...countWords.keys()].join('|')})` +
  '\\s+чист\\p{L}*\\s+(?<kind>корпус|секци|отсек|про[её]м|прол[её]т)\\p{L}*' +
  '\\s+по\\s+(?<width>\\d+(?:[.,]\\d+)?)\\s*(?<unit>мм|см|mm|cm)(?!\\p{L})', 'giu');

function repeatedWidths(line: string) {
  const owner = /^([^:]{1,80}?)(?:\s+:|:\s*|\s+—\s+)(.*)$/u.exec(line.trim());
  if (!owner || /приблизительно|около|примерно|ориентировочно|предполож/iu.test(owner[2])) return [];
  return [...owner[2].matchAll(widthChain)].flatMap(match => {
    const { count, kind, width, unit } = match.groups!;
    const repeat = countWords.get(count.toLowerCase()) ?? Number(count);
    if (!Number.isSafeInteger(repeat) || repeat < 1) return [];
    const shell = /^(?:корпус|секци)$/iu.test(kind);
    return [{
      label: owner[1].trim() + ': чистая ширина ' + (shell ? 'секций' : 'отсеков') + ' ×' + repeat,
      mm: Number(width.replace(',', '.')) * (/см|cm/i.test(unit) ? 10 : 1),
      mode: shell ? 'shell-clear' as const : 'clear' as const, repeat,
    }];
  });
}

const clauses = (lines: readonly string[]) => lines.flatMap(line => line.split(/[;\n!?]|\.(?=\s+\p{L})/u));
const subject = (label: string) => /^\s*([^:]{1,80})\s*:\s*(.+)$/u.exec(label);
const nameKey = (name: string) => normalize(name).replace(/^(?:лев|прав|средн|центральн)\p{L}*\s+/u, '');
const upperBox = /верхн\p{L}*\s+короб/u;
const lowerBox = /нижн\p{L}*\s+короб/u;
const clearBox = /чист\p{L}*|в\s+свету/u;
const outerBox = /наружн\p{L}*|внешн\p{L}*/u;
const decimal = '[0-9]+(?:[.,][0-9]+)?';
const decimalMm = (value: string) => Number(value.replace(',', '.'));
const boxedPair = new RegExp('^(?:по высоте\\s+|высот\\p{L}*\\s+)?(?<box>верхн|нижн)\\p{L}*\\s+короб\\p{L}*' +
  '\\s*:?[\\s–—]*(?<outer>' + decimal + ')\\s*(?:мм\\s*)?(?:наружн|внешн)\\p{L}*' +
  '\\s*(?:\\(|[,/])\\s*(?:чист\\p{L}*|в свету)\\s+(?<clear>' + decimal + ')(?![0-9])', 'iu');

function signedBoxes(note: SourceNote) {
  return clauses(note.layout).flatMap(line => {
    const title = subject(line);
    if (!title) return [];
    const pair = boxedPair.exec(title[2])?.groups;
    if (!pair || !/высот|вертикал|ниже|выше|надстройк|над\s+полк|от\s+пола/iu.test(title[2]) ||
        /(?:по\s+|это\s+)(?:ширин|глубин)/iu.test(title[2])) return [];
    const outside = decimalMm(pair.outer), clear = decimalMm(pair.clear);
    return outside > clear && clear > 0 ? [{ owner: nameKey(title[1]), upper: pair.box.toLowerCase() === 'верхн', outside, clear }] : [];
  });
}

function outsideHeights(input: WebTurnInput, notes: readonly SourceNote[]) {
  const written = [input.text, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed))
    .flatMap(note => note.requirements)];
  return clauses(written).flatMap(line => {
    const match = /^(?<name>[^\d×]{1,100}?)\s*(?<width>\d+(?:[.,]\d+)?)\s*[×хx]\s*(?<height>\d+(?:[.,]\d+)?)\s*[×хx]\s*\d+(?:[.,]\d+)?\s*(?<unit>мм|см|mm|cm)\.?\s*$/iu.exec(line.trim())?.groups;
    if (!match || !/блок|издели|шкаф|корпус|композици/u.test(normalize(match.name)) ||
        /панел|полк|фасад|ширин|\([^)]+\)|ориентировоч|примерно/u.test(normalize(match.name))) return [];
    const scale = /см|cm/i.test(match.unit) ? 10 : 1;
    return [{ width: decimalMm(match.width) * scale, height: decimalMm(match.height) * scale }];
  });
}

function belowTierEvidence(note: SourceNote, title: RegExpExecArray, mm: number, boxes: ReturnType<typeof signedBoxes>,
  outside: ReturnType<typeof outsideHeights>) {
  const chain = /размер\s+модул\p{L}*\s+([\d,.]+)\s*\+\s*(\d+)\s*[×хx]\s*([\d,.]+)$/iu.exec(title[2]);
  if (!chain) return false;
  const owner = nameKey(title[1]);
  const boxHeights = new Set(boxes.filter(box => box.owner === owner && box.upper).map(box => box.outside));
  if (boxHeights.size !== 1) return false;
  const [boxHeight] = boxHeights;
  if (decimalMm(chain[1]) !== boxHeight || Math.abs(boxHeight + Number(chain[2]) * decimalMm(chain[3]) - mm) > COINCIDENCE_MM)
    return false;
  const clusters = note.layout.flatMap(line => {
    const match = /^\s*(группа\s+\d+)\s*,\s*габарит\s+(\d+(?:[.,]\d+)?)\s*:\s*(.+)$/iu.exec(line);
    return match?.[3].split(/;|,/u).some(item => (' ' + normalize(item).replace(/[():]/g, ' ') + ' ').includes(' ' + owner + ' '))
      ? [{ name: normalize(match[1]), width: decimalMm(match[2]) }] : [];
  });
  if (clusters.length !== 1) return false;
  const [{ name, width }] = clusters;
  const plinths = new Set(note.measured.filter(item => {
    const label = subject(item.label);
    return label && normalize(label[1]) === name && /цокол/u.test(label[2]) && /высот/u.test(label[2]);
  }).map(item => item.mm));
  const heights = new Set(outside.filter(envelope => envelope.width === width).map(envelope => envelope.height));
  if (plinths.size !== 1 || heights.size !== 1) return false;
  return Math.abs([...plinths][0] + mm + boxHeight - [...heights][0]) <= COINCIDENCE_MM;
}

function observedWallShelf(notes: readonly SourceNote[], image: number | undefined) {
  const observations = notes.filter(note => note.image !== image && (note.role === 'appearance' || note.role === 'mixed'))
    .flatMap(note => note.layout.map(normalize)).filter(words =>
      /настенн|навесн|открыт\p{L}*\s+зон|реечн\p{L}*\s+(?:панел|секци)/u.test(words));
  return observations.some(words => /(?<!\p{L})полка(?!\p{L})/u.test(words)) &&
    !observations.some(words => /(?:несколько|две|двух|три|[2-9]|\d{2,})\s+(?:(?:настенн|навесн)\p{L}*\s+)?пол(?:к|ок)/u.test(words));
}

function dimensions(input: WebTurnInput, notes: readonly SourceNote[]): Dimension[] {
  const result: Dimension[] = [];
  const seen = new Set<string>();
  const add = (label: string, mm: number, image: number | undefined, mode?: Mode, hint?: Hint, repeat?: number) => {
    if (!Number.isFinite(mm) || mm <= 0) return;
    const key = JSON.stringify([image, normalize(label), mm, mode, hint, repeat]);
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ id: 'd' + (result.length + 1), image, label, mm, mode, hint, repeat });
  };
  const relevant = notes.filter(note => ['layout', 'specification', 'mixed'].includes(note.role));
  const outside = outsideHeights(input, relevant);
  const sourceBoxes = new Map(relevant.map(note => [note, signedBoxes(note)]));
  for (const note of relevant) for (const { label, mm } of note.measured) {
    const words = normalize(label);
    if (/общ\p{L}*\s+габарит|габарит\p{L}*\s+(?:изделия|блока|композиции)/u.test(words)) continue;
    if (/цена|стоимост|артикул|температур|количеств/u.test(words)) continue;
    const repeated = repeatedWidths(label + ' по ' + mm + ' мм');
    if (repeated.length) {
      for (const item of repeated) add(item.label, item.mm, note.image, item.mode, 'width', item.repeat);
      continue;
    }
    const clear = clearBox.test(words) || /проем/u.test(words);
    const hint = /ширин/u.test(words) ? 'width' : /глубин/u.test(words) ? 'depth'
      : /высот|по вертикали/u.test(words) ? 'height' : undefined;
    const title = subject(label);
    const boxes = sourceBoxes.get(note) ?? [];
    const isUpper = upperBox.test(words), isLower = lowerBox.test(words);
    const boxMatches = title && (isUpper || isLower) && (clear || outerBox.test(words))
      ? boxes.filter(box => box.owner === nameKey(title[1]) && box.upper === isUpper) : [];
    const supportedBoxHeight = hint === 'height' || (hint === undefined && boxMatches.length > 0 &&
      boxMatches.every(box => (clear ? box.clear : box.outside) === mm));
    if (/от пола/u.test(words) && /верх|высот|отметк/u.test(words)) {
      add(label, mm, note.image, 'top', 'height');
    } else if (/(?:над|от)\s+(?:(?:верха|верхней\s+(?:грани|плоскости|стороны))\s+)?цокол/u.test(words) &&
      /приращен|высот|отсек|проем|уровень|расстояни/u.test(words)) {
      add(label, mm, note.image, 'from-plinth', 'height');
    } else if (/цокол/u.test(words) && /высот/u.test(words)) {
      add(label, mm, note.image, 'plinth', 'height');
    } else if (/шаг\s+пол(?:ок|к)/u.test(words) || (clear && /между\s+полками/u.test(words))) {
      const repeated = /[×хx]\s*(\d+)/iu.exec(label);
      const repeat = repeated ? Number(repeated[1]) : undefined;
      add(label, mm, note.image, clear ? 'clear' : 'pitch', 'height', repeat);
    } else if ((isUpper && supportedBoxHeight) || (/антресол/u.test(words) && hint === 'height')) {
      add(label, mm, note.image, clear ? 'clear-tier' : 'tier', 'height');
    } else if (isLower && supportedBoxHeight) {
      add(label, mm, note.image, clear ? 'clear-lower-box' : 'lower-box', 'height');
    } else if (title && hint === 'height' && /(?:наружн|внешн)\p{L}*\s+высот\p{L}*\s+корпус/u.test(words) &&
      !/цокол|антресол|с\s+ножк/u.test(words)) {
      add(label, mm, note.image, 'case-height', 'height');
    } else if (title && belowTierEvidence(note, title, mm, boxes, outside)) {
      add(label, mm, note.image, 'below-tier', 'height');
    } else if (clear && hint && !/проем\s*\/\s*двер/u.test(words)) {
      add(label, mm, note.image, 'clear', hint);
    } else {
      add(label, mm, note.image);
    }
  }

  const written = [{ image: undefined, lines: [input.text] }, ...relevant.map(note =>
    ({ image: note.image, lines: [...note.layout, ...note.requirements] }))];
  for (const { image, lines } of written) for (const line of clauses(lines)) {
    for (const item of repeatedWidths(line)) add(item.label, item.mm, image, item.mode, 'width', item.repeat);
    // A wall shelf is conventionally specified as width × depth × thickness.
    const shelf = /^(?<name>[^:=–—]{0,80}?полк\p{L}*[^:=–—\d]{0,65})\s*[:=–—-]?\s*(?<w>\d+(?:[.,]\d+)?)\s*[хx×]\s*(?<d>\d+(?:[.,]\d+)?)\s*[хx×]\s*(?<t>\d+(?:[.,]\d+)?)\s*(?<unit>мм|см|mm|cm)\.?\s*$/iu.exec(line.trim())?.groups;
    if (shelf && !/внутренн/iu.test(shelf.name)) {
      const paired = /(?:панел|рейк)\p{L}*\s+и\s+полк/iu.test(shelf.name);
      if (paired && (!/^(?:реечн\p{L}*\s+панел|рейк)\p{L}*\s+и\s+полк/iu.test(shelf.name.trim()) ||
        !observedWallShelf(notes, image))) continue;
      const scale = /см|cm/i.test(shelf.unit) ? 10 : 1;
      const size = [shelf.w, shelf.d, shelf.t].map(value => Number(value.replace(',', '.')) * scale);
      if (size[2] >= Math.min(size[0], size[1])) continue;
      for (const [index, hint] of (['width', 'depth', 'height'] as const).entries())
        add(shelf.name.trim(), size[index], image, paired ? 'associated-wall-shelf' : 'wall-shelf', hint);
    }
    const top = /^([^:]{1,80}):.*?(?<!\p{L})верх(?:\s*\([^)]+\)|\s+(?:сиденья|корпуса|изделия|блока))?\s+на\s+(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm)?\s+от пола/iu.exec(line.trim());
    if (top) add(top[1].trim() + ': верх от пола', Number(top[2].replace(',', '.')) *
      (top[3] && /см|cm/i.test(top[3]) ? 10 : 1), image, 'top', 'height');
  }
  return result;
}

type Box = { min: Vec3; max: Vec3 };
type Module = WebSpec['modules'][number];
type Address = Box & { owner: string; part?: ScenePanel };
type Geometry = {
  panels: ScenePanel[];
  byId: Map<string, ScenePanel>;
  groups: Map<string, Address>;
  modules: WebSpec['modules'];
  sharedPlinths: Map<string, readonly string[]>;
};

function geometry(spec: WebSpec): Geometry {
  const scene = compileScene(spec);
  const groups = new Map<string, Address>();
  const definitions = new Map((scene.groups ?? []).map(group => [group.id, group]));
  function add(id: string, owner: string, panel: ScenePanel) {
    const previous = groups.get(id);
    groups.set(id, previous ? {
      owner,
      min: previous.min.map((value, i) => Math.min(value, panel.min[i])) as Vec3,
      max: previous.max.map((value, i) => Math.max(value, panel.max[i])) as Vec3,
    } : { owner, min: panel.min, max: panel.max });
  }
  for (const panel of scene.panels) {
    if (['handle', 'drawer-front'].includes(panel.role)) continue;
    add(panel.moduleId, panel.moduleId, panel);
    for (let id = panel.groupId; id && id !== panel.moduleId; id = definitions.get(id)?.parentId)
      add(id, panel.moduleId, panel);
  }
  const sharedPlinths = new Map((spec.sharedRuns ?? []).filter(run => run.kind === 'plinth')
    .map(run => [run.id, run.moduleIds]));
  return { panels: scene.panels, byId: new Map(scene.panels.map(part => [part.id, part])),
    groups, modules: spec.modules, sharedPlinths };
}

function dimensionOwner(d: Dimension, geometry: Geometry) {
  const prefix = d.label.split(':')[0];
  if (prefix === d.label) return undefined;
  const byId = geometry.modules.find(module => module.id === prefix.trim());
  if (byId) return byId;
  const name = normalize(prefix);
  const matching = (key: string) => geometry.modules.filter(module => normalize(module.id) === key ||
    normalize(module.name) === key || normalize(module.name).startsWith(key + ' '));
  const direct = matching(name);
  const matches = direct.length ? direct : matching(name.replace(/^(?:лев|прав|средн|центральн)\p{L}*\s+/u, ''));
  return matches.length === 1 ? matches[0] : undefined;
}

function worldAxis(hint: Hint | undefined, panel: ScenePanel, geometry: Geometry): Axis | undefined {
  if (hint === 'height') return 'y';
  if (!hint) return undefined;
  const owner = geometry.modules.find(module => module.id === panel.moduleId);
  if (owner) {
    const turned = owner.yaw === 90 || owner.yaw === 270;
    return (hint === 'width') === turned ? 'z' : 'x';
  }
  const surfaces = new Set(geometry.panels.filter(item => item.groupId && item.groupId === panel.groupId &&
    item.role === 'fixed-fascia' && item.plane !== 'xz').map(item => PLANES[item.plane]));
  if (surfaces.size !== 1) return undefined;
  const normal = [...surfaces][0];
  return hint === 'depth' ? normal : normal === 'z' ? 'x' : 'z';
}

const plinth = (panel: ScenePanel) => panel.role === 'plinth' || /(?:^|\/)plinth(?:$|[/-])/.test(panel.id);
const wallShelf = (panel: ScenePanel) => panel.role === 'shelf' && /-wall-shelf-/.test(panel.id);
const divider = (panel: ScenePanel) => /-top-tier-divider\/panel$/.test(panel.id);
const structure = (panel: ScenePanel) => panel.role.startsWith('side') ||
  ['partition', 'shelf', 'top', 'bottom', 'back'].includes(panel.role);
const face = (id: string, value: End['face']): End => ({ kind: 'part', id, face: value });

function moduleBox(module: Module): Box {
  return transformedAabb([0, 0, 0], [module.width, module.height, module.depth],
    module.yaw, [module.x, module.y, module.z]);
}

function suppliesSide(panel: ScenePanel, owner: Module, group: Box, direction: Axis, edge: 'max' | 'min') {
  if (panel.moduleId === owner.id) return true;
  const i = AXES[direction];
  const facing = rotateY([1, 0, 0], yawMatrix(owner.yaw))[i];
  if (!facing || PLANES[panel.plane] !== direction) return false;
  const left = (edge === 'max') === (facing > 0);
  if (!(left ? owner.sharedSides?.left : owner.sharedSides?.right)) return false;
  const otherSide = left ? '/side-r' : '/side-l';
  return panel.id.endsWith(otherSide) &&
    Math.abs(panel[edge][i] - group[edge === 'max' ? 'min' : 'max'][i]) <= TOLERANCE_MM &&
    commonFootprint([panel, group], i);
}

function dimensionEnclosure(d: Dimension, g: Geometry): readonly Module[] | undefined {
  const owner = dimensionOwner(d, g);
  const prefix = normalize(d.label.split(':')[0]);
  const named = /^(?<direction>лев\p{L}*|прав\p{L}*|средн\p{L}*|центральн\p{L}*)\s+(?:блок|издели|корпус|композици)\p{L}*$/u.exec(prefix);
  const ordinal = /^групп[аы]\s*(?:no)?\s*([1-9]\d*)$/u.exec(prefix);
  if ((!named && !ordinal) || g.modules.some(m => m.yaw !== 0 || Math.abs(m.y - g.modules[0].y) > TOLERANCE_MM ||
      Math.abs(m.z - g.modules[0].z) > TOLERANCE_MM)) return owner ? [owner] : undefined;
  const groups: Module[][] = [];
  for (const module of [...g.modules].sort((a, b) => a.x - b.x)) {
    const last = groups.at(-1)?.at(-1);
    const gap = last ? module.x - last.x - last.width : Infinity;
    if (gap < -TOLERANCE_MM) return undefined;
    if (gap <= TOLERANCE_MM) groups.at(-1)!.push(module);
    else groups.push([module]);
  }
  if (ordinal) {
    const index = Number(ordinal[1]) - 1;
    return groups.length && Number.isSafeInteger(index) ? groups[index] ?? [] : undefined;
  }
  if (groups.length < 2) return owner ? [owner] : undefined;
  const direction = named!.groups!.direction;
  const result = direction.startsWith('лев') ? groups[0] : direction.startsWith('прав') ? groups.at(-1) :
    groups.length % 2 ? groups[Math.floor(groups.length / 2)] : undefined;
  return owner && !result?.some(module => module.id === owner.id) ? undefined : result;
}

function plinthSupports(part: ScenePanel, moduleId: string, g: Geometry) {
  return part.moduleId === moduleId || g.sharedPlinths.get(part.moduleId)?.includes(moduleId);
}

function plinthParts(g: Geometry, scope?: readonly Module[]) {
  return g.panels.filter(part => plinth(part) && (scope === undefined || scope.some(m => plinthSupports(part, m.id, g))));
}

function relativeFace(label: string): 'min' | 'max' | undefined {
  const words = normalize(label);
  if (/до\s+(?:низа|нижн\p{L}*\s+(?:грани|плоскости|стороны))/u.test(words)) return 'min';
  if (/до\s+(?:верха|верхн\p{L}*\s+(?:грани|плоскости|стороны))|наружн\p{L}*\s+высот/u.test(words)) return 'max';
}

const boxHeightMode = (mode: Mode | undefined) => mode === 'tier' || mode === 'clear-tier' || mode === 'lower-box' ||
  mode === 'clear-lower-box' || mode === 'case-height' || mode === 'below-tier';
const shelfMode = (mode: Mode | undefined) => mode === 'wall-shelf' || mode === 'associated-wall-shelf';

function boxHeightBinding(d: Dimension, g: Geometry): StorageDimensionBinding | undefined {
  const named = dimensionOwner(d, g);
  const candidates = g.panels.filter(divider);
  const owner = named ?? (!d.label.includes(':') && candidates.length === 1
    ? g.modules.find(module => module.id === candidates[0].moduleId) : undefined);
  if (!owner) return undefined;
  const parts = g.panels.filter(part => part.moduleId === owner.id && PLANES[part.plane] === 'y' && !part.bend);
  const bottom = parts.find(part => part.id === owner.id + '/bottom');
  const top = parts.find(part => part.id === owner.id + '/top');
  if (!bottom || !top) return undefined;
  const supports = plinthParts(g, [owner]);
  const plinthTop = supports.length === 1 ? face(supports[0].id, 'max') : undefined;
  const span = (from: End, to: End): StorageDimensionBinding => ({ dimensionId: d.id, axis: 'y', from, to });
  if (d.mode === 'case-height') {
    const base = owner.plinth ? plinthTop : face(bottom.id, 'min');
    return base ? span(base, face(top.id, 'max')) : undefined;
  }
  const width = AXES[worldAxis('width', top, g)!];
  const separators = parts.filter(part => part.role === 'partition' && /-divider\/panel$/u.test(part.id) &&
    part.min[1] >= bottom.max[1] - COINCIDENCE_MM && part.max[1] <= top.min[1] + COINCIDENCE_MM &&
    part.min[width] <= top.min[width] + COINCIDENCE_MM && part.max[width] >= top.max[width] - COINCIDENCE_MM &&
    commonFootprint([bottom, part, top], 1));
  if (d.mode === 'lower-box' || d.mode === 'clear-lower-box') {
    const lowerCeiling = [...separators].sort((a, b) => a.min[1] - b.min[1])[0];
    if (!lowerCeiling || separators.some(part => part !== lowerCeiling && Math.abs(part.min[1] - lowerCeiling.min[1]) <= COINCIDENCE_MM))
      return undefined;
    return d.mode === 'lower-box'
      ? span(face(bottom.id, 'min'), face(lowerCeiling.id, 'max'))
      : span(face(bottom.id, 'max'), face(lowerCeiling.id, 'min'));
  }
  const upperFloor = separators.find(divider) ?? (separators.length === 1 ? separators[0] : undefined);
  if (!upperFloor) return undefined;
  if (d.mode === 'below-tier') return plinthTop ? span(plinthTop, face(upperFloor.id, 'min')) : undefined;
  return d.mode === 'clear-tier'
    ? span(face(upperFloor.id, 'max'), face(top.id, 'min'))
    : span(face(upperFloor.id, 'min'), face(top.id, 'max'));
}

type WidthInterval = { binding: StorageDimensionBinding; mm: number };

/** A repeated width must describe every physical opening of the named body or run. */
function widthIntervals(d: Dimension, g: Geometry): WidthInterval[] | undefined {
  const modules = dimensionEnclosure(d, g);
  if (!modules?.length) return undefined;
  const result: WidthInterval[] = [];
  for (const module of modules) {
    const shell = d.mode === 'shell-clear';
    if (shell && (module.sharedSides?.left || module.sharedSides?.right)) continue;
    const direction = rotateY([1, 0, 0], yawMatrix(module.yaw));
    const axis: Axis = direction[2] ? 'z' : 'x';
    const i = AXES[axis], bounds = moduleBox(module);
    const flipped = direction[i] < 0;
    const sides = (edge: 'max' | 'min') => g.panels.filter(part => {
      if (part.bend || PLANES[part.plane] !== axis) return false;
      if (part.moduleId !== module.id) return suppliesSide(part, module, bounds, axis, edge);
      const ownLeft = (edge === 'max') !== flipped;
      return part.id.endsWith(ownLeft ? '/side-l' : '/side-r');
    });
    const low = sides('max'), high = sides('min');
    if (low.length !== 1 || high.length !== 1) return undefined;
    const partitions = shell ? [] : g.panels.filter(part => part.moduleId === module.id && part.role === 'partition' &&
      !part.bend && PLANES[part.plane] === axis).sort((a, b) => a.min[i] - b.min[i]);
    const planes = [low[0], ...partitions, high[0]];
    if (!commonFootprint([...planes, bounds], i)) return undefined;
    for (let index = 1; index < planes.length; index++) {
      const previous = planes[index - 1], next = planes[index];
      const mm = next.min[i] - previous.max[i];
      if (mm <= TOLERANCE_MM) return undefined;
      result.push({ mm, binding: { dimensionId: d.id, axis, from: face(previous.id, 'max'), to: face(next.id, 'min') } });
    }
  }
  return result;
}

function deterministic(d: Dimension, g: Geometry): StorageDimensionBinding | undefined {
  if (boxHeightMode(d.mode)) return boxHeightBinding(d, g);
  const owner = dimensionOwner(d, g);
  const scoped = owner ? g.panels.filter(panel => panel.moduleId === owner.id) : g.panels;
  const single = (part: ScenePanel, direction: Axis): StorageDimensionBinding =>
    ({ dimensionId: d.id, axis: direction, from: face(part.id, 'min'), to: face(part.id, 'max') });
  if (shelfMode(d.mode)) {
    const name = normalize(d.label);
    const shelves = g.panels.filter(wallShelf);
    const named = shelves.filter(panel => normalize(panel.name) === name);
    const generic = /^(?:верхняя\s+|настенная\s+|навесная\s+)?полка$/u.test(name);
    const candidates = d.mode === 'associated-wall-shelf' ? shelves : named.length ? named : generic ? shelves : [];
    if (candidates.length !== 1) return undefined;
    const direction = worldAxis(d.hint, candidates[0], g);
    if (direction) return single(candidates[0], direction);
  }
  if (d.mode === 'plinth') {
    const scope = dimensionEnclosure(d, g);
    const pieces = scope || !d.label.includes(':') ? plinthParts(g, scope) : [];
    const first = pieces[0];
    if (first && pieces.every(part => Math.abs((part.max[1] - part.min[1]) - (first.max[1] - first.min[1])) <= COINCIDENCE_MM))
      return single(first, 'y');
  }
  if (d.mode === 'top' && owner) {
    const upper = scoped.find(panel => panel.role === 'top');
    if (upper) return { dimensionId: d.id, axis: 'y', from: { kind: 'floor', face: 'min' }, to: face(upper.id, 'max') };
  }
  if (d.mode === 'from-plinth' && owner && relativeFace(d.label) === 'max' &&
      !/полк|отсек|проем|антресол|перегород/u.test(normalize(d.label))) {
    const supports = plinthParts(g, [owner]);
    const upper = scoped.find(panel => panel.role === 'top');
    if (supports.length === 1 && upper)
      return { dimensionId: d.id, axis: 'y', from: face(supports[0].id, 'max'), to: face(upper.id, 'max') };
  }
  if (owner && (d.mode === 'clear' || d.mode === 'pitch')) {
    const usesSharedSide = d.mode === 'clear' && d.hint === 'width' &&
      (owner.sharedSides?.left || owner.sharedSides?.right);
    const footprint = usesSharedSide ? moduleBox(owner) : undefined;
    const direction = owner.yaw === 90 || owner.yaw === 270 ? 'z' : 'x';
    const candidates = footprint ? g.panels.filter(part => part.moduleId === owner.id ||
      suppliesSide(part, owner, footprint, direction, 'max') || suppliesSide(part, owner, footprint, direction, 'min')) : scoped;
    const members = candidates.filter(part => structure(part) &&
      (d.mode !== 'pitch' || part.role === 'shelf') && worldAxis(d.hint, part, g) === PLANES[part.plane]);
    const pairs: StorageDimensionBinding[] = [];
    for (const lower of members) for (const upper of members) {
      if (lower.id === upper.id) continue;
      const candidate: StorageDimensionBinding = {
        dimensionId: d.id, axis: PLANES[lower.plane],
        from: face(lower.id, d.mode === 'clear' ? 'max' : 'min'),
        to: face(upper.id, 'min'),
      };
      if (measure(d, candidate, g)) pairs.push(candidate);
      if (pairs.length > 1) return undefined;
    }
    return pairs[0];
  }
}

function endpoint(value: End, g: Geometry): Address | undefined {
  if (!value.id) return undefined;
  if (value.kind === 'group') return g.groups.get(value.id);
  const part = g.byId.get(value.id);
  return part ? { owner: part.moduleId, min: part.min, max: part.max, part } : undefined;
}

function position(address: Box, face: End['face'], i: number): number {
  return face === 'center' ? (address.min[i] + address.max[i]) / 2 : address[face][i];
}

function commonFootprint(panels: readonly Box[], i: number) {
  return directions.every((_, j) => j === i ||
    Math.min(...panels.map(panel => panel.max[j])) - Math.max(...panels.map(panel => panel.min[j])) > TOLERANCE_MM);
}

const repeatedWidth = (d: Dimension) => d.hint === 'width' && d.repeat !== undefined &&
  (d.mode === 'shell-clear' || d.mode === 'clear');

function recordUnresolved(item: Dimension, review: StorageDimensionReview) {
  const required = item.mode && !(item.mode === 'wall-shelf' && normalize(item.label) === 'полка');
  (required ? review.unresolvedRequired : review.unresolved).push(labelled(item));
}

function recordWidthChain(item: Dimension, g: Geometry, review: StorageDimensionReview) {
  const intervals = widthIntervals(item, g);
  if (!intervals) {
    recordUnresolved(item, review);
    return;
  }
  const actual = intervals.map(({ mm }) => rounded(mm));
  if (actual.length !== item.repeat || intervals.some(({ mm }) => Math.abs(mm - item.mm) > TOLERANCE_MM)) {
    const planes = intervals.map(({ binding: b }) => b.from.id + ' → ' + b.to.id).join(', ');
    review.issues.push(labelled(item) + ': на чертеже ' + item.repeat + ' × ' + item.mm + ' мм, в CAD ' +
      actual.length + (actual.length ? ' (' + actual.join(', ') + ' мм) по граням ' + planes : ' самостоятельных корпусов') + '.');
    return;
  }
  // Recompute the whole named chain after repair. Its internal panels can gain new IDs.
  review.verified.push({ id: item.id, image: item.image, label: item.label, expectedMm: item.mm,
    actualMm: actual[0], intervalsMm: actual, toleranceMm: TOLERANCE_MM, binding: intervals[0].binding });
}

function measure(d: Dimension, b: StorageDimensionBinding, g: Geometry): number[] | undefined {
  const i = AXES[b.axis], right = endpoint(b.to, g);
  if (!right) return undefined;
  if (boxHeightMode(d.mode)) {
    const actual = boxHeightBinding(d, g);
    const same = (x: End, y: End) => x.kind === y.kind && x.id === y.id && x.face === y.face;
    if (!actual || b.axis !== 'y' || !same(actual.from, b.from) || !same(actual.to, b.to)) return undefined;
    const left = endpoint(actual.from, g);
    if (!left) return undefined;
    const distance = position(right, b.to.face, i) - position(left, b.from.face, i);
    return distance > 0 ? [distance] : undefined;
  }
  if (d.mode === 'plinth') {
    const piece = right.part;
    const scope = dimensionEnclosure(d, g);
    if (!piece || !plinth(piece) || b.axis !== 'y' || b.to.face !== 'max' || b.from.face !== 'min' ||
        (scope && !scope.some(module => plinthSupports(piece, module.id, g)))) return undefined;
    const samePart = b.from.kind === 'part' && b.from.id === piece.id;
    const floorAtBottom = b.from.kind === 'floor' && Math.abs(piece.min[1]) <= COINCIDENCE_MM;
    return samePart || floorAtBottom ? [piece.max[1] - piece.min[1]] : undefined;
  }
  const owner = dimensionOwner(d, g);
  if (owner && owner.id !== right.owner && d.mode !== 'clear') return undefined;
  if (d.mode === 'top') {
    if (b.axis !== 'y' || b.from.kind !== 'floor' || b.to.face !== 'max' ||
        (right.part && !structure(right.part))) return undefined;
    return [right.max[1]];
  }
  const left = endpoint(b.from, g);
  if (!left || !left.part || !right.part) return undefined;
  const a = left.part, z = right.part;
  if (left.owner !== right.owner && d.mode !== 'clear' && (d.mode !== 'from-plinth' ||
      !g.sharedPlinths.get(left.owner)?.includes(right.owner))) return undefined;
  if (worldAxis(d.hint, z, g) !== b.axis) return undefined;
  const first = position(a, b.from.face, i), last = position(z, b.to.face, i);
  if (last <= first) return undefined;
  if (shelfMode(d.mode)) {
    if (a.id !== z.id || b.from.face !== 'min' || b.to.face !== 'max' || !wallShelf(a)) return undefined;
    if (d.mode === 'associated-wall-shelf' && g.panels.filter(wallShelf).length !== 1) return undefined;
    return [last - first];
  }
  if (d.mode === 'from-plinth') {
    const intendedFace = relativeFace(d.label);
    const datum = plinth(a) && b.from.face === 'max' && plinthSupports(a, z.moduleId, g);
    const coincidentBottom = a.role === 'bottom' && a.moduleId === z.moduleId && PLANES[a.plane] === 'y' && b.from.face === 'min' &&
      plinthParts(g).some(part => plinthSupports(part, z.moduleId, g) && Math.abs(part.max[1] - first) <= COINCIDENCE_MM);
    if ((!datum && !coincidentBottom) || !structure(z) || PLANES[z.plane] !== 'y' ||
        (intendedFace && b.to.face !== intendedFace) ||
        (Math.min(a.max[0], z.max[0]) - Math.max(a.min[0], z.min[0]) <= TOLERANCE_MM &&
          Math.min(a.max[2], z.max[2]) - Math.max(a.min[2], z.min[2]) <= TOLERANCE_MM)) return undefined;
    return [last - first];
  }
  if (!commonFootprint([a, z], i) || PLANES[a.plane] !== b.axis || PLANES[z.plane] !== b.axis ||
      a.bend || z.bend || a.id === z.id) return undefined;
  if (d.mode === 'clear') {
    if (!structure(a) || !structure(z) || b.from.face !== 'max' || b.to.face !== 'min') return undefined;
    const cabinet = owner ?? (left.owner === right.owner ? g.modules.find(module => module.id === left.owner) : undefined);
    if (!cabinet) return undefined;
    const footprint = moduleBox(cabinet);
    const visiting = a.moduleId !== cabinet.id || z.moduleId !== cabinet.id;
    if (visiting && (d.hint !== 'width' || !suppliesSide(a, cabinet, footprint, b.axis, 'max') ||
        !suppliesSide(z, cabinet, footprint, b.axis, 'min') || !commonFootprint([a, z, footprint], i))) return undefined;
    const between = g.panels.filter(part => part.id !== a.id && part.id !== z.id && part.moduleId === cabinet.id &&
        structure(part) && PLANES[part.plane] === b.axis && part.max[i] > first + TOLERANCE_MM &&
        part.min[i] < last - TOLERANCE_MM && commonFootprint([a, z, part], i));
    if (!d.repeat || d.repeat === 1) return between.length ? undefined : [last - first];
    const shelfChain = [a, ...between.sort((x, y) => x.min[i] - y.min[i]), z];
    if (d.hint !== 'height' || shelfChain.length !== d.repeat + 1 ||
        shelfChain.some(panel => panel.role !== 'shelf' || panel.bend) || !commonFootprint(shelfChain, i)) return undefined;
    const intervals = shelfChain.slice(1).map((part, index) => part.min[i] - shelfChain[index].max[i]);
    return intervals.every(value => value > TOLERANCE_MM) ? intervals : undefined;
  }
  if (d.mode === 'pitch') {
    if (a.role !== 'shelf' || z.role !== 'shelf' || b.from.face !== b.to.face || b.from.face === 'center')
      return undefined;
    const between = g.panels.filter(part => part.id !== a.id && part.id !== z.id &&
      part.moduleId === a.moduleId && part.role === 'shelf' && part.plane === a.plane &&
      commonFootprint([a, z, part], i)).map(part => position(part, b.from.face, i))
      .filter(value => value > first + TOLERANCE_MM && value < last - TOLERANCE_MM).sort((x, y) => x - y);
    const marks = [first, ...between, last];
    if (marks.length !== (d.repeat ?? 1) + 1) return undefined;
    return marks.slice(1).map((value, index) => value - marks[index]);
  }
}

async function bindUnaddressed(unaddressed: readonly Dimension[], g: Geometry, ctx: StepContext) {
  if (!unaddressed.length) return [];
  const result: StorageDimensionBinding[] = [];
  const candidates = g.panels.filter(part => structure(part) || plinth(part) || wallShelf(part))
    .map(({ id, name, role, plane, moduleId, min, max }) => ({ id, name, role, plane, moduleId, min, max }));
  for (let at = 0; at < unaddressed.length; at += 20) {
    const batch = unaddressed.slice(at, at + 20);
    let reply;
    try {
      reply = await ctx.call({
        session: ctx.session, deadline: ctx.deadline, tools: [bindingTool], forceTool: bindingTool.function.name,
        retryConnection: false, messages: [
          { role: 'system', content: 'Привяжи подписанную размерную линию к физическим плоскостям по её смыслу. ' +
            'Пользуйся реальными id из ведомости. Пропусти неоднозначный размер. Для чистого проёма укажи обращённые ' +
            'внутрь плоскости соседних деталей. Для шага полок — одинаковые лица первой и последней реальных полок измеряемой цепочки. ' +
            'Для отметки от пола начни с floor; для приращения от цоколя — с его верхней плоскости. Ось в мировых координатах.' },
          { role: 'user', content: JSON.stringify({
            dimensions: batch.map(({ id, label, mode, hint, image, repeat }) => ({ id, label, mode, hint, image, repeat })),
            modules: g.modules.map(({ id, name, yaw }) => ({ id, name, yaw })),
            groups: [...g.groups].map(([id, { owner, min, max }]) => ({ id, owner, min, max })),
            parts: candidates,
          }) },
        ],
      }, 'validation', 'split');
    } catch (error) {
      if (isProviderError(error) && ['PROVIDER_CONTEXT_LIMIT', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_TIMEOUT',
        'PROVIDER_UNAVAILABLE'].includes(error.code)) continue;
      throw error;
    }
    try {
      const accepted = readStep(reply, bindingTool.function.name, response).bindings;
      for (const item of batch) {
        const options = accepted.filter(entry => entry.dimensionId === item.id);
        if (options.length === 1) result.push(options[0]);
      }
    } catch {
      // Without an accepted association, the dimension remains unresolved.
    }
  }
  return result;
}

export async function reviewStorageDimensions(
  input: WebTurnInput,
  notes: readonly SourceNote[],
  ctx: StepContext,
  spec: WebSpec,
  previous: readonly StorageDimensionBinding[] = [],
): Promise<StorageDimensionReview> {
  const requested = dimensions(input, notes);
  const review: StorageDimensionReview = { issues: [], verified: [], unresolvedRequired: [], unresolved: [], bindings: [] };
  if (!requested.length) return review;
  const g = geometry(spec);
  const known = new Map(previous.map(item => [item.dimensionId, item]));
  const fixed = new Set(known.keys());
  const collective = new Set<string>();
  const missing: Dimension[] = [];
  for (const item of requested) {
    if (!item.mode || repeatedWidth(item) || known.has(item.id)) continue;
    const local = deterministic(item, g);
    if (local) {
      known.set(item.id, local);
      if (item.mode === 'plinth' && plinthParts(g, dimensionEnclosure(item, g)).length > 1) collective.add(item.id);
    }
    else if (!boxHeightMode(item.mode) && item.mode !== 'associated-wall-shelf') missing.push(item);
  }
  for (const item of await bindUnaddressed(missing, g, ctx)) known.set(item.dimensionId, item);
  for (const item of requested) {
    if (repeatedWidth(item)) {
      recordWidthChain(item, g, review);
      continue;
    }
    const selected = known.get(item.id);
    const actual = selected && measure(item, selected, g);
    if (!selected || !actual) {
      if (selected && fixed.has(item.id)) {
        review.bindings.push(selected);
        review.issues.push(labelled(item) + ': после правки потеряна исходная привязка ' +
          (selected.from.id ?? 'пол') + ' → ' + selected.to.id + '.');
        continue;
      }
      recordUnresolved(item, review);
      continue;
    }
    // Recheck candidate agreement after each rebuild when no unique plinth was identified.
    if (!collective.has(item.id)) review.bindings.push(selected);
    if (actual.some(value => Math.abs(value - item.mm) > TOLERANCE_MM)) {
      const describe = ({ id, face, kind }: End) => kind === 'floor' ? 'пол' : id + ' [' + face + ']';
      review.issues.push(labelled(item) + ': на чертеже ' + item.mm + ' мм, в CAD ' + actual.map(rounded).join(', ') +
        ' мм по ' + selected.axis.toUpperCase() + ' от ' + describe(selected.from) + ' до ' + describe(selected.to) + '.' +
        (item.mode === 'lower-box' ? ' Верхняя граница нижнего короба — верхняя плоскость общей перегородки (upperDatum: top).' : ''));
      continue;
    }
    review.verified.push({ id: item.id, image: item.image, label: item.label, expectedMm: item.mm,
      actualMm: rounded(actual[0]), toleranceMm: TOLERANCE_MM,
      ...(actual.length > 1 ? { intervalsMm: actual.map(rounded) } : {}), binding: selected });
  }
  return review;
}
