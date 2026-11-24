import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { area, line, rectangle } from '../src/contours.js';
import { estimateScene, loadPublishedRates, type RateSnapshot } from '../src/estimate.js';
import { compileScene } from '../src/scene.js';
import { applySceneEdits } from '../src/scene-edits.js';
import { materialOptions, webSpecSchema, type Scene, type ScenePanel, type Segment, type Vec2 } from '../src/spec.js';

const date = '2026-01-15';
const plainSpec = webSpecSchema.parse({ version: 1, name: 'Контроль расхода' });
const prices: RateSnapshot = {
  version: 'control-1', effectiveFrom: date, currency: 'BYN',
  items: [
    { id: 'board-oak', sku: 'BOARD-TEST', unit: 'м²', purchaseUnitSize: '4.00', purchaseUnitName: 'лист', price: '100.00' },
    { id: 'edge-oak', sku: 'EDGE-TEST', unit: 'м', purchaseUnitSize: '10', purchaseUnitName: 'рулон', price: '5.20' },
  ],
};

function scene(panels: ScenePanel[]): Scene {
  return {
    units: 'mm', name: plainSpec.name, modules: [],
    panels, materials: materialOptions(), bounds: { min: [0, 0, 0], max: [1000, 1000, 1000] },
  };
}

function panel(overrides: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id: 'panel-1', moduleId: 'panel-module', name: 'Панель для проверки', plane: 'xy',
    min: [0, 0, 0], max: [1000, 500, 16], materialId: 'board-oak', role: 'loose',
    edges: [], holes: [],
    ...overrides,
  };
}

function cutout(u: number, v: number, width: number, height: number): Segment[] {
  const vertices: Vec2[] = [[u, v], [u + width, v], [u + width, v + height], [u, v + height]];
  return vertices.map((start, index) => line(start, vertices[(index + 1) % vertices.length]));
}

const edge = (contourIndex: number, segmentIndex: number) => ({
  contourIndex, segmentIndex, materialId: 'edge-oak', thickness: 1, width: 19,
});

