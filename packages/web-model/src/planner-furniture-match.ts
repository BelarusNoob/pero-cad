import { defaultDecorCatalog } from './decor-catalog.js';
import { applyPlannerCommands } from './planner-ai-commands.js';
import type { PlannerOwnerAppearanceChange } from './planner-appearance.js';
import { plannerTemplates } from './planner-catalog.js';
import type { PlannerDimensions, PlannerTemplate, PlannerTemplateId } from './planner-catalog.js';
import type { PlannerFurnitureFamily, PlannerMeasuredFurnitureItem, PlannerMeasuredFurnitureRow, PlannerReferenceStyle } from './planner-furniture-vision-types.js';
import { plannerInteriorError } from './planner-interior.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { sum, type PlannerSnapshot } from './planner-room-schema.js';
import { plannerBlockSpatialError, plannerPlacementWalls } from './planner-spatial.js';
import { isReviewDecorMaterial } from './review-decor-material.js';
import { modelError } from './spec.js';
import type { Scene } from './spec.js';
import { getTextureAsset } from './texture-library.js';

const familyTemplates: Record<PlannerFurnitureFamily, readonly PlannerTemplateId[]> = {
  oven: ['appliance-base', 'tall-oven-stack', 'base-cooktop'],
  sink: ['sink-base'],
  drawers: ['base-drawers', 'base-deep-drawers', 'chest-four', 'chest-five', 'chest-double', 'chest-drawer-door',
    'chest-open-niche', 'wardrobe-drawers', 'hall-bench-drawer'],
  doors: ['base-door', 'wall-door', 'wall-top-flap', 'tall-pantry', 'hall-flap-shoes', 'hall-side-by-side',
    'wardrobe-long-hang', 'wardrobe-double-hang', 'wardrobe-split', 'wardrobe-mirror', 'wardrobe-loft', 'chest-drawer-door'],
  wardrobe: ['wardrobe-long-hang', 'wardrobe-split', 'wardrobe-double-hang', 'wardrobe-drawers', 'wardrobe-mirror',
    'wardrobe-loft', 'wardrobe-open-dressing', 'hall-side-by-side'],
  shelves: ['bookcase-closed-back', 'shelves-grid', 'shelves-staggered', 'shelves-open-divider', 'shelves-wall-hollow',
    'base-open', 'wall-open', 'hall-open-shoes'],
  bench: ['hall-bench', 'hall-bench-drawer'],
  open: ['base-open', 'wall-open', 'shelves-wall-hollow', 'bookcase-closed-back', 'shelves-grid', 'shelves-staggered',
    'shelves-open-divider', 'hall-open-shoes', 'wardrobe-open-dressing', 'chest-open-niche', 'hall-bench', 'corner-filler'],
  glazed: ['wall-glazed'],
  pantry: ['tall-pantry', 'base-cargo'],
};

const templates = new Map(plannerTemplates.map(template => [template.id, template]));
const axes = ['widthMm', 'heightMm', 'depthMm'] as const;
const faceRoles = new Set(['front', 'drawer-front', 'fixed-fascia']);
const explicitTemplates = new Set<PlannerTemplateId>(['base-cooktop', 'corner-filler']);
const wallNames = new Map([['back', 'задняя стена'], ['front', 'передняя стена'], ['left', 'левая стена'], ['right', 'правая стена']]);
const mm = (value: number) => String(value).replace('.', ',');
const normalize = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
const invalid = (message: string): never => { throw modelError('MODEL_INVALID', message); };

function templateElevation(template: PlannerTemplate) {
  return template.defaultElevationMm ?? (template.group === 'upper' ? 1450 : 0);
}

function matchingTemplates(item: PlannerMeasuredFurnitureItem, elevationMm?: number) {
  const name = normalize(item.name);
  return (familyTemplates[item.family] ?? []).flatMap(id => {
    const template = templates.get(id)!;
    const dimensions: PlannerDimensions = { widthMm: item.widthMm, heightMm: item.heightMm ?? template.defaults.heightMm,
      depthMm: item.depthMm ?? template.defaults.depthMm };
    if (!axes.every(axis => dimensions[axis] >= template.min[axis] && dimensions[axis] <= template.max[axis])) return [];
    const named = [template.name, ...(template.aliases ?? [])].some(alias => name.includes(normalize(alias)));
    if (explicitTemplates.has(id) && id !== item.templateId && !named) return [];
    const raised = templateElevation(template) > 0;
    const rank = (id === item.templateId ? 4 : 0) + (named ? 2 : 0) + (elevationMm !== undefined && (elevationMm > 0) === raised ? 1 : 0);
    return [{ template, dimensions, rank }];
  }).sort((a, b) => b.rank - a.rank);
}

