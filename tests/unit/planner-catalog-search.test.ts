import { describe, expect, it } from 'vitest';
import { catalogFilters, filterCatalog, interiorSearchRows, templateDefaultsWithinFilters,
  templateSearchRows } from '../../apps/web/src/planner-catalog-search.js';
import type { InteriorCatalogEntry } from '../../packages/web-model/src/interior-catalog-types.js';
import type { PlannerTemplate } from '../../packages/web-model/src/planner-catalog-types.js';

const dimensions = (widthMm: number, heightMm: number, depthMm: number) => ({ widthMm, heightMm, depthMm });
const imported = (id: string, name: string, category: string, aliases: string[], width: number, height: number, depth: number): InteriorCatalogEntry => ({
  id, version: 'sh3f-1.9.3', kind: 'object', name, category, aliases, dimensions: dimensions(width, height, depth), sha256: '0'.repeat(64),
  credit: { author: 'Автор', license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', sourceUrl: 'https://example.test/asset' },
});

const seating = imported('wood-chair', 'Стул с ёлочкой', 'Living room', ['Wood Chair', 'Café'], 415, 735, 490);
const table = imported('table-short', 'Стол', 'Kitchen', ['Dining table'], 720, 690, 590);
const tall = imported('table-tall', 'Барный стол', 'Kitchen', ['Bar table'], 780, 1100, 620);
const sink: PlannerTemplate = { id: 'sink-base', version: 1, name: 'Тумба под мойку', group: 'lower', defaults: dimensions(600, 900, 600),
  min: dimensions(450, 700, 500), max: dimensions(1100, 1050, 730) };
const shelf: PlannerTemplate = { id: 'wall-door', version: 1, name: 'Шкаф навесной', group: 'upper', defaults: dimensions(600, 720, 320),
  min: dimensions(400, 400, 250), max: dimensions(900, 1100, 350) };

describe('Поиск и размеры каталога конструктора', () => {
  it('сочетает русский текст, варианты ё и е, латинские синонимы и регистр', () => {
    const rows = interiorSearchRows([seating, table]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'Елочкой CHAIR' }).items).toEqual([seating]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'cafe' }).items).toEqual([seating]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'DINING,table' }).items).toEqual([table]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'wood стол' }).items).toEqual([]);
  });

  it('находит параметрические блоки по назначению и пересечению доступных размеров', () => {
    const filters = catalogFilters();
    filters.query = 'раковина sink';
    filters.sizes.widthMm = { min: '720', max: '780' };
    filters.sizes.heightMm = { min: '840', max: '920' };
    filters.sizes.depthMm = { min: '650', max: '680' };
    const rows = templateSearchRows([sink, shelf]);
    expect(filterCatalog(rows, filters).items).toEqual([sink]);
    filters.sizes.depthMm = { min: '800', max: '' };
    expect(filterCatalog(rows, filters).items).toEqual([]);
  });

  it('проверяет все шесть границ готовых моделей включительно и сохраняет счётчики переключаемых групп', () => {
    const filters = catalogFilters();
    filters.sizes = { widthMm: { min: '415', max: '720' }, heightMm: { min: '690', max: '1000' }, depthMm: { min: '490', max: '590' } };
    filters.group = 'Kitchen';
    const result = filterCatalog(interiorSearchRows([seating, table, tall]), filters);
    expect(result.items).toEqual([table]);
    expect(result.total).toBe(2);
    expect(result.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'Kitchen', count: 1 }), expect.objectContaining({ id: 'Living room', count: 1 }),
    ]));
  });

  it('принимает десятичную запятую и обозначает некорректный диапазон без выдачи устаревших результатов', () => {
    const items = interiorSearchRows([table, tall]);
    const filters = catalogFilters();
    filters.sizes.widthMm = { min: '720,01', max: '' };
    expect(filterCatalog(items, filters).items).toEqual([tall]);
    filters.sizes.widthMm.max = '700';
    const reversed = filterCatalog(items, filters);
    expect(reversed.items).toEqual([]);
    expect(reversed.invalidAxes).toContain('widthMm');
    filters.sizes.widthMm = { min: '1e2', max: '' };
    expect(filterCatalog(items, filters).invalidAxes).toContain('widthMm');
  });

  it('сохраняет штатные размеры шаблона и подбирает стартовые значения в выбранном диапазоне', () => {
    expect(templateDefaultsWithinFilters(sink, catalogFilters())).toEqual(sink.defaults);
    const filters = catalogFilters();
    filters.sizes = { widthMm: { min: '720', max: '' }, heightMm: { min: '', max: '830' }, depthMm: { min: '', max: '1000' } };
    expect(templateDefaultsWithinFilters(sink, filters)).toEqual(dimensions(720, 830, 600));
    expect(sink.defaults).toEqual(dimensions(600, 900, 600));
  });

  it('показывает новые группы, поставляемые синонимы и диапазоны с прежними кухонными блоками', () => {
    const newTemplates = [
      { ...sink, id: 'wardrobe-mirror', group: 'wardrobes', name: 'Шкаф с зеркальной дверью', aliases: ['Clothing closet', 'платяной'] },
      { ...sink, id: 'chest-five', group: 'dressers', name: 'Комод', aliases: ['dressing chest'] },
      { ...shelf, id: 'shelves-grid', group: 'shelves', name: 'Стеллаж' },
      { ...sink, id: 'hall-open-shoes', group: 'hallway', name: 'Обувница', aliases: ['shoe cabinet'] },
    ] satisfies PlannerTemplate[];
    const rows = templateSearchRows([sink, ...newTemplates]);
    const initial = filterCatalog(rows, catalogFilters());
    expect(initial.groups.map(group => [group.id, group.label])).toEqual([
      ['lower', 'Нижние блоки'], ['wardrobes', 'Шкафы'], ['dressers', 'Комоды и тумбы'],
      ['shelves', 'Стеллажи и полки'], ['hallway', 'Прихожие'],
    ]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'платяной CLOSET' }).items).toEqual([newTemplates[0]]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'Стеллаж', group: 'shelves' }).items).toEqual([newTemplates[2]]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'раковина' }).items).toEqual([sink]);
  });

  it('дополняет синонимы старого блока из каталога, сохраняя прежний поиск', () => {
    const updated = { ...sink, aliases: ['напольная тумба'] };
    const rows = templateSearchRows([updated]);
    expect(filterCatalog(rows, { ...catalogFilters(), query: 'НАПОЛЬНАЯ раковина' }).items).toEqual([updated]);
  });
});
