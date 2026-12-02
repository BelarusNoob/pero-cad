import type { InteriorCatalogEntry } from '../../../packages/web-model/src/interior-catalog-types';
import type { PlannerDimensions, PlannerLegacyTemplateId, PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';

export const catalogueAxes = ['widthMm', 'heightMm', 'depthMm'] as const;
export type CatalogueAxis = typeof catalogueAxes[number];
export type CatalogFilters = { query: string; group: string; sizes: Record<CatalogueAxis, { min: string; max: string }> };

export const catalogFilters = (): CatalogFilters => ({ query: '', group: '', sizes:
  { widthMm: { min: '', max: '' }, heightMm: { min: '', max: '' }, depthMm: { min: '', max: '' } },
});

type SearchRow<T> = { item: T; group: string; groupLabel: string; terms: string[]; min: PlannerDimensions; max: PlannerDimensions };
export type CatalogGroup = { id: string; label: string; count: number };

export const templateGroups: readonly { id: PlannerTemplate['group']; label: string }[] = [
  { id: 'lower', label: 'Нижние блоки' }, { id: 'upper', label: 'Навесные блоки' },
  { id: 'tall', label: 'Высокие блоки' }, { id: 'filler', label: 'Доборы' },
  { id: 'wardrobes', label: 'Шкафы' }, { id: 'dressers', label: 'Комоды и тумбы' },
  { id: 'shelves', label: 'Стеллажи и полки' }, { id: 'hallway', label: 'Прихожие' },
];

const templateAliases: Record<PlannerLegacyTemplateId, readonly string[]> = {
  'base-door': ['шкаф', 'тумба', 'нижний шкаф', 'base cabinet'],
  'base-drawers': ['ящики', 'комод', 'выдвижной шкаф', 'drawer cabinet'],
  'sink-base': ['раковина', 'мойка', 'sink cabinet'],
  'appliance-base': ['духовка', 'посудомойка', 'посудомоечная машина', 'appliance cabinet', 'oven', 'dishwasher'],
  'wall-door': ['навесной шкаф', 'верхний шкаф', 'wall cabinet'],
  'tall-pantry': ['пенал', 'колонна', 'tall cabinet', 'pantry'],
  'corner-filler': ['угловая вставка', 'угловая планка', 'corner filler'],
};

const categoryLabels = new Map([
  ['living room', 'Гостиная'], ['bedroom', 'Спальня'], ['kitchen', 'Кухня'], ['bathroom', 'Ванная'],
  ['office', 'Кабинет'], ['chairs', 'Стулья'], ['tables', 'Столы'], ['storage', 'Хранение'],
  ['doors', 'Двери'], ['windows', 'Окна'], ['doors and windows', 'Двери и окна'], ['lights', 'Освещение'],
  ['outside', 'Сад'], ['miscellaneous', 'Разное'],
]);

function words(value: string) {
  return value.normalize('NFKD').toLowerCase().replace(/([a-z])\p{M}+/gu, '$1')
    .normalize('NFC').replace(/ё/gu, 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export function interiorSearchRows(items: readonly InteriorCatalogEntry[]): SearchRow<InteriorCatalogEntry>[] {
  return items.map(item => {
    const groupLabel = categoryLabels.get(words(item.category).join(' ')) ?? item.category;
    const kind = item.kind === 'door' ? 'дверь door' : item.kind === 'window' ? 'окно window' : '';
    return { item, group: item.category, groupLabel, min: item.dimensions, max: item.dimensions,
      terms: [item.name, item.id, item.category, groupLabel, kind, ...item.aliases].flatMap(words) };
  });
}

export function templateSearchRows(items: readonly PlannerTemplate[]): SearchRow<PlannerTemplate>[] {
  return items.map(item => {
    const groupLabel = templateGroups.find(group => group.id === item.group)?.label ?? item.group;
    const aliases = Object.hasOwn(templateAliases, item.id) ? templateAliases[item.id as PlannerLegacyTemplateId] : [];
    return { item, group: item.group, groupLabel, min: item.min, max: item.max,
      terms: [item.name, item.id, item.group, groupLabel, ...aliases, ...(item.aliases ?? [])].flatMap(words) };
  });
}

function boundary(text: string, fallback: number) {
  const value = text.trim();
  if (!value) return fallback;
  if (!/^\d+(?:[.,]\d+)?$/u.test(value)) return NaN;
  const parsed = Number(value.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function sizeRange(filters: CatalogFilters, axis: CatalogueAxis) {
  return { axis, min: boundary(filters.sizes[axis].min, 0), max: boundary(filters.sizes[axis].max, Infinity) };
}

export function filterCatalog<T>(rows: readonly SearchRow<T>[], filters: CatalogFilters) {
  const terms = words(filters.query);
  const sizes = catalogueAxes.map(axis => sizeRange(filters, axis));
  const invalidAxes = sizes.filter(({ min, max }) => !(min <= max)).map(({ axis }) => axis);
  const counts = new Map<string, CatalogGroup>();
  const items: T[] = [];
  let total = 0;
  for (const row of rows) {
    let group = counts.get(row.group);
    if (!group) {
      group = { id: row.group, label: row.groupLabel, count: 0 };
      counts.set(row.group, group);
    }
    if (invalidAxes.length || !terms.every(term => row.terms.some(word => word.includes(term))) ||
        !sizes.every(({ axis, min, max }) => row.max[axis] >= min && row.min[axis] <= max)) continue;
    group.count++;
    total++;
    if (!filters.group || filters.group === row.group) items.push(row.item);
  }
  return { items, groups: [...counts.values()], total, invalidAxes };
}

export function templateDefaultsWithinFilters(item: PlannerTemplate, filters: CatalogFilters): PlannerDimensions {
  const dimensions = { ...item.defaults };
  for (const key of catalogueAxes) {
    const range = sizeRange(filters, key);
    const min = Math.max(range.min, item.min[key]), max = Math.min(range.max, item.max[key]);
    if (min <= max) dimensions[key] = Math.max(min, Math.min(max, dimensions[key]));
  }
  return dimensions;
}
