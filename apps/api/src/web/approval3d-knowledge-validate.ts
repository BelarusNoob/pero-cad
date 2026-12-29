import { codes } from './approval3d-knowledge-codes.js';
import type { KnowledgeCard, KnowledgeMode } from './approval3d-knowledge-types.js';

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Недопустимый индекс');
}

function record(value: unknown): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
}

function list(value: unknown, min: number, max = min): asserts value is unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max);
}

function integer(value: unknown, max = 1_000_000, min = 0): asserts value is number {
  check(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max);
}

function indices(value: unknown, count: number, start = 0): asserts value is unknown[] {
  list(value, start, start + count);
  let previous = -1;
  for (let i = start; i < value.length; i++) {
    const index = value[i];
    integer(index, count - 1, previous + 1);
    previous = index;
  }
}

function checkFraction(literal: string) {
  // Учитываем цифры от первой до последней ненулевой в мантиссе.
  if (literal.length > 15) {
    let digits = 0;
    for (const char of literal) {
      if (char === 'e' || char === 'E') break;
      if (char === '.' || (digits === 0 && char === '0')) continue;
      digits++;
      if (char !== '0') check(digits <= 15);
    }
  }
  check(!Number.isInteger(Number(literal)));
}

// JSON.parse сворачивает дубли. В допустимом дереве объекты есть только в корне
// и в карточках. Число разделителей ключей должно совпасть с числом их полей.
function countFields(text: string) {
  const suffix = /(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)/y;
  let fields = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case '"':
        while (++i < text.length && text[i] !== '"') {
          if (text[i] === '\\') i++;
        }
        break;
      case '.': case 'e': case 'E': {
        // Целые в файле записаны без точки и экспоненты. Иначе JSON.parse
        // может округлить дробь до допустимого кода или слишком малое число до нуля.
        let start = i;
        while (text[start - 1] >= '0' && text[start - 1] <= '9') start--;
        if (start === i) break; // Последняя буква true или false.
        suffix.lastIndex = i;
        check(suffix.test(text));
        checkFraction(text.slice(start, suffix.lastIndex));
        i = suffix.lastIndex - 1;
        break;
      }
      case ':': fields++; break;
      case '{': case '[': check(++depth <= 32); break;
      case '}': case ']': depth--; break;
    }
  }
  return fields;
}

function links(value: unknown) {
  list(value, 1, 128);
  let previous = '';
  for (const row of value) {
    list(row, 1, 3);
    check(row.length !== 2);
    for (const part of row) check(typeof part === 'string' && /^[a-f0-9]{20}$/.test(part));
    const key = row.join('');
    check(previous < key);
    previous = key;
  }
}

function measure(value: unknown, min = -1e6, max = 1e6): asserts value is number {
  check(typeof value === 'number' && value >= min && value <= max);
}

function vector(row: unknown[], start: number, min = -1e6) {
  for (let i = start; i < start + 3; i++) measure(row[i], min);
}

function vec(value: unknown, min = -1e6): asserts value is [number, number, number] {
  list(value, 3);
  vector(value, 0, min);
}

function panel(row: unknown, extra: boolean) {
  list(row, extra ? 8 : 10);
  integer(row[0], codes.role.length - 1);
  integer(row[1], codes.stock.length - 1);
  integer(row[2], 15);
  measure(row[3], 0);
  if (extra) check(row[4] === null);
  else integer(row[4]);
  integer(row[5]);
  if (row[6] !== null || !extra) vec(row[6]);
  vec(row[7], 0);
  if (!extra) {
    measure(row[8], 0);
    measure(row[9], 0);
  }
}

function fittings(rows: unknown[], panels: number) {
  let axes = 0, placed = 0, single = 0, multiple = 0;
  for (const row of rows) {
    list(row, 3, 11);
    check(row.length === 3 || row.length === 4 || row.length === 11);
    const [flags, fit, holes] = row;
    integer(flags, 63);
    check(flags % 4 !== 3);
    integer(fit, 2 ** codes.fit.length - 1);
    list(holes, 0, 128);
    if (row.length > 3) integer(row[3]);
    if (row.length === 11) {
      vector(row, 4);
      let normSquared = 0;
      for (let i = 7; i <= 10; i++) {
        const v = row[i];
        measure(v, -1.001, 1.001);
        normSquared += v * v;
      }
      check(Math.abs(Math.sqrt(normSquared) - 1) < 0.00001);
    }
    axes += holes.length;
    for (const axis of holes) {
      list(axis, 3, 64);
      measure(axis[0], 0.0001);
      measure(axis[1], 0.0001);
      integer(axis[2], 511);
      check([0, 1, 2, 255].includes(axis[2] % 256));
      if (axis.length === 3) continue;
      check(axis.length >= 7 && (flags & 4) !== 0);
      const [, , , x, y, z, direction] = axis;
      measure(x);
      measure(y);
      measure(z);
      if (Array.isArray(direction)) {
        vec(direction);
        const length = Math.hypot(x - direction[0], y - direction[1], z - direction[2]);
        check(Math.abs(length - axis[1]) < 0.003);
      } else {
        integer(direction, 3, -3);
        check(direction !== 0);
      }
      indices(axis, panels, 7);
      placed++;
      if (axis.length === 8) single++;
      if (axis.length > 8) multiple++;
    }
  }
  return { axes, placed, single, multiple };
}

function motion(row: unknown, own: number, fits: number) {
  list(row, 8);
  integer(row[0], 15);
  if (row[0] & 2) {
    vec(row[1]);
    vec(row[2]);
  } else check(row[1] === null && row[2] === null);
  for (let i = 3; i <= 5; i++) if (row[i] !== null) measure(row[i]);
  indices(row[6], own);
  indices(row[7], fits);
}

