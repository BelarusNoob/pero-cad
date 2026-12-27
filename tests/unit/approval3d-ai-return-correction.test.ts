import { afterEach, expect, test, vi } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import type { ModelCall } from '../../packages/web-model/src/go.js';

afterEach(() => { vi.unstubAllEnvs(); });

const wing = { pedestal: 'right', support: 'metal', pedestalWidth: 430, wing: 'right', wingWidth: 510, topDepth: 640 };
const across = { pedestal: 'left', support: 'splayed', perpendicular: true, pedestalWidth: 440,
  pedestalHeight: 610, topDepth: 690, topInset: 65, wing: 'none' };
const mixed = {
  kind: 'desk', name: 'Стол MARKER', size: [1710, 765, 1320], top: 'overhang',
  desk: { ...wing, wingWidth: 380, pedestalHeight: 590 },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }], colors: { front: '#adce32' },
};
const fixed = { desk: across, top: 'flush' };

function build(first: unknown, correction: unknown, instruction = 'Стол по фото') {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const calls: ModelCall[] = [];
  const result = generateApproval({
    compact: true, instruction, signal: new AbortController().signal,
    images: ['a.jpg', 'b.jpg'].map(name => ({ name, mime: 'image/jpeg', data: '/9j/2Q==' })),
    invoke: async call => {
      calls.push(call);
      return { role: 'assistant', content: JSON.stringify(calls.length === 1 ? first : correction) };
    },
  });
  return { calls, result };
}

test.each([
  ['размеры поперечной тумбы при крыле', mixed, fixed],
  ['отступ столешницы у неповёрнутой тумбы', { ...mixed, desk: { ...wing, topInset: 52 } }, fixed],
  ['высота тумбы без самой тумбы', { ...mixed, desk: { pedestal: 'none', pedestalHeight: 605 } }, fixed],
  ['лишний контур у поперечной тумбы', { ...mixed, desk: { ...across, wing: 'left' } }, { desk: wing, top: 'overhang' }],
  ['тумба шире крыла', { ...mixed, desk: { ...wing, wingWidth: 390 } }, fixed],
  ['глубина основной части равна габариту при наличии крыла', { ...mixed, desk: { ...wing, topDepth: mixed.size[2] } }, fixed],
] as const)('при конфликте «%s» повторно определяем только конструкцию стола', async (_title, first, patch) => {
  const { calls, result } = build(first, patch);
  const { scene } = await result;
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ deadline: calls[0].deadline, session: calls[0].session, tools: [], jsonObject: true });
  const retry = JSON.stringify(calls[1].messages);
  expect(retry.match(/data:image\/jpeg;base64/g)).toHaveLength(2);
  expect(retry).toMatch(/Г-образн/iu);
  expect(retry).toMatch(/прям.*поперечн/iu);
  expect(retry).toMatch(/ящик/iu);
  expect(retry).toContain('pedestalWidth');
  expect(retry).toContain('topDepth');
  expect(retry).not.toMatch(/MARKER|adce32|bands|1710|590/u);
  expect(scene.size).toEqual(mixed.size);
  expect(scene.materials.front.color).toBe('#adce32');
  expect(scene.motions).toHaveLength(2);
  expect(!!scene.parts.find(p => p.id === 'top')?.outline).toBe(patch.desk.wing !== 'none');
});

test('при повторной полной глубине вместо глубины основной части уточняем форму без третьей попытки', async () => {
  const desk = { ...wing, topDepth: mixed.size[2] };
  const { calls, result } = build({ ...mixed, desk }, { ...desk, top: 'flush' });
  await expect(result).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/столешниц/iu) });
  expect(calls).toHaveLength(2);
});

test('прямая тумба с собственной высотой не требует коррекции или поворота', async () => {
  const { calls, result } = build({ ...mixed, desk: { pedestal: 'right', support: 'panel', pedestalHeight: 610 } }, fixed);
  const { scene } = await result;
  expect(calls).toHaveLength(1);
  expect(scene.parts.some(p => p.id === 'right.cap')).toBe(true);
  expect(scene.parts.some(p => p.id.endsWith('.lid'))).toBe(false);
});

