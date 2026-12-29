import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { changeDrawerBoxes, checkDrawerBoxes, parseDrawerBoxCommand } from '../../apps/api/src/web/approval3d-drawer-box.js';
import { checkApproval, generateApproval, importApprovalRecipe, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { parseRequirements } from '../../apps/api/src/web/approval3d-requirements.js';

const overlay = 'Все ящики: стенки 15 мм, дно накладное 7 мм, зазор сбоку 12,5 мм, глубина короба 370 мм, ход 328 мм';
const inset = 'Все ящики: стенки 14 мм, дно вкладное 13 мм, подъем дна 10 мм, зазор сбоку 9 мм, глубина короба 380 мм, ход 345 мм';
const drawerBox = { bottom: 'overlay', wallMm: 15, bottomMm: 7, gapMm: 12.5, depthMm: 370, travelMm: 328, riseMm: 0 } as const;
const recipe = {
  kind: 'case', name: 'Комод', size: [660, 760, 550], handle: 'none', drawerBox,
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};

describe('Явное задание коробов', () => {
  it('сверяет одну схему из чата и формы и различает обязательный и нулевой подъём', () => {
    assert.deepEqual(parseRequirements({ drawerBox }), { drawerBox });
    assert.deepEqual(parseDrawerBoxCommand(overlay + '.'), drawerBox);
    assert.deepEqual(parseDrawerBoxCommand(inset + ', высота боковины 108,5 мм'), {
      bottom: 'insetRear', wallMm: 14, bottomMm: 13, gapMm: 9, depthMm: 380, travelMm: 345, riseMm: 10, heightMm: 108.5,
    });
  });
  it('отделяет команду от обычной правки модели', () => {
    for (const phrase of [
      'Все ящики выдвигаются вперёд', 'Перекрась все ящики в белый', 'Полная глубина с ручками 510 мм',
      'Одна дверь с пазами', 'Ящик для пазлов', 'Сделай паз на одной двери',
    ])
      assert.equal(parseDrawerBoxCommand(phrase), undefined);
  });
  it('принимает «без пазов» при создании по фото и как отдельное уточнение полной команды', async () => {
    for (const instruction of ['Комод с ящиками без пазов', 'Комод, дно ящика без пазов']) {
      assert.equal(parseDrawerBoxCommand(instruction), undefined);
      const result = await generateApproval({
        images: [{ name: 'Комод', data: 'AA==', mime: 'image/png' }], instruction, compact: true,
        signal: AbortSignal.timeout(10000), invoke: async () => ({ role: 'assistant', content: JSON.stringify(recipe) }),
      });
      assert.equal(result.scene.motions.length, 2);
    }
    assert.deepEqual(parseDrawerBoxCommand(inset + ', без пазов.'), parseDrawerBoxCommand(inset));
    assert.deepEqual(parseDrawerBoxCommand(overlay + ', БЕЗ   ПАЗОВ'), drawerBox);
  });
  it('уточнение «без пазов» не отменяет остальные проверки команды', () => {
    assert.throws(() => parseDrawerBoxCommand('Ящики без пазов. В нижнем ящике дно в пазах'), /паз/iu);
    for (const phrase of [
      inset + ', без пазов, ход 318 мм', inset + ', без пазов и с другим ходом',
      'Все ящики: стенки 15 мм, без пазов',
    ]) assert.throws(() => parseDrawerBoxCommand(phrase), /форм/iu);
  });
  it('распознаёт формы слова «паз» в заданиях о дне ящика до отправки фото или правки', async () => {
    const instructions = ['Сделай комод, дно ящика в пазе', 'Комод с пазами под дно', 'Пазы для днища',
      'Сделай с пазом для донышка', 'Ящик с дном в пазу', 'Поменяй ширину пазов для днищ'];
    const original = importApprovalRecipe(recipe);
    let calls = 0;
    for (const instruction of instructions) {
      assert.throws(() => parseDrawerBoxCommand(instruction), /паз/iu);
      for (const source of [{}, { previous: original.spec, recipe: original.recipe }]) {
        await assert.rejects(generateApproval({
          ...source, images: [{ name: 'Комод', data: 'AA==', mime: 'image/png' }], instruction, compact: true,
          signal: AbortSignal.timeout(10000), invoke: async () => { calls++; return { role: 'assistant', content: JSON.stringify(recipe) }; },
        }), /паз/iu);
      }
    }
    assert.equal(calls, 0);
  });
  it('сверяет детали и движения по идентификатору независимо от порядка в исходном файле', () => {
    const original = importApprovalRecipe(recipe);
    const sorted = checkApproval({
      ...original.spec, parts: original.spec.parts!.slice().reverse(), motions: original.spec.motions!.slice().reverse(),
    });
    const requirements = { drawerBox: { ...drawerBox, gapMm: 10, travelMm: 310 } };
    const next = changeDrawerBoxes({ ...sorted, recipe: original.recipe }, requirements);
    checkDrawerBoxes(next, requirements);
    const byId = (value: typeof sorted.scene) => new Map(value.parts.filter(part => !part.motion || part.id.endsWith('.face'))
      .map(part => [part.id, part]));
    assert.deepEqual(byId(next.scene), byId(sorted.scene));
    for (const motion of next.scene.motions) assert.ok(motion.kind === 'slide' && motion.delta[2] === 310);
  });
  it('блокирует замену плоскости панели после применения направления волокон', async () => {
    const original = importApprovalRecipe(recipe);
    const overrides = { 'unit.b1.s1.r1.bottom': { grain: 'y' } };
    const altered = { ...checkApproval({ ...original.spec, overrides }), recipe: original.recipe };
    const invalid = { statusCode: 422, message: /волокон|плоскост/iu };
    assert.throws(() => changeDrawerBoxes(altered, { drawerBox }), invalid);
    assert.throws(() => checkDrawerBoxes(altered, { drawerBox }), invalid);
    assert.throws(() => resizeApprovalRecipe(altered.spec, altered.recipe, { drawerBox, width: 712 }), invalid);
    let calls = 0;
    const offline = async () => { calls++; throw new Error('Без экспортёра'); };
    await assert.rejects(exportApprovalSketch(JSON.parse(JSON.stringify(altered)), offline), invalid);
    assert.equal(calls, 0);
  });
  it('не игнорирует несовместимую схему при чтении файла и пересчёте габаритов', () => {
    const conflicting = { drawerBox: { ...drawerBox, gapMm: 8 } };
    const model = importApprovalRecipe(recipe);
    assert.throws(() => importApprovalRecipe(recipe, '', conflicting), /короб/iu);
    assert.throws(() => resizeApprovalRecipe(model.spec, model.recipe, { ...conflicting, width: 712 }), /короб/iu);
  });
  it('не отправляет замеры ящиков на распознавание первого фото', async () => {
    let calls = 0;
    await assert.rejects(generateApproval({
      images: [{ name: 'Комод', data: 'AA==', mime: 'image/png' }], requirements: { drawerBox },
      signal: AbortSignal.timeout(10000), compact: true, instruction: '',
      invoke: async () => { calls++; return { role: 'assistant', content: JSON.stringify(recipe) }; },
    }), /короб|ящик/iu);
    assert.equal(calls, 0);
  });
  it('проверяет рецепт локальной редакции перед вызовом экспортёра даже без файла замеров', async () => {
    const { spec, scene } = JSON.parse(JSON.stringify(importApprovalRecipe(recipe)));
    let calls = 0;
    const offline = async () => { calls++; throw new Error('Без экспортёра'); };
    await assert.rejects(exportApprovalSketch({ spec, scene, recipe }, offline), { statusCode: 503 });
    const wrong = { ...recipe, drawerBox: { ...drawerBox, travelMm: 315 } };
    await assert.rejects(exportApprovalSketch({ spec, scene, recipe: wrong }, offline), { statusCode: 422 });
    assert.equal(calls, 1);
  });
  it('не додумывает размеры и не принимает совмещённую правку', () => {
    for (const text of [
      'Все ящики: стенки 15 мм', inset.replace('подъем дна 10 мм, ', ''),
      overlay.replace('глубина короба', 'глубина шкафа'), overlay.replace('328', '390'),
      overlay + ', ход 215 мм', overlay + ', ещё один ящик', 'Сверху ' + overlay + '. Снизу ' + inset,
    ]) assert.throws(() => parseDrawerBoxCommand(text), /ящик|короб|форм|ход/iu);
    assert.throws(() => parseDrawerBoxCommand(overlay + ' в пазах'), /паз/iu);
  });
});
