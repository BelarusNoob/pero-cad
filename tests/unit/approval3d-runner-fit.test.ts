import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { importApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { changeDrawerBoxes } from '../../apps/api/src/web/approval3d-drawer-box.js';
import { evaluateRunnerFit, measureRunnerFit } from '../../apps/api/src/web/approval3d-runner-fit.js';
import type { RunnerTemplate } from '../../apps/api/src/web/approval3d-runner-types.js';

const sample: RunnerTemplate = {
  maker: 'Пример', article: 'Пробный', nominalMm: 360, physicalDepthMm: 379,
  box: { bottom: 'insetRear', depthMm: 340, travelMm: 310, wallMm: 15, bottomMm: 14, gapMm: 9, riseMm: 12 },
  supportThicknessMm: [17, 18], facadeThicknessMm: 18, facadeOffsetZMm: 2, clipAdjustmentZMm: 2,
  baseOffsetYMm: 19, meshMinY: -15, meshMaxY: 41.75, meshMinZ: -363, reservedAboveWallMm: 1,
  minWidthExclusiveMm: 228.5,
};
const recipe = {
  kind: 'case', name: 'Проверка', size: [800, 510, 420], top: 'none',
  bands: [{ columns: [{ type: 'drawers', count: 2 }, { type: 'drawers' }] }],
};
const target = () => importApprovalRecipe({ ...recipe, drawerBox: sample.box }).scene;

describe('Предварительная проверка пары направляющих во всех проёмах', () => {
  it('сначала пересчитывает пробные короба, затем узнаёт совпадающие замеры, не меняя оригинал', () => {
    const source = importApprovalRecipe(recipe);
    const original = structuredClone(source);
    const longer = {
      ...sample, nominalMm: 420, physicalDepthMm: 433, meshMinZ: -421,
      box: { ...sample.box, depthMm: 408, travelMm: 351 },
    };
    const { count, items: [short, long] } = evaluateRunnerFit(source, [sample, longer]);
    assert.deepEqual(source, original);
    assert.equal(count, 3);
    assert.deepEqual(short, {
      maker: sample.maker, article: sample.article, nominalMm: 360, physicalDepthMm: 379, box: sample.box,
      status: 'change', issues: [], measured: 3, minimumGap: { depthMm: 396, widthMm: 373, wallHeightMm: 180 },
    });
    assert.equal(long.status, 'blocked');
    assert.match(long.issues[0], /Ящик 1.*396.*433/u);
    const next = changeDrawerBoxes(source, { drawerBox: short.box });
    assert.deepEqual(evaluateRunnerFit(next, [sample]).items, [{ ...short, status: 'fits' }]);
    const { measurements, issues } = measureRunnerFit(next.scene, sample);
    assert.deepEqual(issues, []);
    assert.deepEqual(measurements[0].origin, [18, 37, 400]);
    assert.equal(measurements[0].rightSupportId, measurements[2].leftSupportId);
    assert.equal(measurements[0].proposedClipOffsetZMm, 2);
    assert.equal(measurements[1].workingTopMm, 492);
  });

  it('отделяет створку и ручки от двух ящиков, принимает проставку в прямом столе', () => {
    const mixed = importApprovalRecipe({
      ...recipe, size: [940, 510, 500], handle: 'knob',
      bands: [{ columns: [{ type: 'left' }, { type: 'drawers', count: 2, frame: true }] }],
    });
    const result = evaluateRunnerFit(mixed, [sample]);
    assert.equal(result.count, 2);
    assert.equal(result.items[0].status, 'change');
    const desk = importApprovalRecipe({
      ...recipe, kind: 'desk', size: [1350, 770, 565], top: 'flush',
      desk: { pedestal: 'both', pedestalHeight: 690, pedestalWidth: 350 },
      bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
    });
    const item = evaluateRunnerFit(desk, [sample]).items[0];
    assert.equal(item.measured, 6);
    assert.equal(item.status, 'change');
  });

  it('указывает номера из просмотра с учётом двери и перестановки движений, без произвольных подписей', () => {
    const source = importApprovalRecipe({
      ...recipe, size: [740, 510, 420],
      bands: [{ columns: [{ type: 'left' }, { type: 'drawers', count: 2, weight: 0.45 }] }],
    });
    const { count, items: [item] } = evaluateRunnerFit(source, [sample]);
    assert.equal(count, 2);
    assert.equal(item.status, 'blocked');
    assert.deepEqual(item.issues.map(issue => issue.split('.')[0]), ['Ящик 2', 'Ящик 3']);
    const { scene } = changeDrawerBoxes(source, { drawerBox: sample.box });
    scene.motions.reverse();
    assert.deepEqual(measureRunnerFit(scene, sample).issues.map(issue => issue.split('.')[0]), ['Ящик 3', 'Ящик 2']);
    scene.motions[0].name = 'Ящик 7. Чужой текст';
    const [fallback] = measureRunnerFit(scene, sample).issues;
    assert.match(fallback, /^Ящик 1\. /u);
    assert.doesNotMatch(fallback, /Чужой текст/u);
  });

  it('отказывает только конфликтующему с контрольным размером варианту и не раскрывает подпись', () => {
    const part = 'unit.b1.s1.r1.left';
    const control = {
      id: 'depth', source: 'confirmed', axis: 'z', label: 'Личная подпись',
      from: { part, edge: 'min' }, to: { part, edge: 'max' }, mm: 340,
    };
    const other = { ...sample, box: { ...sample.box, depthMm: 350 } };
    for (const travelMm of [305, 310]) {
      const source = importApprovalRecipe({
        ...recipe, drawerBox: { ...sample.box, travelMm }, controlDimensions: [control],
      });
      const { items: [blocked, valid] } = evaluateRunnerFit(source, [other, sample]);
      assert.equal(blocked.status, 'blocked');
      assert.match(blocked.issues[0], /контрольн/iu);
      assert.doesNotMatch(blocked.issues.join(' '), /Личная подпись/u);
      assert.equal(valid.status, travelMm === 310 ? 'fits' : 'change');
    }
    const original = importApprovalRecipe(recipe);
    const invalid = { ...original, recipe: original.recipe, spec: { ...original.spec, controlDimensions: [control] } };
    assert.throws(() => evaluateRunnerFit(invalid, [other]), /контрольн/iu);
  });

  it('оставляет заданную высоту, отклоняет низкую стенку и не подменяет высоту автоматической', () => {
    for (const heightMm of [41.75, 41.74]) {
      const drawerBox = { ...sample.box, travelMm: 316, heightMm };
      const source = importApprovalRecipe({ ...recipe, drawerBox });
      const item = evaluateRunnerFit(source, [sample]).items[0];
      assert.equal(item.box.heightMm, heightMm);
      assert.equal(item.status, heightMm === 41.75 ? 'change' : 'blocked');
      if (item.status === 'blocked') assert.match(item.issues[0], /Ящик 1.*41,74.*41,75/u);
    }
  });

  it('проверяет фактическую высоту нестандартного короба и сохраняет низкий замер при отказе', () => {
    const source = importApprovalRecipe({ ...recipe, drawerBox: { ...sample.box, heightMm: 113 } });
    assert.deepEqual(measureRunnerFit(source.scene, sample).issues, []);
    const changed = { ...sample, box: { ...sample.box, heightMm: 114 } };
    assert.match(measureRunnerFit(source.scene, changed).issues[0], /высота/iu);
    const overlay = importApprovalRecipe({
      ...recipe, drawerBox: { ...sample.box, bottom: 'overlay', riseMm: 0, heightMm: 24 },
    });
    const [option] = evaluateRunnerFit(overlay, [sample]).items;
    assert.equal(option.status, 'blocked');
    assert.equal(option.box.heightMm, 24);
    assert.match(option.issues[0], /24.*26/u);
  });

  it('сравнивает все ширины строго, а физическую глубину независимо от глубины короба и ручек', () => {
    const source = importApprovalRecipe({
      ...recipe, size: [771, 374, 432], handle: 'bar',
      bands: [{ columns: [{ type: 'drawers', weight: 515.5 }, { type: 'drawers', weight: 255.5 }] }],
    });
    const item = evaluateRunnerFit(source, [sample]).items[0];
    assert.equal(item.status, 'blocked');
    assert.match(item.issues.join('\n'), /Ящик 2.*228,5/u);
    assert.match(item.issues.join('\n'), /Ящик 1.*378.*379/u);
  });

  it('не принимает шум арифметики на строгой границе ширины за свободный запас', () => {
    const make = (width: number) => importApprovalRecipe({
      ...recipe, size: [width, 510, 420],
      bands: [{ columns: [{ type: 'drawers', weight: 2.555 }, { type: 'drawers', weight: 2.955 }] }],
    });
    const exact = make(551);
    const matching = changeDrawerBoxes(exact, { drawerBox: sample.box });
    for (const source of [exact, matching]) {
      const [item] = evaluateRunnerFit(source, [sample]).items;
      assert.equal(item.status, 'blocked');
      assert.match(item.issues[0], /Ящик 1.*228,5.*больше 228,5/u);
    }
    assert.equal(evaluateRunnerFit(make(551.001), [sample]).items[0].status, 'change');
  });

  it('не доверяет параметрам при подмене сцены, не снимает защиту от замены оси', () => {
    const source = importApprovalRecipe({ ...recipe, drawerBox: sample.box });
    source.scene.parts.find(p => p.id.endsWith('.bottom'))!.center[2]++;
    assert.throws(() => evaluateRunnerFit(source, [sample]), /сцен/iu);
    const wrong = target();
    wrong.parts.find(p => p.id.endsWith('.bottom'))!.grain = 'y';
    assert.ok(measureRunnerFit(wrong, sample).issues.length);
  });

  it('не заменяет ошибку материала сообщением о неподходящей глубине', () => {
    const source = importApprovalRecipe({ ...recipe, size: [800, 510, 390] });
    (source.spec.parts![0] as { material: string }).material = 'unknown';
    assert.throws(() => evaluateRunnerFit(source, [sample]), /материал/iu);
  });

  it('различает рабочую высоту крайних ящиков и проходит ровно по физической глубине', () => {
    const source = importApprovalRecipe({
      ...recipe, size: [580, 351, 403], bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
    });
    const [option] = evaluateRunnerFit(source, [sample]).items;
    assert.equal(option.status, 'change');
    assert.equal(option.minimumGap?.depthMm, 379);
    const next = changeDrawerBoxes(source, { drawerBox: sample.box });
    assert.deepEqual(measureRunnerFit(next.scene, sample).measurements.map(m => m.wallHeightMm), [63, 65, 63]);
    const low = importApprovalRecipe({ ...recipe, size: [580, 96, 403], bands: [{ columns: [{ type: 'drawers' }] }] });
    const [item] = evaluateRunnerFit(low, [sample]).items;
    assert.equal(item.status, 'blocked');
    assert.match(item.issues[0], /Ящик 1.*60.*61,75/u);
  });

  it('отклоняет чужие и неполные группы, подмену торцов, опор, стенок, фасада, дна и хода', () => {
    const original = target();
    for (const mutate of [
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.bottom'))!.center[1]++; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.bottom'))!.motion = s.motions[1].id; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.face'))!.size[0] -= 70; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.face'))!.center[2]++; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.r1.back'))!.center[2]--; },
      (s: typeof original) => { Object.assign(s.parts.find(p => p.id.endsWith('.r1.left'))!, { shape: 'sphere', radius: 0 }); },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.r1.right'))!.rotation = [0, Math.PI, 0]; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.divider'))!.center[2]--; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.divider'))!.size[1] -= 55; },
      (s: typeof original) => { s.parts.find(p => p.id.endsWith('.divider'))!.size[0]++; },
      (s: typeof original) => { s.parts.push({ ...s.parts.find(p => p.id.endsWith('.divider'))!, id: 'copy' }); },
      (s: typeof original) => { s.parts.push({ ...s.parts.find(p => p.id.endsWith('.bottom'))!, id: 'other' }); },
      (s: typeof original) => { if (s.motions[0].kind === 'slide') s.motions[0].delta = [0, 0, 309]; },
      (s: typeof original) => { if (s.motions[0].kind === 'slide') s.motions[0].delta = [1, 0, 310]; },
      (s: typeof original) => {
        s.motions[1] = { id: s.motions[1].id, name: 'Створка', kind: 'hinge', pivot: [18, 83, 420], angle: 1 };
      },
    ]) {
      const scene = structuredClone(original);
      mutate(scene);
      assert.ok(measureRunnerFit(scene, sample).issues.length, String(mutate));
    }
  });

  it('проверяет примыкание ручки через её опоры и отсутствие второй плиты в объёме опоры', () => {
    const make = (handle: string, frame: boolean) => importApprovalRecipe({
      ...recipe, size: [800, 510, 480], drawerBox: sample.box, handle, frame,
    }).scene;
    for (const handle of ['knob', 'edge', 'bar', 'inset'])
      for (const frame of [false, true]) assert.deepEqual(measureRunnerFit(make(handle, frame), sample).issues, []);
    const detached = make('knob', false);
    detached.parts.find(p => p.id.endsWith('.handle'))!.center[2] += 90;
    assert.ok(measureRunnerFit(detached, sample).issues.length);
    const rear = target();
    rear.parts.find(p => p.id === 'unit.b1.back')!.center[2] += 10;
    assert.ok(measureRunnerFit(rear, sample).issues.length);
    const duplicate = target();
    const support = structuredClone(duplicate.parts.find(p => p.id === 'unit.b1.left')!);
    support.center[0]--;
    duplicate.parts.push({ ...support, id: 'another' });
    assert.ok(measureRunnerFit(duplicate, sample).issues.length);
  });

  it('обнаруживает узкое препятствие под коробом и препятствие только на вылете', () => {
    for (const center of [[22, 28, 33], [245, 100, 549]] as const) {
      const scene = target();
      scene.parts.push({ id: 'extra', name: 'Планка', material: 'inside', center: [...center], size: [3, 5, 2] });
      const result = measureRunnerFit(scene, sample);
      assert.match(result.issues.join('\n'), /Ящик 1/u);
    }
  });
});
