const kinds = [
  'runner', 'concealed', 'hinge', 'lift', 'gas', 'handle', 'support', 'lock', 'hanger', 'shelfHolder',
  'basket', 'hook', 'connector', 'push', 'damper', 'dishRack', 'stabilizer', 'fold', 'slide',
] as const;
const roles = ['drawer', 'pair', 'assembly', 'component'] as const;
const limits = ['mountingUnverified', 'partial', 'motionUnconfirmed'] as const;

export type MakerBrand = 'BOYARD' | 'HETTICH';
export type MakerKind = typeof kinds[number];
export type MakerRole = typeof roles[number];
export type MakerLimit = typeof limits[number];
export type MakerMotion =
  | { kind: 'extension'; travel: number; scope: 'drawer' | 'pair' }
  | { kind: 'rotation'; angle: number; scope: 'cup' };

type DrawerVariant = { heightCode: 84 | 86 | 118 | 135 | 167 | 199; inner: boolean; plus: boolean; sync: boolean };
type OtherVariant = { plateHeight: 0 | 2 | 4 } | { noPlate: true } | { side: 'left' | 'right' } | { closed: true };
export type MakerVariants = DrawerVariant | OtherVariant;

export type MakerSummary = {
  brand: MakerBrand;
  kind: MakerKind;
  role: MakerRole;
  sourceClass: 'table' | 'marked' | 'group';
  code?: string;
  nominal?: number;
  meshes: number;
  axisDefinitions: number;
  motion?: MakerMotion;
  limits: MakerLimit[];
  variants?: MakerVariants;
};

export type MakerCard = Omit<MakerSummary, 'variants'> & {
  id: string;
  format: 'fr3d' | 'f3d';
  profile: '23.15' | '25.17' | '11.14';
  variants?: (DrawerVariant & { guideLevel: 0 | 1 | 2 }) | OtherVariant;
};

export type MakerQuery = {
  version: 1;
  brand?: MakerBrand;
  kind?: MakerKind;
  role?: MakerRole;
  code?: string;
  nominal?: number;
  limit?: number;
};

export type MakerReport = {
  version: 1;
  releaseAllowed: false;
  total: number;
  matched: number;
  items: MakerSummary[];
};

type Fields = Record<string, unknown>;

function fields(value: unknown, required: string[], optional: string[] = []): value is Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null)
    && required.every(key => Object.hasOwn(value, key))
    && Reflect.ownKeys(value).every(key => typeof key === 'string'
      && (required.includes(key) || (optional.includes(key) && Reflect.get(value, key) !== undefined)));
}

function integer(value: unknown, max: number, min = 0): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function isMakerCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9./_-]{0,39}$/u.test(value)
    && /\d/u.test(value) && !/\.(?!\d)|\/\/|\/\.|\/$/u.test(value);
}

function variant(value: unknown, kind: unknown, role: unknown, internal: boolean) {
  if (kind === 'runner' && role === 'drawer') {
    const required = ['heightCode', 'inner', 'plus', 'sync'];
    if (internal) required.push('guideLevel');
    return fields(value, required) && [84, 86, 118, 135, 167, 199].some(h => h === value.heightCode)
      && typeof value.inner === 'boolean' && typeof value.plus === 'boolean' && typeof value.sync === 'boolean'
      && (!internal || integer(value.guideLevel, 2));
  }
  if (kind === 'hinge' && role === 'assembly')
    return (fields(value, ['plateHeight']) && [0, 2, 4].some(h => h === value.plateHeight))
      || (fields(value, ['noPlate']) && value.noPlate === true);
  if (kind === 'lock' || kind === 'hanger')
    return fields(value, ['side']) && (value.side === 'left' || value.side === 'right');
  return kind === 'hook' && fields(value, ['closed']) && value.closed === true;
}

function measured(value: unknown, max: number) {
  return typeof value === 'number' && value > 0 && value <= max
    && Number(value.toFixed(3)) === value;
}

function motion(value: unknown, kind: unknown, role: unknown) {
  if (kind === 'hinge')
    return fields(value, ['kind', 'scope', 'angle']) && value.kind === 'rotation'
      && value.scope === 'cup' && measured(value.angle, 360);
  return (kind === 'concealed' || kind === 'runner') && fields(value, ['kind', 'scope', 'travel'])
    && value.kind === 'extension' && value.scope === role && measured(value.travel, 12000);
}

const common = ['brand', 'kind', 'role', 'sourceClass', 'meshes', 'axisDefinitions', 'limits'];
const optional = ['code', 'nominal', 'variants', 'motion'];

