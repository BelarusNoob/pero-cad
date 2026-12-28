import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseRequirements, checkRequirementText, requirementPrompt } from '../../apps/api/src/web/approval3d-requirements.js';
import { assertLegCount, deskSupportInstruction } from '../../apps/api/src/web/approval3d-support-input.js';

const legs = { kind: 'legs', side: 'right' } as const;

test('принимает только способ и необязательную сторону, без статуса от модели', () => {
  for (const kind of ['panel', 'metal', 'legs', 'splayed', 'pedestals', 'wall']) {
    assert.deepEqual(parseRequirements({ deskSupport: { kind } }), { deskSupport: { kind } });
  }
  for (const deskSupport of [null, [], 1, 'panel', { kind: 'none' }, { ...legs, confirmed: true },
    { ...legs, status: 'confirmed' }, { ...legs, side: 'right ' }, { ...legs, side: null }, { side: 'left' }])
    assert.throws(() => parseRequirements({ deskSupport }), { statusCode: 400 });
  assert.match(requirementPrompt({ deskSupport: legs }), /ножки справа/iu);
});

test('выделяет отдельную явную команду и сохраняет незатронутую часть задания', () => {
  for (const [command, kind, side] of [
    ['Справа поставь две ножки', 'legs', 'right'],
    ['Поставь справа опору из плиты', 'panel', 'right'],
    ['Слева металлическая рама', 'metal', 'left'],
    ['Подтверждаю наклонные опоры с обеих сторон', 'splayed', 'both'],
    ['Стол с двумя тумбами', 'pedestals', 'both'],
    ['Стол на двух тумбах', 'pedestals', 'both'],
    ['Закрепи столешницу справа к стене', 'wall', 'right'],
    ['Подвесная столешница', 'wall', undefined],
  ]) assert.deepEqual(deskSupportInstruction(command!), { instruction: '', deskSupport: { kind, ...(side && { side }) } });
  assert.deepEqual(deskSupportInstruction('Ширина 1320 мм, справа две ножки.'), {
    instruction: 'Ширина 1320 мм', deskSupport: legs,
  });
  assert.deepEqual(deskSupportInstruction('Справа две ножки', { kind: 'legs' }), { instruction: '', deskSupport: legs });
});

test('не подписывает догадки, вопросы, отрицания и указания про тумбу', () => {
  for (const instruction of ['Столешница у стены', 'Справа ножек не видно', 'Кресло закрывает стойку',
    'Подвесная тумба', 'Стол без ножек', 'Две ножки у тумбы', 'Ножки тумбы справа', 'Рамка фасада справа',
    'Возможно, справа две ножки', 'Справа две ножки?', 'Если справа две ножки, покрась их', 'Стол без опоры',
    'Комод на четырёх ножках', 'Не ставь ножки справа', 'Справа нет ножек', 'Перекрась ножки справа в белый'])
    assert.deepEqual(deskSupportInstruction(instruction), { instruction });
});

test('требует уточнить противоречивый выбор и неподдерживаемый тип', () => {
  for (const instruction of ['Поставь справа одну ножку', 'Справа ножки или рама', 'Либо ножки, либо рама',
    'Справа две ножки, справа опора из плиты', 'Поставь справа металлическую раму', 'Две ножки слева'])
    assert.throws(() => checkRequirementText(instruction, { deskSupport: legs }), { statusCode: 422 });
});

test('явные решения в описании стола не теряют тумбу, габарит и ракурс', () => {
  for (const [command, rest, kind, side] of [
    ['Стол с тумбой слева, справа две ножки', 'Стол с тумбой слева', 'legs', 'right'],
    ['Стол с тумбой слева и опорой из плиты справа', 'Стол с тумбой слева', 'panel', 'right'],
    ['Опора столешницы справа — металлическая рама', '', 'metal', 'right'],
    ['Столешница закреплена на стене справа', '', 'wall', 'right'],
    ['Справа крепление к стене', '', 'wall', 'right'],
    ['Сделай стол на четырёх ножках', 'Стол', 'legs', 'both'],
    ['Слева поставь наклонную опору', '', 'splayed', 'left'],
  ]) assert.deepEqual(deskSupportInstruction(command!), { instruction: rest, deskSupport: { kind, side } });
});

