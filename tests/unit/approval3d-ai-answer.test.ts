import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkApproval, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';

beforeEach(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const signal = new AbortController().signal;
function fromPhoto(recipe: unknown, instruction: string) {
  return generateApproval({
    compact: true, instruction, signal, images: [{ name: 'photo.jpg', mime: 'image/jpeg', data: '/9j/2Q==' }],
    invoke: async () => ({ role: 'assistant', content: JSON.stringify(recipe) }),
  });
}

const wardrobe = {
  kind: 'case', name: 'Шкаф', size: [1600, 2400, 420],
  bands: [
    { columns: [{ type: 'left', count: 1 }, { type: 'pair' }, { type: 'pair' }] },
    { columns: [{ type: 'open' }, { type: 'pair' }, { type: 'open' }] },
    { columns: Array(3).fill({ type: 'drawers', count: 4 }) },
  ],
};

const measured = 'Шкаф. Ширина 1600 мм, полная глубина 420 мм, высота 2400 мм';
const desk = {
  kind: 'desk', name: 'Стол', size: [1800, 756, 1600],
  desk: { perpendicular: true, pedestal: 'right', support: 'splayed' },
  bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
  view: { azimuth: 0.7, elevation: 0.32 },
};

test('ответ разделяет состав сцены, допущения и вопросы, не дублируя их и не меняя исходные строки', async () => {
  const assumptions = ['За дверцами по одной полке.', 'За дверцами по одной полке.'];
  const questions = ['Сколько нужно полок?', 'Сколько нужно полок?'];
  const { answer, spec } = await fromPhoto({ ...wardrobe, assumptions, questions }, measured);
  expect(answer).toContain('1600 × 420 × 2400 мм (Ш × Г × В)');
  expect(answer).toContain('В модели 7 створок и 12 ящиков.');
  expect(answer.split('\n\n').slice(1)).toEqual([
    'Допущения\nЗа дверцами по одной полке.', 'Что уточнить\nСколько нужно полок?',
  ]);
  expect(spec).toMatchObject({ assumptions, questions });
  expect(checkApproval(spec).answer).toBe(answer);
});

test('при известных габаритах скрытое наполнение остаётся предложением только в черновике по фото', async () => {
  const { answer, spec } = await fromPhoto(wardrobe, measured);
  expect(answer).toContain('Допущения\nВнутреннее наполнение предложено для согласования.');
  expect(answer).toContain('Что уточнить\nПодходит ли предложенное наполнение?');
  expect(answer.match(/\?/gu)).toHaveLength(1);
  expect(checkApproval({ ...spec, assumptions: [], questions: [] }).answer).not.toMatch(/Допущения|Что уточнить/u);
  const open = await fromPhoto({ ...wardrobe, bands: [{ columns: [{ type: 'open' }] }] }, measured);
  expect(open.answer).not.toMatch(/наполнен|створк|ящик/iu);
});

test('оценочные размеры не повторяются в допущениях и вопросах', async () => {
  const { answer } = await fromPhoto({ ...wardrobe, bands: [
    { columns: [{ type: 'left' }, { type: 'drawers', count: 2 }] },
  ] }, 'Шкаф. Ширина 1600 мм');
  expect(answer).toContain('1600 × ≈420 × ≈2400 мм');
  expect(answer).toContain('В модели 1 створка и 2 ящика.');
  expect(answer.match(/420|2400/gu)).toHaveLength(2);
  expect(answer.match(/\?/gu)).toHaveLength(1);
});

test('вид на ящики поперечной тумбы меняет сторону при переносе', async () => {
  const right = await fromPhoto(desk, 'Стол с поперечной тумбой справа');
  expect(right.scene).toMatchObject({ view: { azimuth: -0.7 } });
  const left = await generateApproval({
    compact: true, instruction: 'Перенеси тумбу налево', signal, images: [],
    previous: right.spec, recipe: right.recipe,
    invoke: async () => { throw new Error('Вызов модели при переносе тумбы'); },
  });
  expect(left.scene).toMatchObject({ view: { azimuth: 0.7 } });
});

test('прямой стол и явно запрошенные виды сохраняют заданный ракурс', async () => {
  const straight = { ...desk, size: [1800, 756, 700], desk: { ...desk.desk, perpendicular: false } };
  expect((await fromPhoto(straight, 'Стол')).scene).toMatchObject({ view: desk.view });
  expect((await fromPhoto(desk, 'Покажи стол снаружи')).scene).toMatchObject({ view: desk.view });
  const view = { azimuth: 3.1, elevation: 0.2 };
  expect((await fromPhoto({ ...desk, view }, 'Стол. Вид сзади')).scene).toMatchObject({ view });
});

test('выбор стороны тумбы не отключает проверку данных ракурса', async () => {
  const view = { ...desk.view, unknown: true };
  await expect(fromPhoto({ ...desk, view }, 'Стол')).rejects.toMatchObject({ statusCode: 502 });
});
