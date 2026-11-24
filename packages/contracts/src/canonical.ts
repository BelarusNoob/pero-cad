/* Канонический хеш: SHA-256 по каноническому JSON.
 * ТЗ (раздел «Уточнения контрактов», п.3):
 *  - рекурсивная сортировка ключей;
 *  - порядок массивов сохраняется (кроме явно нормализованных списков);
 *  - числа геометрии квантуются в десятые доли мм (умножение на 10, округление);
 *  - −0 → 0; NaN/Infinity запрещены; повторяющиеся ключи запрещены.
 */

import { createHash } from 'node:crypto';

const GEOM_KEYS = new Set<string>() as Set<string> | 'auto-detected' extends never ? never : Set<string>;
void GEOM_KEYS;

export type CanonicalOptions = {
  /** Ключи, значения которых квантуются как геометрия (в десятые мм). */
  quantizeKeys?: string[];
  /** Нормализация: сортировать массив объектов по указанному ключу. */
  sortArraysBy?: Record<string, string>;
  projectionVersion?: number;
};

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Квантование геометрического числа: десятые доли мм, −0 → 0. */
export function quantizeTenth(value: number): number {
  if (!Number.isFinite(value)) throw new TypeError('NaN/Infinity запрещены в канонической форме');
  const q = Math.round(value * 10) / 10;
  return q === 0 ? 0 : q;
}

/** Каноническое значение: сортировка ключей, квантование, нормализация. */
function canonicalValue(v: unknown, opts: CanonicalOptions, keyPath: string): unknown {
  if (v === null) return null;
  if (Array.isArray(v)) {
    const arr = v.map((x) => canonicalValue(x, opts, `${keyPath}[]`));
    const sortKey = opts.sortArraysBy?.[keyPath];
    if (sortKey) {
      arr.sort((a, b) => {
        const ka = (a as Record<string, unknown>)[sortKey];
        const kb = (b as Record<string, unknown>)[sortKey];
        return String(ka) < String(kb) ? -1 : String(ka) > String(kb) ? 1 : 0;
      });
    }
    return arr;
  }
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const k of Object.keys(v).sort()) {
      if (seen.has(k)) throw new TypeError(`повторяющийся ключ ${k} запрещён`);
      seen.add(k);
      const child = (v as Record<string, unknown>)[k];
      out[k] = opts.quantizeKeys?.includes(`${keyPath}.${k}`.replace(/^\./, ''))
        ? quantizeTenth(child as number)
        : canonicalValue(child, opts, keyPath ? `${keyPath}.${k}` : k);
    }
    return out;
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError('NaN/Infinity запрещены в канонической форме');
    return v === 0 ? 0 : v;
  }
  return v;
}

/** Каноническая строка JSON: без insignificant whitespace, ключи отсортированы. */
export function canonicalJson(value: unknown, opts: CanonicalOptions = {}): string {
  return JSON.stringify(canonicalValue(value, opts, ''));
}

/** SHA-256 по каноническому JSON. */
export function canonicalHash(value: unknown, opts: CanonicalOptions = {}): string {
  return createHash('sha256').update(canonicalJson(value, opts), 'utf8').digest('hex');
}

/** payloadHash v6: хеш ВСЕГО job кроме самого поля payloadHash. */
export function payloadHashV6(job: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(job)) {
    if (k === 'payloadHash') continue;
    copy[k] = job[k];
  }
  return canonicalHash(copy, { sortArraysBy: {} });
}