test('число ножек, условные слова и чужие решения не превращаются в подпись сотрудника', () => {
  for (const instruction of ['Стол с тумбой справа, две ножки у тумбы', 'Кресло на четырёх ножках',
    'Подвесная полка, крепление к стене', 'У комода слева ручки и ножки', 'Тумба, две ножки справа',
    'Предполагаю, справа ножки', 'По-моему, справа ножки', 'Дизайнер говорит, справа ножки',
    'Справа две ножки, но это неточно', 'Опора из плиты не нужна', 'Нужны ли две ножки справа?'])
    assert.deepEqual(deskSupportInstruction(instruction), { instruction });
  for (const instruction of ['Стол на одной ножке', 'Поставь одну ножку по центру', 'Слева и справа по одной ножке',
    'Две ножки справа и слева', 'Справа ножки и металлическая рама', 'Справа две ножки или опора из плиты'])
    assert.throws(() => deskSupportInstruction(instruction), { statusCode: 422 });
});

test('при указании числа ножек различает способ по обеим сторонам и общее количество', () => {
  for (const instruction of ['Слева и справа по две ножки', 'По две ножки с обеих сторон', 'С обеих сторон по 2 ножки', 'Ножки слева и справа'])
    assert.deepEqual(deskSupportInstruction(instruction), { instruction: '', deskSupport: { kind: 'legs', side: 'both' } });
  assert.throws(() => deskSupportInstruction('Сделай две ножки', { kind: 'legs', side: 'both' }), { statusCode: 422 });
  assert.throws(() => deskSupportInstruction('Поставь одну ножку справа'), { statusCode: 422 });
  for (const instruction of ['На фото одна ножка, вторая скрыта', 'Ножки у тумбы', 'Столешница без ножек',
    'Стол у стены', 'Ножки у шкафа слева', 'Шкаф на ножках или цоколе'])
    assert.deepEqual(deskSupportInstruction(instruction), { instruction });
});

test('распознаёт ответ о тумбе по проверенному столу, не меняет тумбу молча', () => {
  const desk = { pedestal: 'left', side: 'right', status: 'unresolved' } as const;
  assert.deepEqual(deskSupportInstruction('Тумба слева, ножки справа', undefined, desk), { instruction: '', deskSupport: legs });
  assert.throws(() => deskSupportInstruction('Тумба справа, ножки слева', undefined, desk), { statusCode: 422 });
});

test('явная перестановка одной тумбы и прежних ножек заменяет только повторённую сторону в форме', () => {
  const prior = { ...legs, pedestal: 'left', status: 'confirmed' } as const;
  const move = 'Перенеси тумбу направо';
  for (const instruction of [move + ', ножки слева', move + ' и ножки налево']) {
    for (const form of [undefined, legs, { ...legs, side: 'left' } as const])
      assert.deepEqual(deskSupportInstruction(instruction, form, prior), {
        instruction: move, deskSupport: { ...legs, side: 'left' },
      });
    const command = deskSupportInstruction(instruction, legs, prior);
    assert.doesNotThrow(() => checkRequirementText(command.instruction, { deskSupport: command.deskSupport }));
    assert.throws(() => deskSupportInstruction(instruction, { ...legs, kind: 'panel' }, prior), { statusCode: 422 });
  }
  assert.throws(() => deskSupportInstruction(move, legs, prior), /ножки слева/iu);
  for (const instruction of [move + ', ножки справа', move + ', опора из плиты слева'])
    assert.throws(() => deskSupportInstruction(instruction, legs, prior), { statusCode: 422 });
});

