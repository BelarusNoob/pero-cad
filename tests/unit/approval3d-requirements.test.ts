import { describe, expect, it } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { checkApproval, checkImportedRevision, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import {
  actualMeasurements, assertRequirements, checkRequirementText, mergeRequirements, parseRequirements, revisionChanges,
} from '../../apps/api/src/web/approval3d-requirements.js';

const spec = {
  name: 'Тумба', size: [600, 750, 450],
  cabinets: [{ id: 'unit', handle: 'bar', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};

describe('Фактические размеры и движения модели согласования', () => {
  it.each(['Полная глубина', 'Общая глубина', 'Габаритная глубина', 'Глубина со всеми выступами', 'Глубина по ручкам'])(
    'относит «%s» к крайним точкам изделия в файле и в обоих режимах', async phrase => {
      const instruction = phrase + ' 480 мм';
      expect(() => checkImportedRevision(undefined, checkApproval(spec), phrase + ' 450 мм')).toThrow(/по модели 480/iu);
      expect(checkImportedRevision(undefined, checkApproval(spec), instruction).spec.confirmedOverallDepth).toBe(480);
      for (const compact of [false, true]) {
        const result = await generateApproval({
          instruction, compact, signal: AbortSignal.timeout(10_000), images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }],
          invoke: async () => ({ role: 'assistant', content: JSON.stringify(compact ? {
            kind: 'case', name: 'Тумба', size: [600, 750, 510], handle: 'bar',
            bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
          } : { spec }) }),
        });
        expect(result.spec).toMatchObject({ confirmedOverallDepth: 480, size: [600, 750, 450] });
      }
    });

  it('свес крышки не меняет подтверждённые точки фасада и ручек, но проверяется при отдельном замере корпуса', async () => {
    const instruction = 'Глубина до фасада 450 мм, с ручками 480 мм';
    const first = checkImportedRevision(undefined, checkApproval(spec), instruction);
    expect(first.scene.dimensionSources.depth).toBe('calculated');
    const top = { id: 'top', name: 'Крышка', material: 'oak', size: [600, 18, 464], min: [0, 750, 0] };
    const changed = checkApproval({
      ...spec, size: [600, 768, 464], cabinets: [{ ...spec.cabinets[0], size: spec.size }], parts: [top],
    });
    const next = checkImportedRevision(first.spec, changed, 'Импорт модели');
    expect(next.spec).toMatchObject({ confirmedFrontDepth: 450, confirmedOverallDepth: 480 });
    const flat = checkImportedRevision(next.spec, checkApproval(spec), 'Импорт модели');
    expect(flat.scene.dimensionSources.depth).toBe('calculated');
    const fixed = checkImportedRevision(undefined, checkApproval(spec), instruction + ', без ручек 450 мм');
    expect(fixed.scene.dimensionSources.depth).toBe('confirmed');
    expect(() => checkImportedRevision(fixed.spec, changed, 'Импорт модели')).toThrow(/без ручек/iu);
    const wider = await generateApproval({
      instruction: 'Ширина 800 мм', previous: fixed.spec, images: [], signal: AbortSignal.timeout(10_000),
      invoke: async () => ({ role: 'assistant', content: JSON.stringify({ spec: { ...spec, size: [800, 750, 450] } }) }),
    });
    expect(wider.scene.dimensionSources.depth).toBe('confirmed');
  });

  it('проверяет типы без приведения, явные нули и выборочное наследование', () => {
    const saved = parseRequirements({ width: 620.5, drawers: 32, doors: 0, drawerDirection: 'right' });
    expect(mergeRequirements(saved, {})).toEqual(saved);
    expect(mergeRequirements(saved, { drawers: 0 })).toEqual({ width: 620.5, drawers: 0, doors: 0 });
    expect(() => mergeRequirements(saved, { drawers: 0, drawerDirection: 'left' })).toThrow(/ящик/iu);
    for (const width of [Infinity, NaN, 0, -1, null, '600']) expect(() => parseRequirements({ width })).toThrow();
  });

  it('считает габарит крайних точек вместо размера рамки и проверяет каждое движение', () => {
    const scene = compile(spec);
    scene.size[0] = 900;
    expect(actualMeasurements(scene)).toEqual({
      width: 600, height: 750, depth: 480, drawers: 2, doors: 0, drawerDirection: 'front',
    });
    expect(() => assertRequirements(scene, { width: 900 })).toThrow(/задано 900.+по модели 600/iu);
    scene.motions[0].delta = [-210, 0, 0];
    expect(actualMeasurements(scene).drawerDirection).toBe('mixed');
    expect(() => assertRequirements(scene, { drawerDirection: 'front' })).toThrow(/выдвиж/iu);
    scene.motions[1].delta = [-200, 0, 0];
    expect(actualMeasurements(scene).drawerDirection).toBe('left');
    for (const motion of scene.motions) motion.delta = [200, 0, 0];
    expect(actualMeasurements(scene).drawerDirection).toBe('right');
    scene.motions[0].delta = [150, 0, 20];
    expect(() => assertRequirements(scene, { drawerDirection: 'right' })).toThrow();
  });

  it('выявляет смену свойств материала и хода без смены id, игнорирует порядок деталей', () => {
    const scene = compile(spec);
    const next = structuredClone(scene);
    next.parts.reverse();
    next.materials.black.color = '#010101';
    next.motions[0].delta = [0, 0, 120];
    expect(revisionChanges(scene, next)).toEqual({
      added: 0, removed: 0, geometry: 0, finish: scene.parts.filter(p => p.material === 'black').length, motions: 1,
    });
  });

  it('различает точки замера, выдвижение ящиков и размещение тумбы', () => {
    const values = { depth: 480, drawers: 2, drawerDirection: 'front' } as const;
    for (const instruction of [
      'Глубина без ручек 450 мм, с ручками 480 мм', 'Глубина до фасада 450 мм', 'Перенеси тумбу с ящиками налево',
      'Ящики не должны выдвигаться влево', 'Пусть ящики выезжают вперёд', 'Перенеси тумбу с выдвижными ящиками вправо',
      'Выдвижение ящиков не вправо, а вперёд',
    ]) expect(() => checkRequirementText(instruction, values)).not.toThrow();
    for (const instruction of [
      'Глубина 450 мм', 'Глубина 480 или 490 мм', 'Ящики открываются назад', 'Выдвижение ящиков вправо',
      'Пусть ящики выезжают влево', 'Ящики не должны выдвигаться вперёд', 'Пусть ящики не выезжают вперёд',
      'Ящики не выдвигаются вперёд', 'Ящики выдвигаются не вперёд, а вправо',
    ]) expect(() => checkRequirementText(instruction, values)).toThrow(/текст/iu);
  });

  it.each([false, true])('проверяет независимые замеры до фасада и с ручками, быстрый режим %s', async compact => {
    const previous = {
      ...spec, size: [800, 720, 440], confirmedFrontDepth: 440, confirmedOverallDepth: 470,
      dimensionSources: { depth: 'confirmed' },
    };
    const input = {
      previous, images: [], signal: AbortSignal.timeout(10_000), compact,
      requirements: { depth: 500 }, changedRequirements: { depth: 500 },
      invoke: async () => ({ role: 'assistant' as const, content: JSON.stringify({ spec: { ...spec, size: [800, 720, 470] } }) }),
    };
    await expect(generateApproval({ ...input, instruction: 'Глубина с ручками 500 мм' }))
      .rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/фасад.+440.+470/iu) });
    const both = await generateApproval({ ...input, instruction: 'Глубина до фасада 470 мм, с ручками 500 мм' });
    expect(both.spec).toMatchObject({ confirmedFrontDepth: 470, confirmedOverallDepth: 500 });
    const split = await generateApproval({
      ...input, instruction: 'Глубина до фасада 480 мм', requirements: { depth: 510 }, changedRequirements: { depth: 510 },
      invoke: async () => ({ role: 'assistant', content: JSON.stringify({ spec: { ...spec, size: [800, 720, 480] } }) }),
    });
    expect(split.spec).toMatchObject({ confirmedFrontDepth: 480, confirmedOverallDepth: 510 });
    const kept = await generateApproval({
      ...input, instruction: 'Глубина до фасада 440 мм', previous: { ...spec, size: [800, 720, 440], confirmedOverallDepth: 470 },
      requirements: undefined, changedRequirements: undefined,
      invoke: async () => ({ role: 'assistant', content: JSON.stringify({ spec: { ...spec, size: [800, 720, 440] } }) }),
    });
    expect(kept.spec).toMatchObject({ confirmedFrontDepth: 440, confirmedOverallDepth: 470 });
    const estimate = await generateApproval({
      ...input, previous: { ...spec, size: [800, 720, 440] }, instruction: 'Глубина с ручками 500 мм',
    });
    expect(estimate.spec.confirmedOverallDepth).toBe(500);
    expect(estimate.spec.confirmedFrontDepth).toBeUndefined();
  });
});
