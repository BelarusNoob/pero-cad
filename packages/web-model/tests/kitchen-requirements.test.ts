import { describe, expect, it } from 'vitest';
import { kitchenRunSchema } from '../src/kitchen-layout.js';
import { ordinaryDrawers, requiredDrawerCount, requiredPulloutColumnWidth, signedShowcaseLighting, soleDrawerRow } from '../src/kitchen-requirements.js';

const card = (requirements: string[]) => ({ role: 'specification' as const, requirements });

describe('Явное количество обычных выдвижных ящиков', () => {
  it('сверяет два написания одной комплектации и сохраняет точное число из карточки ТЗ', () => {
    const facts = card([
      'Наполнение нижнего яруса: 4 выдвижных ящика; 1 лоток для приборов; 2 сушки нижнего крепления в ящиках; выдвижной блок с 2 мусорными вёдрами.',
      'ВЫДВИЖНЫЕ ЯЩИКИ BOYARD — 4 шт.',
      'Выдвижная высокая колонна 350 мм. Подъёмный фасад. Выдвижная секция под кофемашину.',
    ]);
    expect(requiredDrawerCount('Соберите кухню по фото и ТЗ', [facts])).toBe(4);
    expect(requiredDrawerCount('Нужна кухня с четырьмя обычными ящиками', [])).toBe(4);
    expect(requiredDrawerCount('Поставьте 6 шт. выдвижных ящиков', [])).toBe(6);
    expect(requiredDrawerCount('Количество обычных ящиков — 5 шт.', [])).toBe(5);
    expect(soleDrawerRow('Соберите кухню по фото и ТЗ',[facts])).toBe('lower');
  });

  it('берёт буквальное требование из карточки, а не оценку по виду', () => {
    const guessed = { role: 'layout' as const, requirements: ['Видно 7 выдвижных ящиков'] };
    const mixed = { role: 'mixed' as const, requirements: ['По фото кажется, что 6 ящиков', 'ТЗ: выдвижные ящики — 4 шт.'] };
    expect(requiredDrawerCount('', [guessed])).toBeUndefined();
    expect(requiredDrawerCount('', [guessed, mixed])).toBe(4);
  });

  it.each([
    'Установить по 2 ящика в каждом шкафу', 'Ящики — 3 шт. на каждый модуль', 'В каждом шкафу нужны 2 ящика',
    'От 4 до 6 выдвижных ящиков', 'Количество ящиков 3–5', '3 или 4 ящика', 'Не больше 4 ящиков',
    'Вариант с 4 ящиками', 'Можно сделать 4 выдвижных ящика', 'Ящики 350 мм', 'Ящики: 4,5',
    'Мусорный блок с 2 выдвижными ящиками', '2 ящика для сортировки отходов', '2 выдвижных ящика в высокой колонне',
    'Секция кофемашины: 1 выдвижной ящик', '2 корзины или 2 отсортированных ящика с вёдрами',
    'Слева 2 ящика и справа 2', 'В нижнем ряду 2 ящика; на острове 2 ящика',
  ])('не считает неоднозначную запись «%s» проверенным суммарным числом', phrase => {
    expect(requiredDrawerCount(phrase, [])).toBeUndefined();
  });

  it('понимает явный итог при разбивке и отклоняет противоречивые количества', () => {
    expect(requiredDrawerCount('Суммарно: 4 ящика. В каждом шкафу по 2 ящика.', [])).toBe(4);
    expect(requiredDrawerCount('4 ящика', [card(['6 выдвижных ящиков'])])).toBeUndefined();
    expect(requiredDrawerCount('Всего 6 ящиков. В нижнем ряду 4 ящика, на острове 2 ящика.', [])).toBe(6);
  });

  it('считает обработанные зоны и единственное наследование без повторов или включения колонн', () => {
    const run = kitchenRunSchema.parse({ runId: 'lower', modules: [
      { id: 'flat', name: 'Ящики по умолчанию', kind: 'drawers', width: 650 },
      { id: 'mixed', name: 'Двери и ящики', kind: 'doors', width: 700, doors: 1, drawers: 2 },
      { id: 'same', name: 'Дублированный счётчик секции', kind: 'drawers', width: 650, drawers: 4, zones: [
        { id: 'draw', name: 'Ящики', kind: 'drawers', drawers: 4, height: 620 },
        { id: 'open', name: 'Открытая часть', kind: 'open', height: 750 },
      ] },
      { id: 'inherited', name: 'Счётчик на шкафу', kind: 'drawers', width: 650, drawers: 5, zones: [
        { id: 'draw', name: 'Ящики', kind: 'drawers', height: 1100 },
        { id: 'coffee', name: 'Подставка', kind: 'appliance', height: 520, equipment: { kind: 'coffee-machine', slideOut: true } },
      ] },
      { id: 'pantry', name: 'Выдвижная колонна', kind: 'pullout', width: 375, shelves: 4, hardware: [
        { name: 'Направляющие', quantity: 4 },
      ] },
    ] });
    expect(ordinaryDrawers(run)).toBe(14);
  });
});

describe('Явная ширина выдвижной колонны', () => {
  it('берёт подписанную ширину из замера или речи', () => {
    const note = { ...card([]), measured: [{ label: 'Ширина высокой выдвижной колонны', mm: 375 },
      { label: 'Высота выдвижной колонны', mm: 2200 }] };
    expect(requiredPulloutColumnWidth('', [note])).toBe(375);
    expect(requiredPulloutColumnWidth('Выдвижная высокая колонна шириной 400 мм', [])).toBe(400);
    expect(requiredPulloutColumnWidth('Выдвижная колонна шириной 42,5 см', [])).toBe(425);
    expect(requiredPulloutColumnWidth('Ширина пенала-карго — 0.375 м.', [note])).toBe(375);
    expect(requiredPulloutColumnWidth('Ширина выдвижной колонны — 400 мм', [note])).toBeUndefined();
    expect(requiredPulloutColumnWidth('', [{ ...note, role: 'layout' }])).toBeUndefined();
    expect(requiredPulloutColumnWidth('Выдвижная колонна высотой 2200 мм', [])).toBeUndefined();
    expect(requiredPulloutColumnWidth('',[card(['Наполнение: выдвижная высокая колонна 350 мм; подъёмный фасад.'])])).toBe(350);
    expect(requiredPulloutColumnWidth('',[card(['Пенал-карго: ширина 425 мм.'])])).toBe(425);
    expect(requiredPulloutColumnWidth('',[card(['Высокое карго — 365 мм.'])])).toBe(365);
    expect(requiredPulloutColumnWidth('Выдвижная колонна 225 мм от стены.',[])).toBeUndefined();
    expect(requiredPulloutColumnWidth('Без выдвижного пенала 425 мм.',[])).toBeUndefined();
    expect(requiredPulloutColumnWidth('Карго в нижнем ряду шириной 150 мм.',[])).toBeUndefined();
  });
});

it('применяет написанную температуру к подписанному верхнему остеклению',()=>{
  expect(signedShowcaseLighting('',[card(['Верхние фасады пеналов','Стекло графит в алюминиевой раме','Подсветка LED 3000К',
    'Столешница','Подсветка рабочей зоны LED 4000К'])])).toBe(3000);
  expect(signedShowcaseLighting('',[card(['Столешница','Подсветка рабочей зоны LED 4000К'])])).toBeUndefined();
});