function geometry({ n, p, f, m, d }: Record<string, unknown>, extra: boolean) {
  list(n, 12);
  for (let i = 2; i < n.length; i++) {
    if (extra && ((i >= 3 && i <= 6) || (i >= 8 && i <= 10))) check(n[i] === null);
    else integer(n[i], 10000);
  }
  const [total, own] = n;
  integer(total, 10000);
  integer(own, total);
  if (p !== undefined) list(p, 1, 512);
  if (f !== undefined) list(f, 1, 5000);
  if (m !== undefined) list(m, 1, 128);
  const panels = p ?? [], fits = f ?? [], motions = m ?? [];
  check(own <= panels.length && n[2] === fits.length && (extra || n[11] === motions.length));
  for (const row of panels) panel(row, extra);
  const { axes, placed, single, multiple } = fittings(fits, panels.length);
  check(n[7] === axes);
  if (!extra) check(n[8] === placed && n[9] === single && n[10] === multiple);
  for (const row of motions) motion(row, own, fits.length);

  if (d !== undefined) {
    list(d, 17);
    integer(d[0], 4);
    check(own >= 5 && ((d[1] === 0 && d[2] === 2) || (d[1] === 2 && d[2] === 0)));
    for (let i = 3; i < d.length; i++) if (i < 15 || d[i] !== null) measure(d[i]);
  }
}

const objectTypes = new Set([999, 1001, 1004, 1005, 2001, 2002, 2003, 2004,
  3000, 3001, 4001, 4002, 4004, 6000, 7004, 8100, 10000]);

function inventory(value: unknown) {
  list(value, 0, 64);
  for (const pair of value) {
    list(pair, 2);
    integer(pair[0], 10000);
    check(objectTypes.has(pair[0]));
    integer(pair[1], 100_000, 1);
  }
}

const settings = new Set<string>(codes.templateEnums);

function template(tree: unknown, depth = 0) {
  check(depth <= 6);
  list(tree, 0, 256);
  for (const pair of tree) {
    list(pair, 2);
    const [key, value] = pair;
    integer(key, codes.templates.length - 1);
    if (Array.isArray(value)) template(value, depth + 1);
    else if (typeof value === 'string') check(settings.has(value));
    else if (typeof value !== 'boolean') measure(value, -1e9, 1e9);
  }
}

const allowed = new Set(['id', 's', 'h', 'r', 'z', 'l', 'n', 'b', 'd', 'p', 'f', 'm', 'x', 't']);
const hintMax = 2 ** codes.hint.length - 1;

function validateCard(card: Record<string, unknown>, mode: KnowledgeMode):
  asserts card is Record<string, unknown> & KnowledgeCard {
  const { id, s, h, r, z, l } = card;
  check(typeof id === 'string' && /^[a-f0-9]{24}$/.test(id));
  integer(r, 32767);
  list(s, 6);
  const [bucket, format, scope, evidence, family, profiles] = s;
  integer(bucket, 2);
  integer(format, codes.format.length - 1);
  integer(scope, codes.scope.length - 1);
  integer(evidence, codes.evidence.length - 1);
  integer(family, codes.family.length - 1);
  indices(profiles, codes.profile.length);
  list(h, 4);
  integer(h[0], hintMax);
  integer(h[1], hintMax);
  integer(h[2], 2 ** codes.folder.length - 1);
  integer(h[3], 2 ** codes.flag.length - 1);

  if (mode === 'pilot') {
    check(z === undefined && l === undefined && bucket === 0 && format === 0 && scope < 3);
  } else {
    list(z, 2);
    integer(z[0], 100_000, 1);
    integer(z[1], z[0], 1);
    if (l !== undefined) {
      check(bucket === 0);
      links(l);
    }
  }
  const { b, t, x } = card;
  if (bucket === 2) {
    check(scope === 5 && evidence === 5 && profiles.length === 0 && Object.keys(card).length === 6);
    list(t, 3);
    const [kind, count, tree] = t;
    if (format === 4) {
      check((kind === 'StandartBox' || kind === 'BoardBox' || kind === 'SysBox') && count === null);
    } else {
      check(format === 5);
      integer(kind, 5, 1);
      integer(count, 256);
    }
    template(tree);
    return;
  }
  check(t === undefined);
  if (b !== undefined) {
    list(b, 4);
    integer(b[0], 3, 1);
    check(b[0] !== 3 || format === 1);
    vector(b, 1, 0);
  }
  if (format === 1) {
    check(bucket === 0 && scope === 3 && evidence === 4 && profiles.length === 0);
    check(b?.[0] === 3 && l !== undefined && Object.keys(card).length === 7);
    return;
  }
  check(profiles.length > 0);
  if (bucket === 1) {
    check((format === 0 && scope === 0) || ((format === 2 || format === 3) && scope === 4));
    check(evidence === 2 || evidence === 3);
    inventory(x);
  } else check(x === undefined && scope < 3 && format === 0 && evidence <= 2);
  geometry(card, bucket === 1);
}

export function validateCards(text: string, mode: KnowledgeMode): readonly KnowledgeCard[] {
  const fields = countFields(text);
  const root: unknown = JSON.parse(text);
  record(root);
  check(Object.keys(root).length === 2 && root.version === 1);
  list(root.cards, 1, 6500);
  const cards: KnowledgeCard[] = [];
  const seen = new Set<string>();
  let total = 2;
  for (const card of root.cards) {
    record(card);
    const keys = Object.keys(card);
    check(keys.every(key => allowed.has(key)));
    total += keys.length;
    validateCard(card, mode);
    check(!seen.has(card.id));
    seen.add(card.id);
    cards.push(card);
  }
  check(total === fields);
  return cards;
}
