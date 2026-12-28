import assert from 'node:assert/strict';
import { test } from 'vitest';
import { reconcileApprovalLayout } from '../../apps/api/src/web/approval3d-ai-layout.js';
import { compactSpec } from '../../apps/api/src/web/approval3d-ai-compact.js';
import { frontPlane } from '../../apps/api/src/web/approval3d-ai-depth.js';
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs';
import { measureLayout } from '../../scripts/approval3d/geometry-layout.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const draw = { type: 'drawers' };
const single = { columns: [draw] };
const shelf = { columns: [{ type: 'open', count: 2 }] };
const unit = { kind: 'case', name: 'Тумба', size: [1240, 970, 490], bands: [single] };
const desk = {
  kind: 'desk', name: 'Стол', size: [1600, 760, 1200], handle: 'bar',
  desk: { wing: 'right', wingWidth: 480, topDepth: 610, bevel: 120, outerBevel: 50, pedestal: 'left', support: 'panel' },
  bands: [{ columns: [{ ...draw, count: 2 }] }],
};
const build = (recipe: unknown) => compile(recipeSpec(recipe));

test('разворачивает только пропущенные повторы сверху вниз и сохраняет зазоры, отделку, ходы и ручки', () => {
  const upper = { weight: 2, frontWood: true, colors: { front: '#B99369' }, columns: [draw] };
  const lower = { weight: 3, columns: [{ ...draw, count: 1 }] };
  const original = {
    ...unit, handle: 'knob', handleCount: 2, handleAt: 'top', frame: true, base: 'plinth', top: 'overhang',
    sideFrame: true, bands: [upper, shelf, lower], assumptions: ['Оценка отделки'], questions: ['Какой цвет нужен?'],
  };
  const before = structuredClone(original);
  const target = { drawerRows: [3, 2], drawers: 5 };
  const result = reconcileApprovalLayout(original, target) as typeof original;
  const scene = build(result);
  assert.deepEqual(measureLayout(scene), { drawerRows: [3, 2], doorRows: [], handles: 10, openCells: 2, openColumns: [2] });
  assert.deepEqual(original, before);
  assert.deepEqual(result, {
    ...before, assumptions: ['Оценка отделки', result.assumptions[1]],
    bands: [{ ...upper, columns: [{ ...draw, across: 3 }] }, shelf, { ...lower, columns: [{ ...draw, count: 1, across: 2 }] }],
  });
  assert.match(result.assumptions[1], /сотрудник.*3, 2/iu);
  assert.equal(reconcileApprovalLayout(result, target), result);
  const report = inspect(scene);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.overallSize, unit.size);
  assert.deepEqual(report.bodySize, [1240, 970, 476]);
  assert.equal(frontPlane(scene), 462);
  const faces = scene.parts.filter(p => p.id.endsWith('.face'));
  assert.equal(faces.length, 5);
  assert.equal(faces[1].center[0] - faces[0].center[0] - faces[0].size[0], 3);
  assert.equal(faces[3].size[1] > faces[0].size[1], true);
  assert.equal(scene.materials[faces[0].material].texture, 'wood');
  assert.equal(scene.materials[faces[0].material].color, '#B99369');
  for (const motion of scene.motions) {
    assert.ok(motion.kind === 'slide' && motion.delta[2] > 0);
    const group = scene.parts.filter(p => p.motion === motion.id);
    assert.equal(group.filter(p => p.id.includes('.frame.')).length, 4);
    assert.equal(group.filter(p => p.role === 'handle' && p.shape === 'sphere').length, 2);
    assert.equal(group.filter(p => p.id === motion.id + '.bottom').length, 1);
  }
});

test('оставляет уже заданные разные секции и повторяет только одиночную в другом ряду', () => {
  const row = { columns: [{ ...draw, weight: 2, handle: 'bar' }, { ...draw, across: 2, weight: 1, frame: true }] };
  const result = reconcileApprovalLayout({ ...unit, bands: [row, single] }, { drawerRows: [3, 4] }) as typeof unit;
  assert.deepEqual(result.bands, [row, { columns: [{ ...draw, across: 4 }] }]);
  assert.equal(measureLayout(build(result)).handles, 1);
});