function conflict(snapshot: PlannerSnapshot, block: PlannerBlockInstance, others: readonly PlannerBlockInstance[]) {
  const spatial = plannerBlockSpatialError(snapshot.room, block, others);
  if (spatial) return spatial;
  const interiors = snapshot.catalogItems ?? [];
  for (const item of interiors) {
    const failure = plannerInteriorError(snapshot.room, [block], item, interiors);
    if (failure) return failure;
  }
}

function chooseBlock(snapshot: PlannerSnapshot, row: PlannerMeasuredFurnitureRow, item: PlannerMeasuredFurnitureItem,
  blockId: string, offsetMm: number, others: readonly PlannerBlockInstance[]) {
  const options = matchingTemplates(item, row.elevationMm);
  if (!options.length) {
    const details = axes.filter(axis => item[axis] !== undefined).map(axis => mm(item[axis]!)).join(' × ');
    return invalid(`В каталоге нет подходящего блока «${item.name}» по размерам ${details} мм.`);
  }
  let firstConflict: string | undefined;
  for (const { template, dimensions } of options) {
    const block: PlannerBlockInstance = { id: blockId, templateId: template.id, templateVersion: template.version, dimensions,
      wall: row.wall, offsetMm, elevationMm: row.elevationMm ?? templateElevation(template) };
    const failure = conflict(snapshot, block, others);
    if (!failure) return { block, template };
    firstConflict ??= failure;
  }
  return invalid(`Проверьте положение блока «${item.name}». ${firstConflict}`);
}

function describeBlock(item: PlannerMeasuredFurnitureItem, row: PlannerMeasuredFurnitureRow, block: PlannerBlockInstance, template: PlannerTemplate) {
  const sizes = axes.map(axis => mm(block.dimensions[axis])).join(' × ');
  const wallName = wallNames.get(block.wall) ?? `стена ${block.wall}`;
  const defaults = [item.heightMm === undefined && `высота ${mm(block.dimensions.heightMm)} мм`,
    item.depthMm === undefined && `глубина ${mm(block.dimensions.depthMm)} мм`].filter(Boolean);
  const basis = defaults.length ? ` ${defaults.join(', ')} — по шаблону.` : '';
  const raised = block.elevationMm > 0 ? ` Высота установки ${mm(block.elevationMm)} мм${row.elevationMm === undefined ? ' по шаблону' : ''}.` : '';
  return `«${item.name}» — ${template.name}, ${sizes} мм, ${wallName}, отступ ${mm(block.offsetMm)} мм.${basis}${raised}`;
}

export function placeMeasuredFurniture(name: string, snapshot: PlannerSnapshot, rows: readonly PlannerMeasuredFurnitureRow[]):
  { snapshot: PlannerSnapshot; scene: Scene; summary: string[]; blockIds: string[] } {
  const count = rows.reduce((total, row) => total + row.items.length, 0);
  if (!count || count > 16 || rows.some(row => !row.items.length))
    return invalid('Укажите от одного до 16 блоков с размерами и местом установки.');
  const occupied = [...(snapshot.blocks ?? [])];
  if (occupied.length + count > 80) return invalid('В проекте может быть не больше 80 блоков мебели.');
  const used = new Set(occupied.map(block => block.id));
  const walls = new Set(plannerPlacementWalls(snapshot.room).map(wall => wall.id));
  const commands: Array<{ op: 'block.add' } & Omit<PlannerBlockInstance, 'id' | 'templateVersion'>> = [];
  const summary: string[] = [];
  let ordinal = 1;

  for (const row of rows) {
    if (!walls.has(row.wall)) return invalid('Для ряда мебели выберите стену помещения.');
    let offsetMm = row.offsetMm;
    for (const item of row.items) {
      while (used.has(`measured-${ordinal}`)) ordinal++;
      const { block, template } = chooseBlock(snapshot, row, item, `measured-${ordinal++}`, offsetMm, occupied);
      const { id, templateVersion, ...placement } = block;
      commands.push({ op: 'block.add', ...placement });
      occupied.push(block);
      summary.push(describeBlock(item, row, block, template));
      offsetMm = sum(offsetMm, block.dimensions.widthMm);
    }
  }
  const applied = applyPlannerCommands(name, snapshot, commands);
  const blockIds = applied.snapshot.blocks!.slice(snapshot.blocks?.length ?? 0).map(block => block.id);
  return { snapshot: applied.snapshot, scene: applied.scene, summary, blockIds };
}

