import { describe, expect, it } from 'vitest';
import { cleanCardLines, printedEnvelopes, finishSampleNote } from '../src/fast-sources.js';
import { printedSheetStock } from '../src/fast-stock.js';
import { storageOrder } from '../src/storage-order.js';
import { specifiedStorageInventory } from '../src/storage-inventory.js';
import type { SourceNote } from '../src/reference-context.js';

const card = (image: number, requirements: string[]): SourceNote => ({
  image, requirements, role: 'specification', subject: 'Материалы', layout: [], measured: [], uncertainty: [], transcribed: true,
});

describe('размеры и маркировка из технической карточки', () => {
  it('сохраняет обе одноразмерные секции и объединяет повторное упоминание той же секции', () => {
    const row = 'Левый блок — 600 × 720 × 400 мм. Правый блок — 600 × 720 × 400 мм.';
    expect(printedEnvelopes([row, row])).toEqual(Array(2).fill({ widthMm: 600, heightMm: 720, depthMm: 400 }));
  });

  it('читает явный порядок осей и десятичные размеры в сантиметрах', () => {
    expect(printedEnvelopes(['Шкаф (Ш×Г×В) — 60.5 × 40 × 72,4 см.'])).toEqual([
      { widthMm: 605, depthMm: 400, heightMm: 724 },
    ]);
  });

  it('отличает размер отдельной полки от габарита корпуса', () => {
    const [note] = cleanCardLines(['Корпус: ЛДСП. Полка 1050х250х30 мм.']);
    expect(note).toContain('1050 × 250 × 30');
    expect(printedEnvelopes([note])).toEqual([]);
  });

  it('восстанавливает код каталога при совпадении номера и названия декора', () => {
    expect(cleanCardLines(['Фасад: ЛДСП EGGER H3157 5712 «Дуб Виченца».'])[0]).toContain('EGGER H3157 ST12');
    expect(cleanCardLines(['Фасад: ЛДСП EGGER H3157 5712 «другой декор».'])[0]).toContain('EGGER H3157 5712');
  });

  it('читает материал корпуса и задней стенки из таблицы без двоеточий', () => {
    const rows = cleanCardLines(['Спецификация шкафа', 'Корпус Белая ЛДСП, 16 мм',
      'Спинка Белая ХДФ, 3 мм, накладная', 'Наполнение Одна общая полка из ЛДСП 16 мм']);
    expect(storageOrder('', [card(3, rows)])).toMatchObject({ boardMaterial: 'board-white', backMaterial: 'back-white' });
    expect(specifiedStorageInventory('', [card(3,rows)])).toMatchObject({shelves:1});
    expect(printedSheetStock('МДФ «Антрацит», 18 мм', ['front'])).toBe('front-graphite');
  });

  it('сохраняет разные назначения нескольких карточек и не обобщает противоречащие декоры', () => {
    const casing = card(1, ['Корпус: белая ЛДСП 16 мм']);
    const front = card(2, ['Фасады: МДФ Антрацит 18 мм']);
    expect(storageOrder('', [casing, front])).toMatchObject({ boardMaterial: 'board-white', frontMaterial: 'front-graphite' });
    expect(storageOrder('', [casing, card(2, ['Корпус: ЛДСП Графит 18 мм'])]).boardMaterial).toBeUndefined();
    expect(printedSheetStock('ЛДСП Белый Норвежский 16 мм', ['board'])).toBeUndefined();
  });
  it('привязывает подписанную отделку к указанной детали, сохраняя остальные требования карточки', () => {
    const swatch = finishSampleNote(2,['Образец лицевой поверхности','МДФ «Антрацит», 18 мм'],'IMG_005.JPG')!;
    expect(swatch).toMatchObject({role:'detail',image:2,transcribed:true});
    const body = card(3,['Корпус Белая ЛДСП, 16 мм','Спинка Белая ХДФ, 3 мм','Фурнитура: BLUM.']);
    expect(storageOrder('',[swatch,body])).toMatchObject({boardMaterial:'board-white',frontMaterial:'front-graphite',backMaterial:'back-white',brand:'BLUM'});
    expect(finishSampleNote(2,['Образец материала','МДФ «Антрацит», 18 мм'],'sample.jpg')).toBeUndefined();
    expect(finishSampleNote(2,['Образец правого фасада','МДФ «Антрацит», 18 мм'],'sample.jpg')).toBeUndefined();
  });
});