test('при явном нуле отключает крепления на всех уровнях и сохраняет замер до фасада со свесом', () => {
  const original = {
    ...unit, top: 'overhang', depthToFront: true, confirmedFrontDepth: 490, frame: true,
    handle: 'knob', handleCount: 2, handleAt: 'top', colors: { handle: '#ABCDE0' },
    bands: [single, { handle: 'bar', handleCount: 1, handleAt: 'center', columns: [
      draw, { ...draw, handle: 'edge', handleAt: 'bottom', handleCount: 1 },
    ] }, { columns: [{ type: 'pair', handle: 'none' }] }, shelf],
  };
  const before = structuredClone(original);
  const result = reconcileApprovalLayout(original, { handles: 0 }) as typeof original & { assumptions: string[] };
  assert.deepEqual(original, before);
  assert.equal(result.handle, 'none');
  assert.deepEqual(result, {
    ...unit, top: 'overhang', depthToFront: true, confirmedFrontDepth: 490, frame: true,
    handle: 'none', colors: original.colors, assumptions: [result.assumptions[0]],
    bands: [single, { handle: 'none', columns: [draw, { ...draw, handle: 'none' }] }, original.bands[2], shelf],
  });
  assert.match(result.assumptions[0], /сотрудник.*0 ручек/iu);
  const scene = build(result);
  assert.equal(scene.parts.some(p => p.role === 'handle'), false);
  assert.equal(measureLayout(scene).handles, 0);
  assert.equal(frontPlane(scene), 490);
  const report = inspect(scene);
  assert.deepEqual(report.overallSize, [1240, 970, 504]);
  assert.deepEqual(report.errors, []);
});

test('сохраняет контур столешницы при отключении ручек и не делит ящики стола', () => {
  const before = build(desk);
  assert.equal(reconcileApprovalLayout(desk, { drawerRows: [2, 2] }), desk);
  const after = build(reconcileApprovalLayout(desk, { handles: 0 }));
  assert.equal(measureLayout(after).handles, 0);
  assert.deepEqual(after.parts.find(p => p.id === 'top'), before.parts.find(p => p.id === 'top'));
  assert.deepEqual(inspect(after).overallSize, desk.size);
});

test('оставляет исходное значение без прямого указания и при уже выполненных требованиях', () => {
  for (const params of [undefined, {}, { drawers: 3 }, { drawerRows: [] }, { handles: 2 }, { drawerRows: [1] }])
    assert.equal(reconcileApprovalLayout(unit, params), unit);
  for (const bands of [[shelf], [{ columns: [{ type: 'panel' }] }], [{ columns: [{ ...draw, handle: 'none' }] }]]) {
    const original = { ...unit, handle: 'bar', bands };
    assert.equal(reconcileApprovalLayout(original, { handles: 0 }), original);
  }
});

test('не разделяет спорные ряды даже частично и не подменяет явный повтор или итог', () => {
  for (const columns of [
    [draw, { type: 'open' }], [draw, { type: 'left' }], [{ ...draw, count: 2 }], [{ ...draw, across: 1 }],
    [{ ...draw, across: 3 }], [{ ...draw, weight: 2 }, draw, draw], [draw, { ...draw, count: 2 }],
  ]) {
    const original = { ...unit, bands: [single, { columns }] };
    assert.equal(reconcileApprovalLayout(original, { drawerRows: [2, 2] }), original);
  }
  for (const params of [{ drawerRows: [2, 1] }, { drawerRows: [2], drawers: 3 }, { drawerRows: [2.5] }])
    assert.equal(reconcileApprovalLayout(unit, params), unit);
});