// CIELAB разделяет светлоту и цвет, чтобы сравнивать воспринимаемые оттенки декоров.
function lab(hex: string | undefined): [number, number, number] | undefined {
  if (!hex || !/^#[\da-f]{6}$/iu.test(hex)) return;
  const [r, g, b] = [1, 3, 5].map(offset => {
    const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= .04045 ? srgb / 12.92 : ((srgb + .055) / 1.055) ** 2.4;
  });
  const pivot = (value: number) => value > (6 / 29) ** 3 ? Math.cbrt(value) : value / (3 * (6 / 29) ** 2) + 4 / 29;
  const x = pivot((.4124 * r + .3576 * g + .1805 * b) / .95047);
  const y = pivot(.2126 * r + .7152 * g + .0722 * b);
  const z = pivot((.0193 * r + .1192 * g + .9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

const materialFamilies = [
  /дуб|\b(?:oak|rovere|eiche|chene)\b/u, /орех|\b(?:walnut|noce|nussbaum)\b/u,
  /ясен|\b(?:ash|frassino|esche)\b/u, /бук|\b(?:beech|faggio|buche)\b/u,
  /берез|\b(?:birch|betulla)\b/u, /сосн|\b(?:pine|pino|kiefer)\b/u, /венге|\bwenge\b/u,
  /мрамор|\b(?:marble|marmo|marmor)\b/u, /гранит|\b(?:granite|granito)\b/u,
  /бетон|цемент|\b(?:concrete|cement)\b/u, /бронз|\bbronze\b/u, /мед[ьи]|\bcopper\b/u,
];

function materialMatch(material: string | undefined) {
  const description = normalize(material ?? '');
  const known = materialFamilies.filter(family => family.test(description));
  if (known.length) return (name: string) => known.some(family => family.test(normalize(name)));
  const words = (description.match(/\p{L}{4,}/gu) ?? []).filter(word => !/^(?:дерев|текстур|материал|светл|темн|средн|матов|тепл|цвет|wood|light|dark|medium|grain|texture|look|matt)/u.test(word));
  return (name: string) => words.some(word => normalize(name).includes(word));
}

export async function matchPlannerReferenceStyle(scene: Scene, blockIds: readonly string[], style: PlannerReferenceStyle, partId?: string):
  Promise<{ changes: PlannerOwnerAppearanceChange[]; summary: string }> {
  const scope = new Set(blockIds);
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const targets = scene.panels.filter(panel => (!partId || panel.id === partId) && scope.has(panel.moduleId) && faceRoles.has(panel.role) &&
    isReviewDecorMaterial(materials.get(panel.materialId)));
  if (!targets.length) return { changes: [], summary: 'В выбранных блоках нет фасадов для смены декора.' };

  const targetColor = lab(style.color);
  const targetLightness = style.tone === 'light' ? 80 : style.tone === 'dark' ? 28 : style.tone === 'medium' ? 55 : undefined;
  const matches = materialMatch(style.material);
  const entries = defaultDecorCatalog().entries().filter(entry => entry.category === style.category && entry.look.transparency <= 0);
  const ranked = entries.map(entry => {
    const color = lab(entry.look.color);
    const l = color?.[0] ?? (entry.light ? 80 : 45);
    const tone = l >= 68 ? 'light' : l <= 42 ? 'dark' : 'medium';
    const distance = targetColor && color ? Math.hypot(...color.map((axis, index) => axis - targetColor[index])) :
      targetColor ? 150 : targetLightness === undefined ? 0 : Math.abs(l - targetLightness);
    return { entry, material: matches(entry.name), difference: distance + (style.tone && style.tone !== tone ? 14 : 0) };
  }).sort((a, b) => Number(b.material) - Number(a.material) || a.difference - b.difference);
  const decor = ranked.find(({ entry }) => getTextureAsset(entry.id) !== undefined)?.entry;
  if (!decor) return invalid('В каталоге нет доступного декора этой категории.');
  return { changes: targets.map(part => ({ partId: part.id, decorId: decor.id })),
    summary: `По референсу подобран декор «${decor.name}» (${decor.brand}, ${decor.code}) для фасадов (${targets.length} шт.).` };
}
