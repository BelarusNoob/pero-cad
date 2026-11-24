/* База параметрического крепежа: парсер официального формата БАЗИС
 * (Fasteners.config / Fasteners_Boyard.config — XML, публикуется
 * производителями через файловый архив bazissoft.ru).
 *
 * Формат: <Fasteners><Group Class Name><Fastener>
 *   — для стяжек/шкантов: d1,d2,h (сверло Ø d2, глубина h, зенковка d1)
 *     + D,H,Y,D1,H1,A1,D2,H2,x2 (двухпанельные: гнездо D2×H2, дюбель D1×H1,
 *       межосевое Y, вылет штока x2)
 *   — для полкодержателей/уголков: Plane1/Plane2 со списком отверстий
 *     <Fastener><x><y><d><h> — координаты сверления в плоскости пласти.
 *
 * ТЗ 8.4: сервер шлёт базу одним b64-blob в команде fastenerDB ДО первой
 * петли; агент раздаёт её нативному NewParamFastenerDB().LoadFromFile().
 */

export interface FastenerHole {
  x: number;
  y: number;
  d: number; // диаметр сверления, мм
  h: number; // глубина, мм
}

export interface FastenerPosition {
  /** Точное имя из базы (префикс для поиска агентом). */
  name: string;
  group: string;
  /** Однопанельный крепёж (конфирмат/шуруп/шкант/полкодержатель): сверло/глубина. */
  d1?: number; // зенковка (диаметр шляпки)
  d?: number; // диаметр сверления
  d2?: number; // диаметр сверления (вариант имени)
  h?: number; // глубина
  h1?: number; // глубина в первую панель (шкант)
  h2?: number; // глубина во вторую панель (шкант)
  y?: number; // смещение оси от пласти/межосевое
  /** Двухпанельный (стяжка): гнездо эксцентрика D2×H2, дюбель D1×H1, межосевое Y. */
  D?: number;
  H?: number;
  Y?: number;
  D1?: number;
  H1?: number;
  A1?: number;
  D2?: number;
  H2?: number;
  x2?: number;
  /** Отверстия в плоскостях (уголки). */
  plane1?: FastenerHole[];
  plane2?: FastenerHole[];
}

export interface FastenerDB {
  source: string;
  positions: FastenerPosition[];
}

/** Разбор XML формата БАЗИС (UTF-8, допустим BOM). */
export function parseFastenersXml(xml: string, source = 'imported'): FastenerDB {
  const text = xml.replace(/^\uFEFF/, '');
  const out: FastenerPosition[] = [];
  const groupRe = /<Group[^>]*Class="[^"]*"[^>]*Name="([^"]*)">([\s\S]*?)<\/Group>/g;
  let g: RegExpExecArray | null;
  while ((g = groupRe.exec(text)) !== null) {
    const group = g[1];
    const fre = /<Fastener>([\s\S]*?)<\/Fastener>/g;
    let f: RegExpExecArray | null;
    while ((f = fre.exec(g[2])) !== null) {
      const body = f[1];
      const name = tag(body, 'Name');
      if (!name) continue;
      const pos: FastenerPosition = { name, group };
      for (const k of ['d1', 'd', 'd2', 'h', 'h1', 'h2', 'y', 'D', 'H', 'Y', 'D1', 'H1', 'A1', 'D2', 'H2', 'x2'] as const) {
        const v = num(body, k);
        if (v !== undefined) pos[k] = v;
      }
      pos.plane1 = planeHoles(body, 'Plane1');
      pos.plane2 = planeHoles(body, 'Plane2');
      out.push(pos);
    }
  }
  return { source, positions: out };
}

function tag(body: string, name: string): string | undefined {
  const m = body.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return m ? m[1] : undefined;
}

function num(body: string, name: string): number | undefined {
  const t = tag(body, name);
  if (t === undefined || t === '') return undefined;
  const v = Number(t.replace(',', '.'));
  return Number.isFinite(v) ? v : undefined;
}

function planeHoles(body: string, plane: 'Plane1' | 'Plane2'): FastenerHole[] | undefined {
  const m = body.match(new RegExp(`<${plane}[^>]*>([\\s\\S]*?)</${plane}>`));
  if (!m) return undefined;
  const holes: FastenerHole[] = [];
  const hre = /<Fastener>([\s\S]*?)<\/Fastener>/g;
  let h: RegExpExecArray | null;
  while ((h = hre.exec(m[1])) !== null) {
    const x = num(h[1], 'x'), y = num(h[1], 'y'), d = num(h[1], 'd'), dep = num(h[1], 'h');
    if (x !== undefined && y !== undefined && d !== undefined && dep !== undefined && (d > 0 || x > 0)) {
      holes.push({ x, y, d, h: dep });
    }
  }
  return holes.length ? holes : undefined;
}

/** Поиск позиции по префиксу имени (в конце базы бывает артикул/\r). */
export function findFastener(db: FastenerDB, prefix: string): FastenerPosition | null {
  const p = prefix.trim();
  return db.positions.find((x) => x.name.indexOf(p) === 0) ?? null;
}

/* -- База, раздаваемая заданиями (ТЗ 8.4) ------------------------------ */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BundledFastenerDb {
  id: string;
  /** Содержимое файла базы в base64 — уходит командой fastenerDB. */
  b64: string;
  db: FastenerDB;
  sourcePath: string;
}

let cache: BundledFastenerDb | null | undefined;

/**
 * База крепежа для заданий: файл из FASTENER_DB_PATH, иначе официальный
 * BOYARD из дистрибутива (packages/catalogs/data/fasteners-boyard.config,
 * публичный архив Базис-Центр). null — когда файла нет: крепёж не эмитится,
 * никаких молчаливых заглушек.
 */
export function bundledFastenerDb(env: { FASTENER_DB_PATH?: string } = {}): BundledFastenerDb | null {
  if (cache !== undefined) return cache;
  try {
    const file = env.FASTENER_DB_PATH || join(
      dirname(fileURLToPath(import.meta.url)), '../data/fasteners-boyard.config');
    const xml = readFileSync(file, 'utf8');
    const db = parseFastenersXml(xml, 'boyard-official');
    cache = {
      id: 'boyard-r1',
      b64: Buffer.from(xml.replace(/^\uFEFF/, ''), 'utf8').toString('base64'),
      db,
      sourcePath: file,
    };
    return cache;
  } catch {
    cache = null;
    return null;
  }
}

/** Соглашения о размещении (имена позиций официальной базы BOYARD). */
export const FASTENER_POSITIONS = {
  /** Конфирмат корпуса: сверло Ø4, зенковка Ø7, гнездо 52 (Евровинт 6х50). */
  confirmat: 'Евровинт 6х50',
  /** Полкодержатель: гнездо Ø5×9 в боковине (Полкодержатель D5 никель). */
  shelfPin: 'Полкодержатель D5',
} as const;
