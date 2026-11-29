import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DecorCategory = 'wood' | 'plain' | 'stone' | 'concrete_metal' | 'other';
const categories: DecorCategory[] = ['wood', 'plain', 'stone', 'concrete_metal', 'other'];

export interface DecorLook {
  stepX: number;
  stepY: number;
  angleDeg: number;
  bright: number;
  color: string;
  mirror: number;
  shininess: number;
  transparency: number;
  stretch: boolean;
  offsetX: number;
  offsetY: number;
  useColor: boolean;
}

export interface DecorRecord {
  brand: string;
  code: string;
  name: string;
  category: DecorCategory;
  light: boolean;
  textureFile: string;
  thumbFile: string;
  look: DecorLook;
}

export interface DecorEntry extends DecorRecord {
  id: string;
}

export interface DecorImage {
  bytes: Buffer;
  /** Stable content fingerprint for ETag headers. */
  etag: string;
}

export interface DecorPageQuery {
  category?: string;
  brand?: string;
  q?: string;
  offset?: number;
  limit?: number;
}

export interface DecorPage {
  brands: string[];
  total: number;
  items: DecorEntry[];
}

export interface DecorCatalog {
  entries(): DecorEntry[];
  find(id: string): DecorEntry | undefined;
  page(query: DecorPageQuery): DecorPage;
  texture(id: string): DecorImage | undefined;
  thumb(id: string): DecorImage | undefined;
  texturePath(id: string): string | undefined;
}

const MAX_ID = 64;
const MAX_LIMIT = 120;
const DEFAULT_LIMIT = 60;

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

const translit: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'j', к: 'k',
  л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Identifier-safe slug: lowercase latin, digits and dashes. */
export function decorSlug(text: string): string {
  const lowered = text.toLowerCase();
  let out = '';
  for (const char of lowered) {
    if (translit[char] !== undefined) out += translit[char];
    else if (/[a-z0-9]/.test(char)) out += char;
    else out += '-';
  }
  out = out.replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return out || 'n';
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
}

function normalizeText(text: string): string {
  return text.replace(/ё/g, 'е').replace(/Ё/g, 'Е').toLowerCase();
}

function parseManifest(root: string): DecorRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw new Error(`Некорректный манифест декоров фасадов: ${(error as Error)?.message ?? error}`);
  }
  const decors = (raw as { decors?: unknown })?.decors;
  if (!Array.isArray(decors)) throw new Error('Некорректный манифест декоров фасадов.');
  const withinRoot = (relative: unknown, field: string) => {
    if (typeof relative !== 'string' || relative.split(/[\\/]/).includes('..')) {
      throw new Error(`Манифест декоров фасадов: путь ${field} вне каталога.`);
    }
    const full = resolve(root, relative);
    if (full !== root && !full.startsWith(root + sep)) {
      throw new Error(`Манифест декоров фасадов: путь ${field} вне каталога.`);
    }
    return relative;
  };
  return decors.map((item, index) => {
    const fail = (reason: string): never => {
      throw new Error(`Манифест декоров фасадов, запись ${index + 1}: ${reason}.`);
    };
    const record = item as Record<string, unknown>;
    for (const field of ['brand', 'code', 'name'] as const) {
      const value = record[field];
      if (typeof value !== 'string' || !value.trim() || value.length > 200) fail(`некорректное поле ${field}`);
    }
    if (!categories.includes(record.category as DecorCategory)) fail('неизвестная категория');
    const lookRaw = record.look;
    if (!lookRaw || typeof lookRaw !== 'object') fail('отсутствуют параметры вида');
    const look = lookRaw as Record<string, unknown>;
    for (const field of ['stepX', 'stepY', 'angleDeg', 'bright', 'mirror', 'shininess', 'transparency', 'offsetX', 'offsetY'] as const) {
      if (!Number.isFinite(finiteNumber(look[field]))) fail(`некорректный параметр вида ${field}`);
    }
    if (finiteNumber(look.stepX) <= 0 || finiteNumber(look.stepY) <= 0) fail('некорректный шаг текстуры');
    for (const field of ['stretch', 'useColor'] as const) {
      if (typeof look[field] !== 'boolean') fail(`некорректный параметр вида ${field}`);
    }
    if (typeof record.color === 'string' && record.color && !/^#[0-9a-fA-F]{6}$/.test(record.color)) {
      fail('некорректный цвет');
    }
    return {
      brand: record.brand as string,
      code: record.code as string,
      name: record.name as string,
      category: record.category as DecorCategory,
      light: record.light === true,
      textureFile: withinRoot(record.textureFile, 'textureFile'),
      thumbFile: withinRoot(record.thumbFile, 'thumbFile'),
      look: {
        stepX: finiteNumber(look.stepX), stepY: finiteNumber(look.stepY),
        angleDeg: finiteNumber(look.angleDeg), bright: finiteNumber(look.bright),
        color: typeof look.color === 'string' ? look.color : '#d9d6cf',
        mirror: finiteNumber(look.mirror), shininess: finiteNumber(look.shininess),
        transparency: finiteNumber(look.transparency), stretch: look.stretch as boolean,
        offsetX: finiteNumber(look.offsetX), offsetY: finiteNumber(look.offsetY),
        useColor: look.useColor as boolean,
      },
    };
  });
}

