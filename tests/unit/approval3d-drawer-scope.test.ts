import { expect, test } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { finishTargets, singleTint } from '../../apps/api/src/web/approval3d-ai-edit.js';

function box(id: string, x: number, y: number, w: number, h: number, count = 1) {
  return { id, origin: [x, y, 0], size: [w, h, 480], sections: [{ rows: [{ kind: 'drawer', count }] }] };
}

function desk(side = false, aligned = false) {
  const scene = compile({
    name: 'Рабочее место', size: [1750, 850, 500],
    parts: [{ id: 'surface', name: 'Основная столешница', material: 'oak', size: [1240, 24, 500], min: [0, 780, 0] }],
    cabinets: aligned ? [
      box('small', 10, 620, 370, 160), box('large', 380, 620, 430, 160),
      box('edge', 810, 620, 420, 160), box('stack', 810, 0, 420, 600, 4),
    ] : [
      box('small', 10, 620, 520, 160, 1), box('large', 530, 620, 700, 160, 1),
      box('stack', side ? 1260 : 20, 0, 470, side ? 735 : 600, 3),
    ],
  });
  scene.parts.reverse();
  return scene;
}

const column = 'Измени цвет фасада второго снизу ящика тумбы на зелёный.';
const row = 'Перекрась правый подстольный фасад в #A37546.';

test.each([
  'правый второй снизу ящик тумбы', 'левый второй снизу ящик тумбы', 'первый справа нижний ящик тумбы',
  'нижний правый подстольный фасад', 'верхний правый подстольный фасад', 'первый сверху правый подстольный фасад',
])('отклоняет указание отсутствующей оси в команде «%s»', detail => {
  expect(finishTargets(desk(), 'Перекрась ' + detail + ' в #88BB55', true)).toEqual([]);
});

test.each([
  'Перекрась правый подстольный фасад в синий в #88BB55',
  'Перекрась фасад верхнего ящика тумбы в #88BB55 на тёмно-синий',
])('не совмещает два оттенка в команде «%s»', command => {
  expect(singleTint(command)).toBeUndefined();
});

test('крайний ящик под столешницей отделён от соосной тумбы вертикальным зазором', () => {
  const scene = desk(false, true);
  expect(finishTargets(scene, row, true)?.map(p => p.id)).toEqual(['edge.s1.r1.face']);
  const upper = 'Перекрась верхний ящик тумбы в #A37546.';
  expect(finishTargets(scene, upper, true)?.map(p => p.id)).toEqual(['stack.s1.r4.face']);
  for (const part of scene.parts.filter(p => p.id.startsWith('stack.'))) part.center[1] += 20;
  expect(finishTargets(scene, row, true)).toEqual([]);
  expect(finishTargets(scene, upper, true)).toEqual([]);
});

test.each(['кроме рамки', 'рамку оставь как есть'])('сохраняет исключение «%s» для одиночной тумбы', note => {
  const scene = compile({ name: 'Тумба', size: [400, 600, 480], cabinets: [box('case', 0, 0, 400, 600, 3)] });
  const command = 'Перекрась второй снизу ящик тумбы в #112233, ' + note + '.';
  expect(singleTint(command)).toMatchObject({ color: '#112233', framed: false });
  expect(finishTargets(scene, command, true)?.map(p => p.id)).toEqual(['case.s1.r2.face']);
  expect(singleTint(command.replace('тумбы', 'тумбы с рамкой'))).toBeUndefined();
});

test('уточнение о тумбе ограничивает счёт одной колонкой под широким рядом', () => {
  const scene = desk();
  expect(finishTargets(scene, column, true)?.map(p => p.id)).toEqual(['stack.s1.r2.face']);
  expect(finishTargets(scene, column.replace(' тумбы', ''), true)).toEqual([]);
});

test('считает подстольные ящики независимо от высоты соседнего шкафа и названий деталей', () => {
  const scene = desk(true);
  const target = scene.parts.find(p => p.id === 'large.s1.r1.face')!;
  target.id = 'plain.face';
  scene.parts.push({ ...target, id: 'button.face', role: 'handle', size: [10, 10, 20], center: [800, 700, 490] });
  for (const command of [row, 'Измени цвет фасада второго слева ящика под столешницей на синий.']) {
    expect(singleTint(command)?.selection).toContain('под');
    expect(finishTargets(scene, command, true)?.map(p => p.id)).toEqual(['plain.face']);
  }
  expect(finishTargets(scene, row.replace('подстольный ', ''), true)).toEqual([]);
});

test('колонка рядом с подстольными ящиками относится к тумбе только под той же столешницей', () => {
  const scene = desk(true);
  expect(finishTargets(scene, column, true)).toEqual([]);
  Object.assign(scene.parts.find(p => p.id === 'surface')!, { center: [875, 792, 250], size: [1750, 24, 500] });
  expect(finishTargets(scene, column, true)?.map(p => p.id)).toEqual(['stack.s1.r2.face']);
});

test('учитывает номер ящика перед словом «подстольный»', () => {
  const command = 'Перекрась второй подстольный ящик справа в синий.';
  expect(singleTint(command)).toBeDefined();
  expect(finishTargets(desk(), command, true)?.map(p => p.id)).toEqual(['small.s1.r1.face']);
});

test('без согласованной геометрии двух коробов и столешницы выбор неоднозначен', () => {
  for (const change of [
    { id: 'surface', name: 'Стопор' },
    { id: 'surface', center: [580, 792, 250] },
    { id: 'surface', center: [620, 832, 250] },
    { id: 'surface', center: [620, 792, 470] },
    { id: 'surface', motion: 'small.s1.r1' },
    { id: 'small.s1.r1.bottom', motion: 'large.s1.r1' },
    { id: 'large.s1.r1.right', role: 'handle' },
    { id: 'large.s1.r1.face', rotation: [0, Math.PI / 2, 0] },
  ]) {
    const scene = desk(true);
    Object.assign(scene.parts.find(p => p.id === change.id)!, change);
    expect(finishTargets(scene, row, true), JSON.stringify(change)).toEqual([]);
  }
});

test('не принимает декоративный дубль фасада, вторую столешницу и обратный ход', () => {
  for (const id of ['surface', 'small.s1.r1.face']) {
    const scene = desk();
    scene.parts.push({ ...scene.parts.find(p => p.id === id)!, id: 'extra.' + id });
    expect(finishTargets(scene, row, true)).toEqual([]);
  }
  const scene = desk();
  Object.assign(scene.motions[0], { delta: [0, 0, -180] });
  expect(finishTargets(scene, row, true)).toEqual([]);
});

test('два указания области не образуют одну команду', () => {
  const instruction = column.replace('ящика', 'подстольного ящика');
  expect(singleTint(instruction)).toBeUndefined();
  expect(finishTargets(desk(), instruction, true)).toEqual([]);
});
