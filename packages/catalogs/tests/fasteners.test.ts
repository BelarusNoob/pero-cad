/* Тесты парсера официальной базы крепежа BOYARD (формат XML БАЗИС). */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFastenersXml, findFastener } from '../src/fasteners.js';

const ROOT = join(fileURLToPath(import.meta.url), '../..');
const xml = readFileSync(join(ROOT, 'data/fasteners-boyard.config'), 'utf8');

describe('База крепежа BOYARD (официальный XML БАЗИС)', () => {
  const db = parseFastenersXml(xml, 'boyard-official');

  it('13 групп, все позиции распарсены с именами', () => {
    const groups = new Set(db.positions.map((p) => p.group));
    expect(groups.size).toBe(13);
    expect(groups).toContain('Евровинты');
    expect(groups).toContain('Стяжки');
    expect(groups).toContain('Полкодержатели');
    expect(groups).toContain('Шканты');
    expect(db.positions.length).toBeGreaterThanOrEqual(50);
  });

  it('Конфирмат: Евровинт 6х50 — сверло 4, зенковка 7, глубина 52', () => {
    const pos = findFastener(db, 'Евровинт 6х50');
    expect(pos).toBeTruthy();
    // Сверловка Ø4 мм, зенковка под шляпку Ø7, гнездо 52 мм.
    expect(pos!.d2).toBe(4);
    expect(pos!.d1).toBe(7);
    expect(pos!.h).toBe(52);
  });

  it('Минификс: эксцентриковая стяжка D15 — гнездо 15×12, дюбель 5×12, межосевое 8', () => {
    const pos = findFastener(db, 'Стяжка эксцентриковая D=15');
    expect(pos).toBeTruthy();
    expect(pos!.D2).toBe(15);
    expect(pos!.H2).toBe(12);
    expect(pos!.D1).toBe(5);
    expect(pos!.H1).toBe(12);
    expect(pos!.Y).toBe(8);
    expect(pos!.x2).toBe(34); // вылет штока от торца для плиты 16
  });

  it('Полкодержатель D5: сверло Ø5, глубина 9, ось полки +2.5 от пласти', () => {
    const pos = findFastener(db, 'Полкодержатель D5');
    expect(pos).toBeTruthy();
    // Однопанельный: d=5 (Ø5), h=9, смещение оси 2.5 мм.
    expect(pos!.d).toBe(5);
    expect(pos!.h).toBe(9);
    expect(pos!.y).toBe(2.5);
  });

  it('Шкант 8х30: d=8, глубина 30 (12+24 в панели)', () => {
    const pos = findFastener(db, 'Шкант 8х30');
    expect(pos).toBeTruthy();
    expect(pos!.d).toBe(8);
    expect(pos!.h).toBe(30);
    expect(pos!.h1).toBe(12);
    expect(pos!.h2).toBe(24);
  });

  it('поиск по префиксу находит позицию; несуществующий — null, а не undefined', () => {
    expect(findFastener(db, 'Евровинт 7х50')).toBeTruthy();
    expect(findFastener(db, 'Нет такого')).toBeNull();
  });

  it('XML без BOM парсится так же', () => {
    const noBom = xml.replace(/^\uFEFF/, '');
    expect(parseFastenersXml(noBom).positions.length).toBe(db.positions.length);
  });
});