function readImage(root: string, relative: string | undefined): DecorImage | undefined {
  if (!relative) return undefined;
  try {
    const bytes = readFileSync(resolve(root, relative));
    return bytes.length ? { bytes, etag: sha256(bytes).slice(0, 20) } : undefined;
  } catch {
    return undefined;
  }
}

/** Catalog of facade decors from assets/facades/manifest.json; an absent manifest means an empty catalog. */
export function createDecorCatalog(root: string): DecorCatalog {
  const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const records = parseManifest(root)
    .sort((a, b) => byText(a.brand, b.brand) || byText(a.code, b.code) || byText(a.name, b.name));
  const used = new Map<string, string>();
  const entries: DecorEntry[] = records.map(record => {
    const base = ('facade-' + decorSlug(record.brand) + '-' + decorSlug(record.code)).slice(0, MAX_ID - 7);
    let id = base;
    const signature = `${record.brand}|${record.code}|${record.name}`;
    if (used.has(id) && used.get(id) !== signature) {
      id = `${base.slice(0, MAX_ID - 7)}-${sha256(Buffer.from(signature)).slice(0, 6)}`;
    }
    used.set(id, signature);
    return { ...record, id };
  });
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const brands = [...new Set(records.map(({ brand }) => brand))].sort(byText);
  return {
    entries: () => [...entries],
    find: id => byId.get(id),
    page(query) {
      const wanted = query.category?.split(',').map(part => part.trim()).filter(Boolean) ?? [];
      const needle = query.q ? normalizeText(query.q.trim()) : '';
      const filtered = entries.filter(entry => {
        if (wanted.length && !wanted.includes(entry.category)) return false;
        if (query.brand && entry.brand !== query.brand) return false;
        if (needle && !normalizeText(`${entry.name} ${entry.code}`).includes(needle)) return false;
        return true;
      });
      const offset = Math.max(0, Math.floor(query.offset ?? 0));
      const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? DEFAULT_LIMIT)));
      return { brands, total: filtered.length, items: filtered.slice(offset, offset + limit) };
    },
    texture: id => readImage(root, byId.get(id)?.textureFile),
    thumb: id => readImage(root, byId.get(id)?.thumbFile),
    texturePath: id => {
      const entry = byId.get(id);
      return entry ? resolve(root, entry.textureFile) : undefined;
    },
  };
}

let defaultCatalog: { root: string; catalog: DecorCatalog } | undefined;

export function defaultDecorCatalog(): DecorCatalog {
  const configured = process.env.PERO_FACADE_DIR?.trim();
  const root = configured || fileURLToPath(new URL('../assets/facades', import.meta.url));
  if (defaultCatalog?.root !== root) defaultCatalog = { root, catalog: createDecorCatalog(root) };
  return defaultCatalog.catalog;
}

/** Texture parameters of a decor for Material.texture and GLB projection, in millimetres. */
export function decorTextureParams(entry: DecorEntry): {
  image: string; rotationDeg: number; scaleMm: number; scaleMmY: number;
  color: string; roughness: number; metallic: number;
} {
  const { look } = entry;
  return {
    image: entry.id,
    rotationDeg: ((look.angleDeg % 360) + 360) % 360,
    scaleMm: look.stepX,
    scaleMmY: look.stepY,
    color: look.color,
    roughness: Math.min(1, Math.max(0.05, 1 - look.shininess / 100)),
    metallic: look.mirror > 0 ? 1 : 0,
  };
}
