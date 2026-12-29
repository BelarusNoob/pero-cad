import { createHash } from 'node:crypto';
import { isMakerCard, type MakerCard } from '../../../../scripts/approval3d/knowledge-maker.js';

export const makerMaxBytes = 64 * 1024 ** 2;
const maxItems = 25000;

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error();
}

// Ни ключи, ни допустимые строки не содержат двоеточий и запятых.
// До JSON.parse ограничиваем глубину и число элементов даже у повреждённого файла.
function countFields(text: string) {
  let fields = 0, depth = 0, commas = 0;
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case '"':
        while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
        break;
      case '{': case '[': ensure(++depth <= 4); break;
      case '}': case ']': depth--; break;
      case ':': ensure(++fields <= 2 + maxItems * 22); break;
      case ',': ensure(++commas <= 1 + maxItems * 24); break;
    }
  }
  return fields;
}

function readNumber(key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== 'number') return value;
  const literal = context?.source ?? '';
  const measurement = key === 'travel' || key === 'angle';
  ensure(measurement ? /^\d{1,5}(?:\.\d{1,3})?$/u.test(literal) : /^\d{1,5}$/u.test(literal));
  return value;
}

export function parseMakerIndex(bytes: Buffer, sha256: string): readonly MakerCard[] {
  try {
    ensure(bytes.length <= makerMaxBytes && createHash('sha256').update(bytes).digest('hex') === sha256);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const fields = countFields(text);
    const root: unknown = JSON.parse(text, readNumber);
    ensure(root && typeof root === 'object' && 'version' in root && root.version === 1
      && 'items' in root && Object.keys(root).length === 2);
    const items: unknown = root.items;
    ensure(Array.isArray(items) && items.length > 0 && items.length <= maxItems);
    const cards: MakerCard[] = [];
    const seen = new Set<string>();
    let total = 2;
    for (const item of items) {
      ensure(isMakerCard(item) && !seen.has(item.id));
      seen.add(item.id);
      total += Object.keys(item).length;
      for (const nested of [item.variants, item.motion]) {
        if (!nested) continue;
        total += Object.keys(nested).length;
        Object.freeze(nested);
      }
      Object.freeze(item.limits);
      cards.push(Object.freeze(item));
    }
    // При повторе ключа JSON.parse оставит одно поле, а разделителей было больше.
    ensure(fields === total);
    return Object.freeze(cards);
  } catch {
    throw new Error('Сведения о фурнитуре недоступны.');
  }
}