test('исправление не скрывает ошибочные поля, недопустимое наследование или превышение ограничений', () => {
  for (const patch of [
    { unknown: true }, { size: [1240, 970, -1] }, { handle: 'ring' }, { handleCount: 2 }, { handleAt: 'side' },
    { bands: [{ columns: [{ ...draw, handleCount: 3 }] }] }, { bands: [{ columns: [{ ...draw, extra: true }] }] },
    { bands: [{ columns: [{ type: 'open', handle: 'bar' }] }] }, { bands: [{ columns: [{ ...draw, across: 33 }] }] },
    { assumptions: ['x'.repeat(4097)] }, { depthToBody: true, depthToFront: true },
  ]) {
    const original = { ...unit, handle: 'bar', ...patch };
    assert.equal(reconcileApprovalLayout(original, { drawerRows: [2], handles: 0 }), original);
  }
  const tooMany = { ...unit, size: [7200, 940, 490], bands: [single, { columns: [{ type: 'pair' }] }] };
  assert.equal(reconcileApprovalLayout(tooMany, { drawerRows: [31] }), tooMany);
  const tooNarrow = { ...unit, size: [300, 740, 410] };
  assert.equal(reconcileApprovalLayout(tooNarrow, { drawerRows: [12] }), tooNarrow);
  const decorated = { ...unit, size: [8000, 970, 490], frame: true, ornament: 'diamond', handle: 'knob', handleCount: 2 };
  assert.equal(reconcileApprovalLayout(decorated, { drawerRows: [32] }), decorated);
});

test('проверяет обе сборки на ширине сотрудника без принятия ошибочных исходных полей', () => {
  const narrow = { ...unit, size: [210, 900, 470], bands: [single, single] };
  const target = { width: 1400, drawerRows: [4, 3] };
  const validated: number[][] = [];
  function measured(recipe: unknown) {
    const spec = compactSpec(recipe, '', { width: target.width });
    validated.push(measureLayout(compile(spec)).drawerRows!);
    return spec;
  }
  const result = reconcileApprovalLayout(narrow, target, measured) as typeof narrow;
  assert.deepEqual(validated, [[1, 1], [4, 3]]);
  assert.deepEqual(result.size, narrow.size);
  for (const patch of [{ depthToBody: true, depthToFront: true }, { dimensionSources: { height: 'guess' } }]) {
    const invalid = { ...narrow, ...patch };
    assert.equal(reconcileApprovalLayout(invalid, target, measured), invalid);
  }
  assert.equal(validated.length, 2);
});

test('не убирает ручку, когда её расположение определяет размер и положение ромба на фасаде', () => {
  const base = { ...unit, handle: 'knob', depthToFront: true, ornament: 'diamond', bands: [single, single] };
  const diamonds = (value: unknown) => build(value).parts.filter(p => p.id.endsWith('.diamond'));
  for (const original of [
    base,
    { ...base, handleAt: 'top', bands: [{ ...single, handleAt: 'center' }] },
    { ...base, ornament: 'none', bands: [{ ornament: 'diamond', columns: [{ type: 'left', handle: 'inset' }] }] },
    { ...base, handle: 'edge', bands: [{ columns: [{ ...draw, handle: 'bar' }] }] },
  ]) {
    const result = reconcileApprovalLayout(original, { handles: 0 });
    assert.deepEqual(diamonds(result), diamonds(original));
    assert.equal(result, original);
  }
  for (const original of [{ ...base, handleAt: 'bottom' }, { ...base, handle: 'edge' },
    { ...base, bands: [{ columns: [{ type: 'pair' }] }] }]) {
    const result = reconcileApprovalLayout(original, { handles: 0 });
    assert.equal(measureLayout(build(result)).handles, 0);
    assert.deepEqual(diamonds(result), diamonds(original));
  }
});

test('отделяет прежние предположения от задания и снимает только полностью закрытые вопросы', () => {
  const other = 'Оттенок выбран по фото.';
  const guess = 'В комоде два ящика и две ручки.';
  const keep = ['Сколько ящиков в ряду и какая глубина?', 'Нужны ли ручки и ножки?', 'Какой цвет нужен?'];
  const original = {
    ...unit, bands: [single, single], handle: 'inset', assumptions: [other, guess],
    questions: ['Сколько нужно ручек?', 'Сколько ящиков в ряду?', 'Сколько всего ящиков?', 'Нужны ли ручки?', ...keep],
  };
  const result = reconcileApprovalLayout(original, { drawerRows: [2, 3], handles: 0 }) as typeof original;
  assert.deepEqual(result.questions, keep);
  assert.equal(result.assumptions[0], other);
  assert.match(result.assumptions[1], /предварит.*В комоде два ящика и две ручки.*приоритет.*форм/iu);
  assert.ok(result.assumptions.includes('Сотрудник указал 0 ручек. Ручки убраны.'));
  assert.deepEqual((reconcileApprovalLayout(original, { handles: 0 }) as typeof original).questions,
    ['Сколько ящиков в ряду?', 'Сколько всего ящиков?', ...keep]);
});