const concealedNominals = [250, 280, 300, 320, 350, 380, 400, 420, 450, 480, 500, 520, 550, 580, 600, 650, 700, 750];

function validHettich(item: Fields) {
  const { kind, role, sourceClass, code, nominal, motion } = item;
  if (kind === 'hinge') {
    if (motion !== undefined && (!fields(motion, ['kind', 'scope', 'angle'])
      || ![95, 105, 110, 165].some(angle => angle === motion.angle))) return false;
    return role === 'component'
      ? sourceClass === 'marked' && typeof code === 'string' && /^\d{7}$/u.test(code)
      : role === 'assembly' && sourceClass === 'group';
  }
  if (sourceClass !== 'group' || motion !== undefined) return false;
  if (kind === 'concealed') return concealedNominals.some(length => length === nominal);
  return (kind === 'fold' || kind === 'slide') && role === 'assembly';
}

function validItem(item: Fields, internal: boolean) {
  const { brand, kind, role, sourceClass, code, nominal, meshes, axisDefinitions, limits: flags } = item;
  if (!kinds.some(k => k === kind) || !roles.some(r => r === role)
    || !integer(meshes, 5000) || !integer(axisDefinitions, 10000)) return false;
  if (!Array.isArray(flags) || flags.length > 3 || Object.keys(flags).length !== flags.length
    || new Set(flags).size !== flags.length
    || !flags.every(flag => limits.includes(flag)) || !flags.includes('mountingUnverified')
    || flags.includes('motionUnconfirmed') !== (item.motion === undefined)) return false;
  if (sourceClass === 'group' ? code !== undefined
    : (sourceClass !== 'table' && sourceClass !== 'marked') || !isMakerCode(code)) return false;
  if ((kind === 'runner' || kind === 'concealed') !== (role === 'drawer' || role === 'pair')) return false;
  if (nominal !== undefined && (!integer(nominal, 12000, 1) || (role !== 'drawer' && role !== 'pair'))) return false;
  if (item.motion !== undefined && !motion(item.motion, kind, role)) return false;
  if (item.variants !== undefined && !variant(item.variants, kind, role, internal)) return false;
  if (brand === 'HETTICH')
    return meshes > 0 && axisDefinitions > 0 && flags.includes('partial')
      && item.variants === undefined && validHettich(item);
  return brand === 'BOYARD' && kind !== 'fold' && kind !== 'slide';
}

export function isMakerSummary(value: unknown): value is MakerSummary {
  return fields(value, common, optional) && validItem(value, false);
}

export function toMakerSummary(card: MakerCard): MakerSummary {
  const { id, format, profile, variants, ...summary } = card;
  if (!variants) return summary;
  if (!('guideLevel' in variants)) return { ...summary, variants };
  const { guideLevel, ...visible } = variants;
  return { ...summary, variants: visible };
}

export function isMakerQuery(value: unknown): value is MakerQuery {
  if (!fields(value, ['version'], ['brand', 'kind', 'role', 'code', 'nominal', 'limit']) || value.version !== 1)
    return false;
  const { brand, kind, role, code, nominal, limit } = value;
  return (limit === undefined || (Object.keys(value).length > 2 && integer(limit, 6, 1)))
    && (brand === undefined || brand === 'BOYARD' || brand === 'HETTICH')
    && (kind === undefined || kinds.some(k => k === kind))
    && (role === undefined || roles.some(r => r === role))
    && (code === undefined || isMakerCode(code))
    && (nominal === undefined || integer(nominal, 12000, 1));
}

export function isMakerReport(value: unknown): value is MakerReport {
  if (!fields(value, ['version', 'releaseAllowed', 'total', 'matched', 'items'])) return false;
  const { version, releaseAllowed, total, matched, items } = value;
  return version === 1 && releaseAllowed === false && integer(total, 25000, 1) && integer(matched, total)
    && Array.isArray(items) && items.length <= Math.min(6, matched)
    && Object.keys(items).length === items.length
    && (items.length === 0) === (matched === 0) && items.every(isMakerSummary);
}

export function isMakerCard(value: unknown): value is MakerCard {
  if (!fields(value, [...common, 'id', 'format', 'profile'], optional)
    || typeof value.id !== 'string' || !validItem(value, true)) return false;
  const { brand, id, format, profile, kind } = value;
  if (brand === 'HETTICH')
    return /^H\d{5}$/u.test(id) && format === 'fr3d'
      && profile === (kind === 'concealed' || kind === 'slide' ? '11.14' : '23.15');
  return /^B\d{5}$/u.test(id) && (format === 'fr3d' || format === 'f3d')
    && (profile === '23.15' || profile === '25.17');
}