test.each([fixed, { desk: wing, top: 'overhang' }])(
  'плоская поправка и прежний контракт дают одинаковую редакцию для крыла $desk.wing', async patch => {
    const expected = await build(mixed, patch).result;
    const { result, calls } = build(mixed, { ...patch.desk, top: patch.top });
    expect(await result).toEqual(expected);
    expect(calls).toHaveLength(2);
  });

test('уточнение задаёт закрытый список плоских полей и корректный пример другого стола', async () => {
  const { calls, result } = build(mixed, fixed);
  await result;
  const prompt = (calls[1].messages[0] as { content: string }).content;
  expect(prompt).toMatch(/плоский JSON.*без массивов и вложенных объектов/iu);
  expect(prompt).not.toContain('desk');
  expect(prompt).toMatch(/строки.*top.*pedestal.*wing.*support/iu);
  expect(prompt).toMatch(/rail.*perpendicular.*true.*false/iu);
  expect(prompt).toMatch(/числа.*pedestalWidth.*pedestalHeight.*topInset.*thickness.*topDepth.*wingWidth.*bevel.*outerBevel/iu);
  expect(prompt).toMatch(/границ.*верхней плиты.*прорез.*ящик/iu);
  expect(prompt).toMatch(/поперёк.*вдоль/iu);
  expect(prompt).toMatch(/не копируй/iu);
  const examples = prompt.split('\n').filter(line => line.startsWith('{'));
  expect(examples).toHaveLength(1);
  const sample = JSON.parse(examples[0]);
  expect(sample).toMatchObject({ top: expect.any(String), pedestal: 'none' });
  expect(Object.values(sample).every(value => typeof value !== 'object')).toBe(true);
  const simple = build({ ...mixed, bands: [] }, sample);
  expect((await simple.result).scene.motions).toHaveLength(0);
  expect(simple.calls).toHaveLength(2);
});

test.each([
  across, { ...fixed, pedestal: 'left' }, { ...across, top: 'flush', опора: 'сталь' },
  { ...across, top: 'flush', support: { type: 'splayed' } }, { ...wing, top: 'flush', rail: [] },
  { ...across, top: 'flush', depthToBody: true }, { ...wing, top: 'flush', bevel: false },
  { ...across, top: 'flush', wing: 'right' }, { ...wing, top: 'flush', pedestalWidth: '430' },
  { desk: wing }, { ...fixed, size: [2000, 800, 1400] }, { ...fixed, desk: { ...across, extra: true } },
  { ...fixed, desk: { ...across, drawers: [{ count: 2 }], leg: { color: 'black' } } },
  { ...fixed, desk: { ...across, support: { type: 'splayed' } } },
  { ...fixed, desk: { ...across, wing: 'left' } }, { desk: mixed.desk, top: 'overhang' },
])('отклоняем неверную поправку %j без третьего вызова', async patch => {
  const { calls, result } = build(mixed, patch);
  await expect(result).rejects.toMatchObject({ statusCode: 502 });
  expect(calls).toHaveLength(2);
});

test.each([
  ['Стол. Ширина тумбы 410 мм. Ширина тумбы 430 мм', mixed],
  ['Стол. Ширина тумбы 560 мм', { ...mixed, desk: wing }],
  ['Стол. Полная глубина 640 мм', { ...mixed, desk: wing }],
  ['Стол. Высота тумбы 760 мм', { ...mixed, desk: across, top: 'flush' }],
  ['Стол', { ...mixed, desk: { ...mixed.desk, command: 'не выполнять' } }],
  ['Стол', { ...mixed, assumptions: Array(6).fill('а'.repeat(3000)) }],
] as const)('не переспрашиваем об ошибке замера, формата или лимита, случай %#', async (instruction, input) => {
  const { calls, result } = build(input, fixed, instruction);
  await expect(result).rejects.toMatchObject({ statusCode: 502 });
  expect(calls).toHaveLength(1);
});