test('после одной правки учитывает и остальные прямые ответы формы, различает итог и разбивку', () => {
  const keep = 'Нужны ли ручки и ножки?';
  const row = 'Сколько ящиков в ряду?';
  const original = { ...unit, questions: ['Сколько нужно ручек?', row, 'Сколько всего ящиков?', keep] };
  const withHandle = { ...original, handle: 'bar' };
  assert.equal(reconcileApprovalLayout(original, { drawerRows: [1], handles: 0 }), original);
  assert.deepEqual((reconcileApprovalLayout(original, { drawerRows: [2], handles: 0 }) as typeof original).questions, [keep]);
  assert.deepEqual((reconcileApprovalLayout(withHandle, { drawerRows: [1], handles: 0 }) as typeof original).questions, [keep]);
  assert.deepEqual((reconcileApprovalLayout(withHandle, { drawerRows: [2], handles: 2 }) as typeof original).questions, [keep]);
  assert.deepEqual((reconcileApprovalLayout(withHandle, { drawers: 1, handles: 0 }) as typeof original).questions, [row, keep]);
});

test('одинаковые замеры до фасада и по выступам проверяет с учётом заданного отсутствия ручек', () => {
  const original = { ...unit, handle: 'knob', bands: [single, single] };
  const depth = 480;
  const measured = (value: unknown) => compactSpec(value, 'Комод глубиной до фасада 480 мм', {}, depth, depth);
  assert.throws(() => measured(original), /вылет ручек/iu);
  const target = { depth, handles: 0 };
  const result = reconcileApprovalLayout(original, target, measured) as typeof original;
  assert.equal(result.handle, 'none');
  const scene = compile(measured(result));
  assert.equal(frontPlane(scene), depth);
  assert.deepEqual(inspect(scene).overallSize, [1240, 970, depth]);
  const stages: number[][] = [];
  reconcileApprovalLayout(original, { ...target, drawerRows: [2, 3] }, candidate => {
    const layout = measureLayout(compile(measured(candidate)));
    assert.equal(layout.handles, 0);
    stages.push(layout.drawerRows!);
  });
  assert.deepEqual(stages, [[1, 1], [2, 3]]);
  for (const extra of [{ top: 'overhang' }, { handleCount: 3 }, { ornament: 'diamond' }, { unknown: 'bar' }]) {
    const rejected = { ...original, ...extra };
    assert.equal(reconcileApprovalLayout(rejected, target, measured), rejected);
  }
});

test('помечает старые гипотезы о кнопках и скобах, сохраняет составные вопросы и выбор типа ручки', () => {
  const guesses = ['На каждом фасаде установлена одна кнопка.', 'Предусмотрено по две скобы.', 'Выбрано четыре кнопки.', 'Две пары скоб.'];
  const generic = ['Сколько ручек нужно?', 'Сколько всего ручек нужно?', 'Сколько ручек должно быть?', 'Ручки нужны?'];
  const types = ['Сколько кнопок нужно?', 'Нужны ли скобы?', 'Сколько ручек-скоб требуется?'];
  const keep = ['Сколько ручек нужно и какого цвета?', 'Нужны ли кнопки и ножки?', 'Какой цвет нужен?'];
  const original = {
    ...unit, handle: 'knob', assumptions: guesses, questions: [...generic, ...types, ...keep],
  };
  const result = reconcileApprovalLayout(original, { handles: 0 }) as typeof original;
  for (const [i, guess] of guesses.entries()) {
    assert.match(result.assumptions[i], /предварит.*приоритет.*форм/iu);
    assert.ok(result.assumptions[i].includes(guess));
  }
  assert.deepEqual(result.questions, keep);
  const positive = reconcileApprovalLayout(original, { drawerRows: [3], handles: 3 }) as typeof original;
  assert.deepEqual(positive.questions, [...types, ...keep]);
});
