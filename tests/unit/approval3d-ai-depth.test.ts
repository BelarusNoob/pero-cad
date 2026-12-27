import { afterEach, expect, test, vi } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';

afterEach(() => { vi.unstubAllEnvs(); });

function buildDesk(instruction: string) {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const observation = {
    kind: 'desk', name: 'Письменный стол', size: [1500, 750, 650],
    desk: { pedestal: 'left', support: 'panel' },
    bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
  };
  return generateApproval({
    instruction, compact: true, signal: new AbortController().signal,
    images: [{ name: 'desk.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }],
    invoke: async () => ({ role: 'assistant', content: JSON.stringify(observation) }),
  });
}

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
])('тумба получает свою ширину, а про её зависимые размеры есть предупреждение в «%s»', async instruction => {
  const { scene, spec, answer } = await buildDesk(instruction);
  expect(scene.size).toEqual([1600, 740, 680]);
  expect(spec.confirmedOverallDepth).toBe(680);
  expect(scene.dimensionSources).toMatchObject({ width: 'confirmed', height: 'confirmed' });
  const side = scene.parts.find(part => part.id === 'left.b1.right')!;
  expect(side.center[0] + side.size[0] / 2).toBe(380);
  expect(answer).toMatch(/тумб.*глубин\p{L}* 530 мм/iu);
  expect(answer).toMatch(/тумб.*высот\p{L}* 600 мм/iu);
});

test.each([
  'Стол с тумбой шириной 380 мм. Ширина тумбы 410 мм.',
  'Стол с тумбой шириной 380 мм и шириной 410 мм',
])('две разные ширины тумбы требуют уточнения в «%s»', async instruction => {
  await expect(buildDesk(instruction))
    .rejects.toMatchObject({ message: expect.stringMatching(/уточните.*тумб/iu) });
});