describe('ведомость расхода и опубликованный прайс', () => {
  it('вычитает вырез, складывает только заказанные сегменты кромки и фиксирует цены закупочных единиц', () => {
    const model = scene([panel({
      contours: [rectangle(1000, 500), cutout(150, 150, 100, 100)],
      edges: [edge(0, 0), edge(1, 1)],
    })]);
    const estimate = estimateScene(model, plainSpec, prices);
    expect(estimate.boardAreaM2).toBe(0.49);
    expect(estimate.edgeLengthM).toBe(1.1);
    expect(estimate.groups[0].items[0]).toMatchObject({
      partCount: 1, unit: 'м²', unitPrice: '25', amount: '12.25',
      rate: { sku: 'BOARD-TEST', price: '100.00', purchaseUnitSize: '4.00', purchaseUnitName: 'лист', effectiveFrom: date },
    });
    expect(estimate.groups[1].items[0]).toMatchObject({ partCount: 1, quantity: 1.1, unitPrice: '0.52', amount: '0.57' });
    expect(estimate).toMatchObject({ complete: true, total: '12.82', subtotal: '12.82',
      priceList: { version: prices.version, effectiveFrom: date, currency: 'BYN' } });
  });

  it('оставляет одну закупочную строку и тот же итог при смене вида одной из плит', () => {
    const model = scene([
      panel({ id: 'board-original', edges: [edge(0, 0)] }),
      panel({ id: 'board-styled', min: [1000, 0, 0], max: [2000, 500, 16], edges: [edge(0, 0)] }),
    ]);
    const edited = applySceneEdits(model, [{
      action: 'setAppearance', target: { kind: 'part', id: 'board-styled' },
      color: '#816440', texture: { image: 'oak-veneer', rotationDeg: 90 },
    }]);
    expect(edited.panels[1].materialId).not.toBe('board-oak');
    const estimate = estimateScene(edited, plainSpec, prices);
    expect(estimate).toEqual(estimateScene(model, plainSpec, prices));
    expect(estimate.groups[0].items).toMatchObject([{
      id: 'board-oak', unit: 'м²', quantity: 1, partCount: 2, amount: '25.00', rate: { sku: 'BOARD-TEST' },
    }]);
    expect(estimate.total).toBe('26.04');
  });

  it('берёт погонную единицу и цену исходной столешницы при отсутствии её строки в сцене', () => {
    const physical = materialOptions().find(({ id }) => id === 'worktop-stone')!;
    const styled = { ...physical, id: 'appearance-stone', baseMaterialId: physical.id, unit: 'м²' as const };
    const model = scene([panel({
      role: 'countertop', plane: 'xz', max: [1200, 38, 600], materialId: styled.id,
    })]);
    model.materials = [styled];
    const result = estimateScene(model, plainSpec, {
      ...prices,
      items: [{ id: physical.id, sku: 'TOP-TEST', unit: 'м', purchaseUnitSize: '3', price: '180' }],
    });
    expect(result.boardAreaM2).toBe(0);
    expect(result.groups[0].items).toMatchObject([{
      id: physical.id, unit: 'м', quantity: 1.2, amount: '72.00', rate: { sku: 'TOP-TEST' },
    }]);
    expect(result.total).toBe('72.00');
  });

  it('измеряет длину дуги кромки и площадь округлого контура', () => {
    const points: Vec2[] = [[200, 100], [100, 200], [0, 100], [100, 0]];
    const circle: Segment[] = points.map((start, index) => ({
      type: 'arc', start, end: points[(index + 1) % 4], center: [100, 100], clockwise: false,
    }));
    const result = estimateScene(scene([panel({ max: [200, 200, 16], contours: [circle], edges: [edge(0, 0)] })]), plainSpec);
    expect(result.boardAreaM2).toBeCloseTo(Math.PI / 100, 10);
    expect(result.edgeLengthM).toBeCloseTo(Math.PI / 20, 10);
    expect(result).toMatchObject({ total: null, subtotal: '0.00', complete: false, priceList: null });
  });

  it('измеряет гиб по развёртке с вырезом и по выбранной кромке развёртки', () => {
    const developedLength = 300 * Math.PI / 2;
    const bend = {
      center: [0, 0] as Vec2, outerRadius: 300, thickness: 16, startDegrees: 0, arcDegrees: 90,
    };
    const contours = [rectangle(developedLength, 200), cutout(50, 60, 100, 50)];
    const bent = { ...panel({ max: [300, 200, 300], contours, edges: [edge(0, 0)] }), bend };
    const result = estimateScene(scene([bent]), plainSpec);
    expect(result.boardAreaM2).toBeCloseTo((Math.abs(area(contours[0])) - 5000) / 1e6, 10);
    expect(result.edgeLengthM).toBeCloseTo(developedLength / 1000, 10);
    const noCutout = estimateScene(scene([{ ...bent, contours: undefined }]), plainSpec);
    expect(noCutout.boardAreaM2).toBeCloseTo(developedLength * 200 / 1e6, 10);
  });

  it('учитывает поворот столешницы и маркирует позиции крепежа без схемы', () => {
    const spec = webSpecSchema.parse({
      version: 1, name: plainSpec.name,
      modules: [{ id: 'm1', name: 'Тумба', width: 400, height: 770, depth: 585, yaw: 90, doors: 2, drawers: 1 }],
    });
    const countertop = panel({ moduleId: 'm1', materialId: 'worktop-stone', role: 'countertop',
      plane: 'xz', max: [600, 38, 400] });
    const result = estimateScene(scene([countertop]), spec, {
      ...prices, items: [...prices.items, { id: 'worktop-stone', sku: 'TOP-TEST', unit: 'м', purchaseUnitSize: '3', price: '180' }],
    });
    expect(result.boardAreaM2).toBe(0);
    expect(result.edgeLengthM).toBe(0);
    expect(result.groups[0].items[0]).toMatchObject({ unit: 'м', quantity: 0.4, amount: '24.00' });
    expect(result.groups[2].items[0]).toMatchObject({ id: 'runner-layout', quantity: 1, amount: null });
    expect(result.groups[3].items).toMatchObject([
      { id: 'hinge-layout', quantity: 2, amount: null }, { id: 'joinery-layout', quantity: 1, amount: null },
    ]);
    expect(result).toMatchObject({ complete: false, total: null, subtotal: '24.00' });
  });

  it('считает полную сумму для тумбы со створкой и ящиком при согласованном перечне комплектующих', () => {
    const spec = webSpecSchema.parse({
      version: 1, name: 'Тумба с полным перечнем',
      modules: [{
        id: 'm1', name: 'Тумба', width: 600, height: 900, depth: 450, doors: 1, drawers: 1,
        fittingsSchedule: { joinery: true, hinges: true, runners: true },
      }],
      fittings: [
        { id: 'runners', sku: 'RUNNER-TEST', name: 'Комплект направляющих', group: 'hardware', moduleId: 'm1', quantity: 1 },
        { id: 'hinges', sku: 'HINGE-TEST', name: 'Петля', group: 'fastener', moduleId: 'm1', quantity: 2 },
        { id: 'screws-a', sku: 'SCREW-TEST', name: 'Винт корпусной', group: 'fastener', moduleId: 'm1', quantity: 4 },
        { id: 'screws-b', sku: 'SCREW-TEST', name: 'Винт корпусной', group: 'fastener', moduleId: 'm1', quantity: 4 },
      ],
    });
    const rates: RateSnapshot = {
      ...prices,
      items: [
        ...prices.items,
        { id: 'back-hdf', sku: 'BACK-TEST', unit: 'м²', purchaseUnitSize: '4', price: '42.00' },
        { id: 'front-sage', sku: 'FRONT-TEST', unit: 'м²', purchaseUnitSize: '4', price: '240.00' },
        { id: 'RUNNER-TEST', sku: 'RUNNER-TEST-BOX', unit: 'шт', purchaseUnitSize: '2', price: '30.00' },
        { id: 'internal-hinge', sku: 'HINGE-TEST', unit: 'шт', purchaseUnitSize: '1', price: '5.00' },
        { id: 'internal-screw', sku: 'SCREW-TEST', unit: 'шт', purchaseUnitSize: '100', price: '15.00' },
      ],
    };
    const model = compileScene(spec);
    const result = estimateScene(model, spec, rates);
    expect(result).toMatchObject({ complete: true, currency: 'BYN' });
    expect(result.total).toBe(result.subtotal);
    expect(result.groups[2]).toMatchObject({ total: '15.00', items: [{ sku: 'RUNNER-TEST', quantity: 1, amount: '15.00' }] });
    expect(result.groups[3]).toMatchObject({
      total: '11.20',
      items: [
        { sku: 'HINGE-TEST', quantity: 2, amount: '10.00' },
        { sku: 'SCREW-TEST', quantity: 8, amount: '1.20' },
      ],
    });
    expect(result.groups[2].items[0].note).toContain('Размещение в модели не задано');
  });

  it('сверяет количество по перечню и по моделям с SKU без двойного счёта', () => {
    const spec = webSpecSchema.parse({
      version: 1, name: 'Сверка', fittings: [{
        id: 'hinges', sku: 'HINGE-TEST', name: 'Петля', group: 'fastener', quantity: 2,
      }],
    });
    const rates: RateSnapshot = {
      ...prices,
      items: [...prices.items, { id: 'internal-hinge', sku: 'HINGE-TEST', unit: 'шт', purchaseUnitSize: '1', price: '5.00' }],
    };
    function solid(id: string, groupId: string, sku?: string): NonNullable<Scene['solids']>[number] {
      return {
        id, groupId, moduleId: 'panel-module', name: 'Тело петли', role: 'fastener', sku, materialId: 'board-oak',
        min: [0, 0, 0], max: [10, 10, 10], frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
        geometry: { kind: 'revolution', height: 10, bottomRadius: 5, topRadius: 5 },
      };
    }
    const model = scene([panel()]);
    model.solids = [
      solid('hinge-1', 'group-1', 'HINGE-TEST'),
      solid('hinge-extra-body', 'group-1'),
      solid('hinge-2', 'group-2', 'HINGE-TEST'),
    ];
    const matched = estimateScene(model, spec, rates);
    expect(matched.groups[3].items).toMatchObject([{ quantity: 2, amount: '10.00', note: 'По перечню и модели по 2 шт.' }]);
    expect(matched.complete).toBe(true);
    const onlyPlaced = estimateScene(model, plainSpec, rates);
    expect(onlyPlaced.groups[3].items).toMatchObject([{ quantity: 2, amount: '10.00' }]);
    model.solids.pop();
    const mismatch = estimateScene(model, spec, rates);
    expect(mismatch).toMatchObject({ complete: false, total: null });
    expect(mismatch.groups[3].items).toMatchObject([{
      sku: 'HINGE-TEST', quantity: 2, amount: null,
      note: expect.stringContaining('по перечню 2 шт., в модели 1 шт.'),
    }]);
  });

  it('отмечает неоценённые изготовляемые тела даже при известных ценах всех панелей', () => {
    const model = scene([panel()]);
    model.solids = [{
      id: 'custom-base', moduleId: 'panel-module', name: 'Литое основание', role: 'structural', materialId: 'cast-base',
      min: [0, 0, 0], max: [300, 50, 300], frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
      geometry: { kind: 'revolution', height: 50, bottomRadius: 150, topRadius: 150 },
    }];
    model.materials.push({ id: 'cast-base', name: 'Литьё', color: '#666666', unit: 'м²', kind: 'board', thickness: 50 });
    const result = estimateScene(model, plainSpec, prices);
    expect(result).toMatchObject({ partCount: 2, complete: false, total: null, subtotal: '12.50' });
    expect(result.groups[2].items).toMatchObject([{ name: 'Литьё · изготовляемые элементы', quantity: 1, amount: null }]);
  });

  it('запрашивает прайс только на чтение и пропускает дублирующие и будущие версии', async () => {
    let payload: unknown = prices;
    const requests: Array<{ method?: string; auth?: string }> = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, auth: request.headers.authorization });
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Контрольный сервер не запустился.');
      const env = { BAZIS_WEB_RATES_URL: `http://127.0.0.1:${address.port}/published`, BAZIS_WEB_RATES_TOKEN: 'control-token' };
      expect(await loadPublishedRates(env)).toEqual(prices);
      payload = { ...prices, effectiveFrom: '2999-01-01' };
      expect(await loadPublishedRates(env)).toBeUndefined();
      payload = { ...prices, items: [prices.items[0], prices.items[0]] };
      expect(await loadPublishedRates(env)).toBeUndefined();
      expect(requests).toEqual(Array.from({ length: 3 }, () => ({ method: 'GET', auth: 'Bearer control-token' })));
    } finally {
      await new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
    }
  });
});