test('оговорка в любой части сообщения исключает подтверждение по соседней фразе', () => {
  for (const instruction of [
    'Справа две ножки, пока не подтверждаю', 'Не уверен, справа две ножки', 'Как вариант, справа две ножки',
    'Справа две ножки. Не уверен в этом.', 'Пока не подтверждаю. Справа две ножки', 'Сомневаюсь. Справа две ножки.',
    'Опоры скрыты. Две ножки', 'Справа две ножки. Это предположение', 'Сотрудник пишет, ножки справа',
    'Пока не утверждал. Ножки справа.', 'Дизайнер считает, справа две ножки', 'По словам клиента, справа две ножки', 'Сотрудник предложил. Справа две ножки',
    'Предположение. Справа две ножки', 'Справа две ножки, это догадка', 'Справа две ножки. Нужно уточнить.',
    'Справа две ножки. Или всё-таки рама?', 'Возможно. Справа две ножки', 'Справа две ножки, но не факт',
    'На фото не видно, справа две ножки', 'Справа две ножки. Не согласовано.', 'Не знаю. Опора из плиты справа',
  ]) {
    assert.deepEqual(deskSupportInstruction(instruction), { instruction });
    assert.throws(() => deskSupportInstruction(instruction, legs), { statusCode: 422 });
  }
});

test('при наличии формы отклоняет противоположную команду до построения', () => {
  for (const note of ['Не ставь ножки справа', 'Справа не ножки, а рама', 'Ножки справа не нужны',
    'Без ножек справа', 'Справа ножек не должно быть', 'Справа ножки не ставить', 'Убери ножки справа'])
    assert.throws(() => deskSupportInstruction(note, legs), { statusCode: 422 });
  for (const note of ['Стол;две ножки', 'Стол.две ножки', 'Стол,2 ножки', 'Стол — две ножки'])
    assert.throws(() => assertLegCount(note, 'both'), { statusCode: 422 });
  assert.deepEqual(deskSupportInstruction('Перенеси тумбу направо, ножки слева и смени цвет только столешницы на #123456',
    legs, { ...legs, status: 'confirmed', pedestal: 'left' }), {
    instruction: 'Перенеси тумбу направо и смени цвет только столешницы на #123456',
    deskSupport: { ...legs, side: 'left' },
  });
});

test('явная опора без тумбы совместима с повторённым выбором, перенос стены закрыт', () => {
  const both = { kind: 'legs', side: 'both' } as const;
  assert.deepEqual(deskSupportInstruction('Стол без тумбы, с обеих сторон по две ножки', both),
    { instruction: 'Стол без тумбы', deskSupport: both });
  assert.throws(() => deskSupportInstruction('Перенеси тумбу направо, крепление к стене слева', undefined,
    { kind: 'wall', status: 'confirmed', side: 'right', pedestal: 'left' }), { statusCode: 422 });
});

test('принимает название наклонных стоек из формы и учитывает отрицание и сторону', () => {
  const right = { kind: 'splayed', side: 'right' } as const;
  const left = { ...right, side: 'left' } as const;
  assert.deepEqual(deskSupportInstruction('Наклонные стойки справа'), { instruction: '', deskSupport: right });
  assert.deepEqual(deskSupportInstruction('Поставь наклонные стойки слева'), { instruction: '', deskSupport: left });
  for (const instruction of ['Наклонные стойки справа?', 'Не ставь наклонные стойки справа',
    'Сотрудник считает, наклонные стойки справа', 'Справа ничего не ставь', 'Оставь справа свободное пространство']) {
    assert.deepEqual(deskSupportInstruction(instruction), { instruction });
    assert.throws(() => deskSupportInstruction(instruction, right), { statusCode: 422 });
  }
  assert.deepEqual(deskSupportInstruction('Справа ничего не ставь', left), { instruction: 'Справа ничего не ставь' });
  assert.throws(() => deskSupportInstruction('Поставь наклонные стойки слева', right), { statusCode: 422 });
});

