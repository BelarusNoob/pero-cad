import { afterEach, expect, test, vi } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';

afterEach(() => { vi.unstubAllEnvs(); });

function buildDesk(instruction: string, perpendicular = false, dimensions: Record<string, unknown> = {}) {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const observation = {
    kind: 'desk', name: 'Письменный стол', size: [1500, 750, 650],
    desk: { pedestal: 'left', support: 'panel', perpendicular, ...dimensions },
    bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
  };
  return generateApproval({
    instruction, compact: true, signal: new AbortController().signal,
    images: [{ name: 'desk.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }],
    invoke: async () => ({ role: 'assistant', content: JSON.stringify(observation) }),
  });
}

test.each([
  'Стол с тумбой. Ширина всего изделия вместе с тумбой 1800 мм, полная глубина 1600 мм, высота 756 мм',
  'Стол. Ширина стола с тумбой 1800 мм, глубина всего стола вместе с тумбой 1600 мм, высота изделия с тумбой 756 мм',
  'Стол. Ширина вместе с тумбой 1800 мм. Общая глубина вместе с тумбой 1600 мм. Высота вместе с тумбой 756 мм',
  'Стол. Ширина изделия, включая тумбу, 1800 мм. Полная глубина включая тумбу 1600 мм. Высота стола, включая тумбу, 756 мм',
])('габарит вместе с тумбой перекрывает другую оценку модели в «%s»', async instruction => {
  const { scene, spec, answer } = await buildDesk(instruction, true);
  expect(scene.size).toEqual([1800, 756, 1600]);
  expect(scene.dimensionSources).toMatchObject({ width: 'confirmed', height: 'confirmed' });
  expect(spec.confirmedOverallDepth).toBe(1600);
  expect(answer).not.toContain('не применены');
});

test('замеры тумбы и всего стола вместе с ней применяются независимо', async () => {
  const { scene } = await buildDesk('Стол. Ширина тумбы 385 мм, ширина стола вместе с тумбой 1680 мм');
  expect(scene.size).toEqual([1680, 750, 650]);
  const side = scene.parts.find(p => p.id === 'left.b1.right')!;
  expect(side.center[0] + side.size[0] / 2).toBe(385);
});

test.each([
  'Стол с поперечной тумбой. Высота тумбы 615 мм, глубина столешницы 520 мм',
  'Стол. Тумба шириной 395 мм и высотой 61,5 см. Глубина прямой столешницы 52 см',
])('отдельные замеры для поперечной тумбы и прямой столешницы в «%s»', async instruction => {
  const { scene, answer } = await buildDesk(instruction, true);
  expect(scene.size).toEqual([1500, 750, 650]);
  expect(scene.parts.find(p => p.id === 'top')?.size[2]).toBe(520);
  const lid = scene.parts.find(p => p.id === 'left.lid')!;
  expect(lid.center[1] + lid.size[1] / 2).toBe(615);
  expect(answer).not.toContain('не применены');
});

test.each([
  'Стол. Высота тумбы 735 мм',
  'Стол. Глубина столешницы 680 мм',
  'Стол. Высота тумбы 615 мм, высота тумбы 595 мм',
  'Стол. Глубина столешницы 490 мм и глубина столешницы 515 мм',
  'Стол с тумбой высотой 600 мм и высотой 610 мм',
  'Стол. Столешница глубиной 490 мм, глубиной 515 мм',
])('несовместимые замеры поперечной конструкции отклоняются в «%s»', async instruction => {
  await expect(buildDesk(instruction, true)).rejects.toMatchObject({ statusCode: 502 });
});

test('замер высоты обычной тумбы приоритетнее оценки, об отдельной глубине столешницы предупреждаем', async () => {
  const { scene, answer } = await buildDesk('Стол. Высота тумбы 615 мм. Глубина столешницы 520 мм', false,
    { pedestalHeight: 545 });
  expect(scene.size).toEqual([1500, 750, 650]);
  const cap = scene.parts.find(p => p.id === 'left.cap')!;
  expect(cap.center[1] + cap.size[1] / 2).toBe(615);
  expect(answer).not.toMatch(/тумбы.*615 мм/iu);
  expect(answer).toMatch(/столешницы.*520 мм/iu);
});

test.each([717, 718, 719, 725])('не подменяем несовместимый замер тумбы %i мм более подходящим', async height => {
  await expect(buildDesk('Стол высотой 750 мм. Высота тумбы ' + height + ' мм', false, { thickness: 30 }))
    .rejects.toMatchObject({ statusCode: 502 });
});

test('при крыле отдельную высоту обычной тумбы оставляем в предупреждениях', async () => {
  const { answer } = await buildDesk('Стол с левым крылом. Высота тумбы 600 мм', false,
    { wing: 'left', wingWidth: 515, topDepth: 430 });
  expect(answer).toMatch(/тумбы.*600 мм/iu);
});

test.each([
  'Письменный стол. Тумба шириной 380 мм, глубиной 530 мм и высотой 600 мм',
  'Стол с тумбой шириной 380 мм, глубиной до фасадов 530 мм и высотой 600 мм',
  'Стол с тумбой шириной 380 мм',
  'Стол. Тумба 38 см в ширину',
])('замеры тумбы не подтверждают габариты стола в описании «%s»', async instruction => {
  const { scene, spec } = await buildDesk(instruction);
  expect(scene.size).toEqual([1500, 750, 650]);
  expect(scene.dimensionSources).toEqual({ width: 'assumed', height: 'assumed', depth: 'assumed' });
  expect(spec.confirmedOverallDepth).toBeUndefined();
  expect(spec.confirmedFrontDepth).toBeUndefined();
  const side = scene.parts.find(part => part.id === 'left.b1.right')!;
  expect(side.center[0] + side.size[0] / 2).toBe(380);
});

test('замер опоры не заменяет габарит и отмечен как непроверенный', async () => {
  const { scene, answer } = await buildDesk('Стол с опорой высотой 695 мм и тумбой');
  expect(scene.size).toEqual([1500, 750, 650]);
  expect(answer).toMatch(/опор\p{L}*.*высот\p{L}* 695 мм/iu);
});

test.each([
  'Стол шириной 1600 мм с тумбой шириной 38 см, глубиной 530 мм и высотой 600 мм. Высота стола 740 мм, глубина стола 680 мм',
  'Стол 1600×740×680 мм. Тумба 380×530×600 мм (Ш × Г × В)',
  'Стол. Ширина тумбы 380 мм, глубина тумбы 530 мм, высота тумбы 600 мм. Габариты стола 1600×740×680 мм',
])('тумба получает свои ширину и высоту, о глубине есть предупреждение в «%s»', async instruction => {
  const { scene, spec, answer } = await buildDesk(instruction);
  expect(scene.size).toEqual([1600, 740, 680]);
  expect(spec.confirmedOverallDepth).toBe(680);
  expect(scene.dimensionSources).toMatchObject({ width: 'confirmed', height: 'confirmed' });
  const side = scene.parts.find(part => part.id === 'left.b1.right')!;
  expect(side.center[0] + side.size[0] / 2).toBe(380);
  expect(answer).toMatch(/тумб.*глубин\p{L}* 530 мм/iu);
  expect(answer).not.toMatch(/тумб.*высот\p{L}* 600 мм/iu);
  const cap = scene.parts.find(part => part.id === 'left.cap')!;
  expect(cap.center[1] + cap.size[1] / 2).toBe(600);
});

test.each([
  'Стол с тумбой шириной 380 мм. Ширина тумбы 410 мм.',
  'Стол с тумбой шириной 380 мм и шириной 410 мм',
])('две разные ширины тумбы требуют уточнения в «%s»', async instruction => {
  await expect(buildDesk(instruction))
    .rejects.toMatchObject({ message: expect.stringMatching(/уточните.*тумб/iu) });
});
