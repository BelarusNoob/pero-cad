import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { area, axes, rectangle, segmentLength } from './contours.js';
import { confirmedFittingsSchedule, finishOptions, fittingGroupsByModule, materialOptions, modelError, resolveEdgeMaterial,
  type Material, type Scene, type ScenePanel, type WebSpec } from './spec.js';

const unitSchema = z.enum(['м²', 'м', 'шт']);
type Unit = z.infer<typeof unitSchema>;
type GroupId = 'board' | 'edge' | 'hardware' | 'fastener';
type FittingGroup = 'hardware' | 'fastener';

const GROUPS: ReadonlyArray<{ id: GroupId; name: string }> = [
  { id: 'board', name: 'Плита' },
  { id: 'edge', name: 'Кромка и погонаж' },
  { id: 'hardware', name: 'Фурнитура' },
  { id: 'fastener', name: 'Крепёж и петли' },
];

const decimalString = z.string().regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,8})?$/);
const effectiveDate = z.string().max(40)
  .regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/)
  .refine((value) => {
    const day = new Date(value.slice(0, 10) + 'T00:00:00.000Z');
    return Number.isFinite(Date.parse(value)) && Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value.slice(0, 10);
  });
const rateSchema = z.object({
  id: z.string().min(1).max(120),
  sku: z.string().min(1).max(120),
  unit: unitSchema,
  purchaseUnitName: z.string().min(1).max(60).optional(),
  purchaseUnitSize: decimalString.refine((value) => /[1-9]/.test(value)),
  price: decimalString,
  effectiveFrom: effectiveDate.optional(),
});
const snapshotSchema = z.object({
  version: z.string().min(1).max(120),
  effectiveFrom: effectiveDate,
  currency: z.literal('BYN'),
  items: z.array(rateSchema).max(10_000),
}).refine(({ items }) => new Set(items.map(({ id }) => id)).size === items.length);

type PublishedRate = z.infer<typeof rateSchema>;
export type RateSnapshot = z.infer<typeof snapshotSchema>;
type DatedRate = PublishedRate & { effectiveFrom: string };
const Calculation = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export interface EstimateLine {
  id: string;
  name: string;
  unit: Unit;
  quantity: number;
  partCount?: number;
  unitPrice: string | null;
  amount: string | null;
  note?: string;
  sku?: string;
  priceStatus?: 'published' | 'estimated' | 'missing';
  rate?: Omit<PublishedRate, 'id' | 'effectiveFrom'> & { effectiveFrom: string };
}

export interface Estimate {
  currency: 'BYN';
  total: string | null;
  subtotal: string;
  complete: boolean;
  partCount: number;
  boardAreaM2: number;
  edgeLengthM: number;
  groups: Array<{ id: GroupId; name: string; total: string | null; subtotal: string; items: EstimateLine[] }>;
  materialOptions: Material[];
  priceList: { version: string; effectiveFrom: string; currency: 'BYN' } | null;
}

interface Usage {
  id: string;
  name: string;
  unit: Unit;
  group: GroupId;
  quantity: Decimal;
  panels: Set<string>;
  issue?: string;
  note?: string;
  sku?: string;
  estimatedStock?: boolean;
  identifiedSheet?: boolean;
}

type AppearanceMaterial = Material & { baseMaterialId?: string };
type PurchaseMaterialLookup = (id: string) => Material | undefined;

function purchaseMaterials(scene: Scene, options: Material[]): PurchaseMaterialLookup {
  const visible = new Map<string, AppearanceMaterial>(scene.materials.map((material) => [material.id, material]));
  const originals = new Map<string, AppearanceMaterial>(options.map((material) => [material.id, material]));
  const resolved = new Map<string, Material>();
  return (id) => {
    const cached = resolved.get(id);
    if (cached) return cached;
    let material = visible.get(id);
    if (!material) return undefined;
    const seen = new Set([id]);
    while (material.baseMaterialId) {
      const baseId: string = material.baseMaterialId;
      if (seen.has(baseId)) throw modelError('MODEL_INVALID', 'В материалах сцены зациклена ссылка на исходный товар.');
      seen.add(baseId);
      const base: AppearanceMaterial | undefined = visible.get(baseId) ?? originals.get(baseId);
      if (!base) {
        // Appearance variants carry the stock unit and other physical properties of their base.
        material = { ...material, id: baseId, baseMaterialId: undefined };
        break;
      }
      material = base;
    }
    resolved.set(id, material);
    return material;
  };
}

