import { afterEach, describe, expect, it, vi } from 'vitest';
import { explicitEnvelope, statedCaseworkDepthDatum } from '../src/dimensions.js';
import { planWebTurn, webSpecSchema } from '../src/index.js';

it('оставляет подписанный размер корпуса с закрытыми фасадами точным и отличает размер фасада',()=>{
  expect(explicitEnvelope('Размеры корпуса с закрытыми фасадами 425 × 695 × 520 мм. Оцените выемки по фото.'))
    .toEqual({width:425,height:695,depth:520});
  expect(explicitEnvelope('Глубина корпуса с навешенным фасадом 520 мм.')).toEqual({depth:520});
  expect(explicitEnvelope('Фасады корпуса. Размеры фасада 425 × 695 × 16 мм.')).toEqual({});
});

it('не переносит уточнение другой оси или упоминание ручек на глубину',()=>{
  expect(statedCaseworkDepthDatum('Шкаф с ручками 800 × 950 × 550 мм.')).toBeUndefined();
  expect(statedCaseworkDepthDatum('Глубина 550 мм и ширина изделия 800 мм, включая выступающую фурнитуру.')).toBeUndefined();
  expect(statedCaseworkDepthDatum('Высота шкафа 950 мм. Вылет ручек 22 мм.')).toBeUndefined();
  expect(statedCaseworkDepthDatum('Глубина корпуса 550 мм. Учитывайте фурнитуру при закупке.')).toBe('closed-panels');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe('Явные габариты в задании', () => {
  it('переносит десятичную запятую до преобразования в число и сохраняет дробные миллиметры', () => {
    expect(explicitEnvelope('Высота 1,001 м')).toEqual({ height: 1001 });
    expect(explicitEnvelope('Ширина 100.02 см')).toEqual({ width: 1000.2 });
    expect(explicitEnvelope('Габарит изделия 1,001 × 1,001001 × 0,501 м'))
      .toEqual({ width: 1001, height: 1001.001, depth: 501 });
  });

  it('распознаёт нарочито разный порядок осей и не заменяет глубину корпуса глубиной фрезы', () => {
    expect(
      explicitEnvelope(
        'Корпус Ш1050 × В225 × Г400 мм, глубина фрезеровки 3,2 мм.',
      ),
    ).toEqual({ width: 1050, height: 225, depth: 400 });
    expect(
      explicitEnvelope('Габарит корпуса 105 × 40 × 22,5 см (Ш × Г × В).'),
    ).toEqual({ width: 1050, height: 225, depth: 400 });
    expect(explicitEnvelope('Измени только глубину корпуса = 400 мм.')).toEqual(
      { depth: 400 },
    );
    expect(explicitEnvelope('Сечение фрезы 18 × 10 × 3 мм.')).toEqual({});
  });
  it('не даёт модели превратить заданные 400 миллиметров в 420 при корректировке визуализации', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'controlled-test');
    const fake = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'e1',
                    type: 'function',
                    function: {
                      name: 'furniture_resize',
                      arguments: JSON.stringify({ id: 'case', depth: 420 }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fake);
    const initial = webSpecSchema.parse({
      version: 1,
      name: 'Консоль',
      modules: [
        {
          id: 'case',
          name: 'Корпус',
          width: 1050,
          height: 225,
          depth: 420,
          y: 580,
        },
      ],
    });
    const turn = await planWebTurn({
      text: 'Измени только глубину корпуса = 400 мм.',
      images: [],
      history: [],
      current: initial,
    });
    expect(turn.kind).toBe('propose');
    if (turn.kind === 'propose') {
      expect(turn.spec.modules[0].depth).toBe(400);
      expect(turn.spec.modules[0].height).toBe(225);
    }
    expect(JSON.parse(fake.mock.calls[0][1].body).reasoning_effort).toBe('max');
  });
});
