import { afterEach, expect, test, vi } from 'vitest';
import { generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import type { ModelCall, ProviderMessage } from '../../packages/web-model/src/go.js';

afterEach(() => { vi.unstubAllEnvs(); });

const marker = 'OPENCODE_GO_API_KEY employee@example.invalid';
const recipe = {
  kind: 'case', name: marker, size: [900, 750, 480], handle: 'bar',
  bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
};
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const mismatch = reply(recipe);
const invalid = reply({ ...recipe, bands: marker });
const rejected = (code: string) => Object.assign(new Error(marker), { code });

function build(answer: (call: ModelCall, attempt: number) => ProviderMessage, compact = true) {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const calls: ModelCall[] = [];
  const result = generateApproval({
    compact, instruction: 'Построй тумбу', requirements: { drawerRows: [2, 1] },
    signal: new AbortController().signal, images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }],
    invoke: async call => {
      calls.push(call);
      return answer(call, calls.length);
    },
  });
  return { calls, result };
}

test.each([
  ['ошибку схемы', invalid, /расположение секций/iu],
  ['неверный JSON', { role: 'assistant', content: marker }, /JSON/u],
  ['превышение лимита', reply('x'.repeat(512 * 1024)), /лимит/iu],
] as const)('после расхождения рядов показываем %s последнего ответа', async (_, last, reason) => {
  const { calls, result } = build((call, attempt) => {
    if (call.outputValidator!.validate(attempt === 1 ? mismatch : last)) throw new Error('Ответ ошибочно принят');
    throw rejected('MODEL_INVALID');
  });
  const error = await result.catch((failure: unknown) => failure);
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1].messages)).not.toContain(marker);
  expect(error).toMatchObject({ statusCode: 502, message: expect.stringMatching(reason) });
  expect(String(error)).not.toMatch(/сверху вниз|employee|OPENCODE|bands|MODEL_INVALID|Верни полный/iu);
});

test('новая проверка внутри вызова отменяет и прежнее расхождение, и запрос уточнения', async () => {
  const { calls, result } = build(call => {
    call.outputValidator!.validate(mismatch);
    return invalid;
  });
  await expect(result).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/расположение секций/iu) });
  expect(calls).toHaveLength(1);
});

const desk = {
  ...recipe, kind: 'desk', size: [1500, 750, 650], top: 'flush',
  desk: { pedestal: 'left', pedestalWidth: 430, support: 'panel' }, colors: { inside: '#FFCCAA' },
};
const band = { columns: [{ type: 'drawers' }] };
const bandWithColor = (colors: Record<string, string>) => ({ ...band, colors: { front: '#447799', ...colors } });
test.each([
  ['свес столешницы', { desk: { ...desk.desk, top: 'overhang' } },
    /свес столешницы.+выступать за край корпуса/iu],
  ['цвет внутри второй секции', { bands: [band, bandWithColor({ inside: '#001122' })] },
    /цвет внутри секции.+внутри изделия/iu],
  ['цвет внутри нескольких секций', { bands: [bandWithColor({ inside: '#001122' }), bandWithColor({ inside: '#334455' })] },
    /цвет внутри секции.+внутри изделия/iu],
  ['нет цвета фасада', { bands: [band, { ...band, colors: desk.colors }] }, /цвет фасада/iu],
  ['неверный цвет фасада', { bands: [bandWithColor({ ...desk.colors, front: marker })] }, /цвет фасада/iu],
  ['другое поле стола', { desk: { ...desk.desk, topOther: marker } }, /отдельным изделием/iu],
  ['другое поле секции', { bands: [bandWithColor({ insideOther: marker })] }, /расположение секций/iu],
] as const)('поясняем ошибку по точному имени поля, %s', async (_, fields, reason) => {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const invoke = vi.fn(async () => reply({ ...desk, ...fields }));
  const failure = await generateApproval({
    compact: true, instruction: 'Письменный стол с тумбой', signal: new AbortController().signal,
    images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }], invoke,
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({ statusCode: 502, message: expect.stringMatching(reason) });
  expect(String(failure)).not.toMatch(/employee|OPENCODE|bands|desk|inside|top|#/iu);
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each(['По фото', 'Письменный стол с тумбой'])('при единственном повторе свеса просим уточнить конструкцию, %s', async instruction => {
  vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
  const invoke = vi.fn(async () => reply({ ...desk, desk: { top: desk.top } }));
  await expect(generateApproval({
    compact: true, instruction, signal: new AbortController().signal,
    images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }], invoke,
  })).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/конструкцию стола/iu) });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('параметры стола у отдельной тумбы не требуют уточнять свес', async () => {
  const { calls, result } = build(() => reply({ ...recipe, top: 'flush', desk: { top: 'flush' } }));
  await expect(result).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/параметры стола/iu) });
  expect(calls).toHaveLength(1);
});

test('итоговая ошибка раскладки сохраняет реальные значения последнего ответа', async () => {
  const { calls, result } = build((call, attempt) => {
    if (attempt === 1) return mismatch;
    call.outputValidator!.validate(invalid);
    return reply({ ...recipe, bands: [{ columns: [{ type: 'drawers', across: 3 }] }] });
  });
  await expect(result).rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/сверху вниз.+по модели 3/iu) });
  expect(calls).toHaveLength(2);
});

test('лимит провайдера после проверки не запускает повтор', async () => {
  const { calls, result } = build(call => {
    call.outputValidator!.validate(mismatch);
    throw rejected('PROVIDER_RATE_LIMIT');
  });
  await expect(result).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/лимит запросов/iu) });
  expect(calls).toHaveLength(1);
});

test('без результата последней проверки не подставляем отказ из прошлой попытки', async () => {
  const { calls, result } = build((_, attempt) => {
    if (attempt === 1) return mismatch;
    throw rejected('MODEL_INVALID');
  });
  await expect(result).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/недоступна/iu) });
  expect(calls).toHaveLength(2);
});

test('для полной модели учитываем ошибку последнего из трёх ответов', async () => {
  const spec = { name: 'Тумба', size: recipe.size, cabinets: [
    { id: 'cab', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] },
  ] };
  const { calls, result } = build((_, attempt) => reply({ spec: attempt < 3 ? spec : { ...spec, cabinets: marker } }), false);
  await expect(result).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/три попытки/iu) });
  expect(calls).toHaveLength(3);
});