interface FittingTally {
  group: FittingGroup;
  name: string;
  sku: string;
  ordered: number;
  placed: number;
  categories: Set<FittingGroup>;
}

function dimensions(panel: ScenePanel): [number, number] {
  if (panel.bend) {
    return [
      panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180,
      panel.max[1] - panel.min[1],
    ];
  }
  if (panel.frame) return [panel.frame.width, panel.frame.height];
  const [u, v] = axes[panel.plane];
  return [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v]];
}

function priceLine(usage: Usage, rate: DatedRate | undefined): EstimateLine {
  const measured = {
    id: usage.id, name: usage.name, unit: usage.unit, quantity: usage.quantity.toNumber(),
    partCount: usage.panels.size || undefined,
    sku: usage.sku,
  };
  if (usage.issue || !rate || usage.unit !== rate.unit) {
    const note = usage.issue ?? (rate ? 'В прайсе указана другая единица расхода.' : usage.estimatedStock
      ? [usage.note, 'Цена выбранного материала в опубликованном прайсе отсутствует.'].filter(Boolean).join(' ')
      : usage.note ?? 'Цена в опубликованном прайсе отсутствует.');
    return { ...measured, unitPrice: null, amount: null, note,
      ...(usage.estimatedStock || usage.identifiedSheet ? { priceStatus: 'missing' as const } : {}) };
  }
  const purchasePrice = new Calculation(rate.price);
  const unitPrice = purchasePrice.div(rate.purchaseUnitSize);
  const money = purchasePrice.times(usage.quantity).div(rate.purchaseUnitSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const { id: _id, ...snapshot } = rate;
  return {
    ...measured,
    unitPrice: unitPrice.toDecimalPlaces(6).toFixed(),
    amount: money.toFixed(2),
    rate: snapshot,
    note: usage.note,
    ...(usage.estimatedStock || usage.identifiedSheet ? { priceStatus: usage.estimatedStock ? 'estimated' as const : 'published' as const } : {}),
  };
}

function brandedDrawerUsage(scene: Scene, spec: WebSpec): Usage[] {
  const groups = new Map((scene.groups ?? []).map(group => [group.id, group]));
  const tally = new Map<string, { name: string; count: number }>();
  for (const motion of scene.motions ?? []) {
    if (motion.kind !== 'drawer') continue;
    const group = groups.get(motion.id), brand = group?.properties?.PERO_HARDWARE_BRAND;
    if (typeof brand !== 'string' || !brand.trim()) continue;
    const key = brand.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');
    if ((spec.fittings ?? []).some(line => line.group === 'hardware' &&
      (!line.moduleId || line.moduleId === group?.moduleId) &&
      line.name.toLocaleLowerCase('ru').replace(/\s+/gu, ' ').includes(key))) continue;
    const counted = tally.get(key);
    if (counted) counted.count++;
    else tally.set(key,{name:brand.trim(),count:1});
  }
  return [...tally].map(([key,{name,count}]) => ({
    id:'runner-series:'+key, name:'Комплект направляющих '+name,
    group:'hardware',unit:'шт',quantity:new Calculation(count),panels:new Set(),
    note:'По одному комплекту заданной серии на выдвижной ящик.',
    issue:'Артикул, монтажную длину, присадку и цену следует уточнить.',
  }));
}

function fittingsUsage(scene: Scene, spec: WebSpec): Usage[] {
  const tallies = new Map<string, FittingTally>();
  const moduleRows = fittingGroupsByModule(spec.fittings);
  function collect(sku: string, group: FittingGroup, name: string): FittingTally {
    let tally = tallies.get(sku);
    if (!tally) {
      tally = { name, sku, group, ordered: 0, placed: 0, categories: new Set() };
      tallies.set(sku, tally);
    }
    tally.categories.add(group);
    return tally;
  }
  for (const line of spec.fittings ?? []) {
    collect(line.sku, line.group, line.name).ordered += line.quantity;
  }
  for (const solid of scene.solids ?? []) {
    if (solid.sku && (solid.role === 'hardware' || solid.role === 'fastener')) {
      collect(solid.sku, solid.role, solid.name).placed++;
    }
  }

  const rows: Usage[] = [...tallies.values()].map((row) => {
    const { group, sku, name, ordered, placed, categories } = row;
    let note = ordered > 0
      ? 'Комплектование по перечню. Размещение в модели не задано.'
      : 'Расход по размещённым экземплярам артикула в модели.';
    const issues: string[] = [];
    if (categories.size > 1) issues.push(`Артикул ${sku} указан в разных группах.`);
    if (ordered > 0 && placed > 0) {
      if (ordered === placed) {
        note = `По перечню и модели по ${ordered} шт.`;
      } else {
        issues.push(`Артикул ${sku}: по перечню ${ordered} шт., в модели ${placed} шт.`);
      }
    }
    return {
      id: `fitting:${sku}`, name, group, sku, unit: 'шт',
      quantity: new Calculation(ordered || placed), panels: new Set(), note,
      issue: issues.length ? issues.join(' ') + ' Сверьте комплектование.' : undefined,
    };
  });
  let hingeDoors = 0;
  let runnerDrawers = 0;
  let joineryModules = 0;
  for (const module of spec.modules) {
    const schedule = confirmedFittingsSchedule(module.fittingsSchedule, moduleRows.get(module.id));
    if (!schedule?.runners) runnerDrawers += module.drawers;
    if (!schedule?.hinges) hingeDoors += module.doors;
    if (!schedule?.joinery) joineryModules++;
  }
  function awaiting(id: string, name: string, group: FittingGroup, count: number, issue: string) {
    if (count > 0) rows.push({ id, name, group, unit: 'шт', quantity: new Calculation(count), panels: new Set(), issue });
  }
  awaiting('runner-layout', 'Ящики под направляющие', 'hardware', runnerDrawers,
    'Подбор направляющих, артикулов и присадки предстоит выполнить.');
  awaiting('hinge-layout', 'Створки под петли', 'fastener', hingeDoors,
    'Тип петель и число на створку определяются схемой присадки.');
  awaiting('joinery-layout', 'Корпуса без схемы крепежа', 'fastener', joineryModules,
    'Артикулы и количество соединительного крепежа уточняются по схеме сборки.');
  return [...rows, ...brandedDrawerUsage(scene,spec)];
}

function unpricedSolids(scene: Scene, purchaseMaterial: PurchaseMaterialLookup): Usage[] {
  const solids = scene.solids ?? [];
  const rows = new Map<string, Usage>();
  const pricedGroups = new Set<string>();
  const assemblyKey = (solid: (typeof solids)[number]) => JSON.stringify([solid.moduleId, solid.groupId, solid.role]);
  for (const solid of solids) {
    if (solid.sku && solid.groupId && (solid.role === 'hardware' || solid.role === 'fastener')) {
      pricedGroups.add(assemblyKey(solid));
    }
  }
  for (const solid of solids) {
    if (solid.role === 'appliance-envelope') continue;
    const fitting = solid.role === 'hardware' || solid.role === 'fastener';
    if (fitting && (solid.sku || (solid.groupId && pricedGroups.has(assemblyKey(solid))))) continue;
    const proxy = fitting || solid.role === 'hardware_proxy';
    const material = purchaseMaterial(solid.materialId);
    const group = material?.stockForm==='turned-blank'?'edge':solid.role === 'fastener' ? 'fastener' : 'hardware';
    const materialId = material?.id ?? solid.materialId;
    const id = `unpriced-solid:${group}:${proxy ? 'reference' : 'made'}:${materialId}`;
    let row = rows.get(id);
    if (!row) {
      row = {
        id, group, name: `${material?.name ?? materialId} · ${proxy ? 'геометрия фурнитуры' : 'изготовляемые элементы'}`,
        unit: 'шт', quantity: new Calculation(0), panels: new Set(),
        issue: proxy
          ? 'Показано число тел в модели. Для закупки нужны подтверждённые артикулы и комплектность.'
          : 'Показано число тел в модели. Уточните технологию, заготовки и стоимость изготовления.',
      };
      rows.set(id, row);
    }
    row.quantity = row.quantity.plus(1);
  }
  return [...rows.values()];
}

export function estimateScene(scene: Scene, spec: WebSpec, rates?: RateSnapshot): Estimate {
  const materialOptionsForEstimate = [...materialOptions(), ...(spec.assemblies?.length ? finishOptions() : [])];
  const purchaseMaterial = purchaseMaterials(scene, materialOptionsForEstimate);
  const moduleYaw = new Map(spec.modules.map((module) => [module.id, module.yaw]));
  for (const run of spec.sharedRuns ?? []) {
    const yaw = moduleYaw.get(run.moduleIds[0]);
    if (yaw !== undefined) moduleYaw.set(run.id, yaw);
  }
  const usage = new Map<string, Usage>();
  let boardAreaM2 = new Calculation(0);
  let edgeLengthM = new Calculation(0);

  function add(group: GroupId, item: Pick<Material, 'id' | 'name' | 'product' | 'thicknessEstimate'>,
    unit: Unit, measured: Decimal | number, panelId?: string, issue?: string) {
    const key = `${group}:${item.id}`;
    let row = usage.get(key);
    if (!row) {
      row = { id: item.id, name: item.name, unit, group, quantity: new Calculation(0), panels: new Set(),
        ...(item.product && { sku: item.product.article, identifiedSheet: true }),
        ...(item.thicknessEstimate && { estimatedStock: true, note: 'Отделка и номинальная толщина подлежат подтверждению.' }) };
      usage.set(key, row);
    }
    row.quantity = row.quantity.plus(measured);
    if (panelId) row.panels.add(panelId);
    row.issue ??= issue;
  }

  for (const panel of scene.panels) {
    const material = purchaseMaterial(panel.materialId);
    if (!material) throw modelError('MODEL_INVALID', 'Неизвестный материал панели «' + panel.name + '».');
    const [u, v] = dimensions(panel);
    const [outer, ...cutouts] = panel.contours ?? [rectangle(u, v)];
    if (!outer?.length) throw modelError('MODEL_INVALID', 'Не задан контур панели «' + panel.name + '».');
    if (material.unit === 'м²') {
      const squareMm = cutouts.reduce((square, loop) => square - Math.abs(area(loop)), Math.abs(area(outer)));
      if (!Number.isFinite(squareMm) || squareMm <= 0) {
        throw modelError('MODEL_INVALID', 'Площадь панели «' + panel.name + '» после вырезов должна быть больше нуля.');
      }
      const squareM = new Calculation(squareMm).div(1_000_000);
      boardAreaM2 = boardAreaM2.plus(squareM);
      add('board', material, 'м²', squareM, panel.id);
    } else if(material.unit==='шт'){
      add('edge',material,'шт',1,panel.id);
    } else {
      const yaw = moduleYaw.get(panel.moduleId);
      const swap = material.stockForm==='linear-profile'?v>u:panel.frame ? false : yaw === undefined ? v > u : yaw === 90 || yaw === 270;
      const [length, width] = swap ? [v, u] : [u, v];
      const issue = material.stockWidth && width > material.stockWidth + 0.01
        ? `Ширина детали превышает ${material.stockWidth} мм. Уточните раскрой погонажа.`
        : undefined;
      add(panel.role === 'countertop' ? 'board' : 'edge', material, 'м', new Calculation(length).div(1_000), panel.id, issue);
    }
    const loops = [outer, ...cutouts];
    for (const edge of panel.edges) {
      const edgeMaterial = purchaseMaterial(edge.materialId);
      const segment = loops[edge.contourIndex ?? 0]?.[edge.segmentIndex];
      if (edgeMaterial?.kind !== 'edge' || !segment) {
        throw modelError('MODEL_INVALID', 'Проверьте кромку панели «' + panel.name + '».');
      }
      const lengthM = new Calculation(segmentLength(segment)).div(1_000);
      edgeLengthM = edgeLengthM.plus(lengthM);
      const stock = resolveEdgeMaterial(edgeMaterial.id, edge.thickness, scene.materials);
      add('edge', stock, 'м', lengthM, panel.id);
    }
  }

  const allUsage = [...usage.values(), ...fittingsUsage(scene, spec), ...unpricedSolids(scene, purchaseMaterial)];
  const pricesById = new Map<string, DatedRate>();
  const pricesBySku = new Map<string, DatedRate | null>();
  if (rates) {
    for (const published of rates.items) {
      const rate = { ...published, effectiveFrom: published.effectiveFrom ?? rates.effectiveFrom };
      pricesById.set(rate.id, rate);
      pricesBySku.set(rate.sku, pricesBySku.has(rate.sku) ? null : rate);
    }
  }
  const groups = GROUPS.map((group) => {
    const items = allUsage
      .filter((row) => row.group === group.id)
      .map((row) => {
        const rate = row.identifiedSheet
          // Catalogue decor codes can cover several physical thicknesses. Use the selected stock ID for the rate.
          ? pricesById.get(row.id) ?? pricesBySku.get(row.id)
          : row.sku
          ? pricesBySku.get(row.sku) ?? pricesById.get(row.sku)
          : pricesById.get(row.id) ?? pricesBySku.get(row.id);
        return priceLine(row, rate ?? undefined);
      });
    const subtotal = items.reduce((sum, item) => sum.plus(item.amount ?? '0'), new Calculation(0)).toFixed(2);
    return { ...group, items, subtotal, total: items.every((item) => item.amount !== null) ? subtotal : null };
  });
  const subtotal = groups.reduce((sum, group) => sum.plus(group.subtotal), new Calculation(0)).toFixed(2);
  const complete = groups.every((group) => group.total !== null);
  return {
    currency: 'BYN', complete, total: complete ? subtotal : null, subtotal,
    partCount: scene.panels.length + (scene.solids?.length ?? 0),
    boardAreaM2: boardAreaM2.toNumber(), edgeLengthM: edgeLengthM.toNumber(),
    groups,
    materialOptions: materialOptionsForEstimate,
    priceList: rates ? { version: rates.version, effectiveFrom: rates.effectiveFrom, currency: rates.currency } : null,
  };
}

const MAX_RATE_BYTES = 2 * 1024 * 1024;

export async function loadPublishedRates(env = process.env): Promise<RateSnapshot | undefined> {
  const address = env.BAZIS_WEB_RATES_URL?.trim();
  if (!address) return undefined;
  try {
    const url = new URL(address);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined;
    const token = env.BAZIS_WEB_RATES_TOKEN?.trim();
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.body) return undefined;
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RATE_BYTES) {
        await reader.cancel();
        return undefined;
      }
      parts.push(value);
    }
    const snapshot = snapshotSchema.safeParse(JSON.parse(Buffer.concat(parts, bytes).toString('utf8')));
    const now = Date.now();
    if (!snapshot.success || Date.parse(snapshot.data.effectiveFrom) > now) return undefined;
    const items = snapshot.data.items.filter((item) => !item.effectiveFrom || Date.parse(item.effectiveFrom) <= now);
    return { ...snapshot.data, items };
  } catch {
    // При недоступности прайса проект по-прежнему получает ведомость расхода.
    return undefined;
  }
}