test('при наличии формы проверяет отрицание всех способов опирания и отдельную стойку', () => {
  for (const [kind, commands] of [
    ['panel', ['Боковая панель справа не нужна', 'Убери боковую панель справа', 'Стол с тумбой слева, справа не ставь плиту',
      'Боковину справа убери', 'Не нужна опора из плиты', 'Справа одна стойка', 'Справа поставь 1 стойку', 'Тумба слева, справа не ставь плиту', 'Плита справа или боковина справа']],
    ['legs', ['Стол с тумбой слева, поставь одну стойку справа', 'Без ножек справа', 'Убери правые ножки', 'Стол с тумбой слева, справа ножки не нужны']],
    ['metal', ['Убери металлокаркас справа', 'Не ставь раму справа', 'Справа рама из металла не нужна', 'Не устанавливай металлокаркас справа', 'Справа не нужна металлическая опора']],
    ['splayed', ['Справа без наклонных стоек', 'Справа не ставь наклонные опоры', 'Не ставь расходящиеся ножки справа']],
    ['wall', ['Не крепи столешницу к стене', 'Не ставь настенное крепление справа', 'Не крепи столешницу справа к стене', 'Подвесной стол не нужен', 'Крепление столешницы к стене исключи']],
    ['pedestals', ['Стол не на двух тумбах', 'Убери вторую тумбу', 'Две тумбы под столешницей не нужны']],
  ] as const) {
    for (const instruction of commands) {
      const deskSupport = { kind, side: kind === 'pedestals' ? 'both' : 'right' } as const;
      assert.throws(() => deskSupportInstruction(instruction, deskSupport), { statusCode: 422 }, instruction);
    }
  }
});

test('не переносит отрицание с тумбы, замеров или другой стороны на опору столешницы', () => {
  const panel = { kind: 'panel', side: 'right' } as const;
  const requirements = { width: 1360, height: 770, depth: 620, carcassThicknessMm: 18, deskSupport: panel };
  for (const instruction of ['ЛДСП 18 мм, сохрани параметры, не меняй ручки', 'Тумба без ножек',
    'Стол с тумбой без ножек', 'Ножки тумбы не меняй', 'Толщина плиты 18 мм, не меняй ручки',
    'Не ставь боковую панель слева', 'Не меняй цвет плиты', 'Левая боковина не нужна']) {
    assert.deepEqual(deskSupportInstruction(instruction, panel), { instruction });
    assert.doesNotThrow(() => checkRequirementText(instruction, requirements), instruction);
  }
  assert.deepEqual(parseRequirements(requirements), requirements);
  assert.deepEqual(deskSupportInstruction('Боковая панель справа', panel), { instruction: '', deskSupport: panel });
});

test('явное количество с определениями не теряется при выборе типа в форме', () => {
  const splayed = { ...legs, kind: 'splayed' } as const;
  for (const note of ['Поставь одну прямую ножку справа', 'Поставь одну деревянную ножку справа',
    'Справа установи три тонких металлических ножки', 'Установи 5 ножек справа',
    'Справа поставь только одну прямую деревянную ножку', 'Справа поставь 1 тонкую прямую деревянную ножку',
    'Поставь пять тонких ножек справа', 'Справа десять ножек', 'Справа 12 металлических ножек', 'Справа четыре ножки'])
    assert.throws(() => deskSupportInstruction(note, legs), { statusCode: 422 }, note);
  for (const note of ['Поставь одну наклонную стойку справа', 'Справа две наклонные стойки',
    'Поставь 3 длинные наклонные стойки справа', 'Справа шесть наклонных стоек'])
    assert.throws(() => deskSupportInstruction(note, splayed), { statusCode: 422 }, note);
  assert.throws(() => assertLegCount('Две прямые деревянные ножки', 'both'), { statusCode: 422 });
  assert.doesNotThrow(() => deskSupportInstruction('Четыре наклонные стойки справа', splayed));
  assert.doesNotThrow(() => deskSupportInstruction('По две прямые ножки', { ...legs, side: 'both' }));
  for (const note of ['Две ножки справа', 'Справа две прямые деревянные ножки', 'Корпус 18 мм, ножки справа',
    'Высота 740 мм ножки справа', 'Ширина 1200 ножки справа', 'Корпус 18 ножки справа', 'Толщина плиты 18 мм под ножкой', 'Ширина 1200 и ножки справа',
    'У тумбы четыре короткие ножки', '4 ножки у тумбы', 'Тумба на четырёх ножках', 'У тумбы три ящика и две ножки'])
    assert.doesNotThrow(() => deskSupportInstruction(note, legs), note);
});
