import { describe, expect, it } from 'vitest';
import { requestsReferenceRepair } from '../src/appearance-review.js';
import { generalEditRequest } from '../src/edit-plan.js';
import type { WebTurnInput } from '../src/planner.js';
import { revisionReferenceImages, resolveRetry } from '../src/reference-context.js';
import { webSpecSchema } from '../src/spec.js';

const spec = webSpecSchema.parse({ version: 1, name: 'Пример', modules: [{ id: 'base', name: 'Шкаф', width: 700, height: 720, depth: 400 }] });
const user = (text: string) => ({ role: 'user' as const, text });
const assistant = (text: string) => ({ role: 'assistant' as const, text });
const png = (name: string, turn: string, offset: number | undefined, number: number): WebTurnInput['images'][number] => ({
  mimeType: 'image/png', data: Buffer.from(name + ':' + turn).toString('base64'), name,
  source: offset === 0 ? 'current' : 'project', sourceTurnId: turn, sourceTurnOffset: offset, sourceImageNumber: number,
});

describe('Распознавание запроса на правку существующей модели', () => {
  it.each([
    'Исправь нижние фасады как на фото.',
    'Сейчас совсем не похоже. Сделай как на приложенном снимке.',
    'Сверь с референсом, подоконник оставь отдельным.',
    'Не проектируй с нуля. Исправь только столешницу.',
    'Не нужно создавать всё с нуля, а поправь текущее изделие по фото.',
    'С нуля не строй. Сохрани положение шкафов.',
    'Создай новую ручку по фотографии.',
    'Спроектируй новую ручку для шкафа с нуля.',
    'Ручку спроектируй заново.',
    'Замени дверцы вместо этой ручки по красной отметке.',
    'Замени целиком эту полку.',
  ])('направляет «%s» к текущей модели', request => expect(generalEditRequest(request, spec, true)).toBe(true));

  it.each([
    'Спроектируй совершенно новую кухню по фото.',
    'Проектируй совершенно новое.',
    'Замени всё изделие.',
    'Полностью замени шкаф.',
    'Замени модель на новую.',
    'Начни с нуля, нужна другая тумба.',
    'Не похоже. Сделай новую кухню с нуля.',
    'Не хватает места и спроектируй совершенно другую кухню.',
    'Спроектируй заново.',
  ])('распознаёт явную замену «%s»', request => expect(generalEditRequest(request, spec, true)).toBe(false));

  it('оставляет запрос первого изделия первичным', () => {
    expect(generalEditRequest('Сделай как на фото.', null, true)).toBe(false);
  });
});

describe('Привязка фото к ходу в редакции', () => {
  const correction = 'Не похоже. Исправь по приложенным фотографиям.';
  const original = [png('чертёж.png', 'original', 3, 1), png('матовая эмаль.png', 'original', 3, 2)];
  const edit = [png('общий вид.png', 'edit', 0, 1), png('крупный угол.png', 'edit', 0, 2)];
  const history = [user('Спроектируй шкаф.'), assistant('Готово.')];

  it('различает потерянный предмет, общую сверку, точечную правку и новое изделие', () => {
    expect(requestsReferenceRepair('Тумба не похожа на референс. Стола в модели вообще нет.')).toBe(true);
    expect(requestsReferenceRepair('Стола в модели нет.')).toBe(true);
    expect(requestsReferenceRepair('Исправь в соответствии с референсом.')).toBe(true);
    expect(requestsReferenceRepair('Скругление не похоже на референс.')).toBe(false);
    expect(requestsReferenceRepair('Сверь с референсом, подоконник оставь отдельным.')).toBe(false);
    expect(requestsReferenceRepair('Сделай новую кухню по референсу.')).toBe(false);
  });

  it('выбирает текущий пакет в исходном порядке и убирает повтор записи одной позиции', () => {
    const duplicate = { ...edit[0], name: 'копия.png', sourceImageNumber: 3 };
    const images = [original[0], edit[1], duplicate, original[1], edit[0], { ...edit[0] }];
    expect(revisionReferenceImages({ text: correction, images, history })).toEqual([...edit, duplicate]);
    expect(images[0]).toBe(original[0]);
  });

  it('выбирает высокие исходные номера и сохраняет позиции с одинаковыми байтами без чтения файлов', () => {
    let opens = 0;
    const images = Array.from({ length: 20 }, (_, i) => ({
      ...png('позиция.png', 'large-reference-batch', 1, i + 1),
      contentHash: 'ab'.repeat(32),
      get data() { opens++; return 'b3JpZ2luYWw='; },
    }));
    const chosen = (text: string) => revisionReferenceImages({ text, history, images }).map(image => image.sourceImageNumber);
    expect(chosen('Сверь по фото №2 и №20.')).toEqual([2, 20]);
    expect(chosen('Сверь по пятнадцатому фото.')).toEqual([15]);
    expect(chosen('Уточни по двадцатому фото.')).toEqual([20]);
    expect(opens).toBe(0);
  });

  it('восстанавливает пакет неудачной правки и принимает вложение её повторной попытки', () => {
    const pending = edit.map(image => ({ ...image, source: 'project' as const, sourceTurnOffset: 2 }));
    const request = { text: 'Попробуй снова.', history: [...history, user(correction), user('Повтори правку.')],
      images: [...original, ...pending], current: spec };
    expect(resolveRetry(request).text).toBe(correction);
    expect(revisionReferenceImages(request)).toEqual(pending);
    const replacement = png('уточнение.png', 'retry-with-new-picture', 1, 1);
    expect(revisionReferenceImages({ ...request, images: [...request.images, replacement] })).toEqual([replacement]);
  });

  it('изолирует повтор текстовой правки от прошлого пакета с одинаковым текстом', () => {
    const text = 'Смести это на 15 мм.';
    const images = [png('замер.png', 'completed-earlier', 2, 1)];
    const chat = [user(text), assistant('Готово.'), user(text)];
    expect(revisionReferenceImages({ text: 'Попробуй снова.', history: chat, images })).toEqual([]);
    expect(revisionReferenceImages({ text: 'Попробуй снова.', history: chat.slice(0, 2), images })).toEqual([]);
    expect(revisionReferenceImages({ text, history: chat, images })).toEqual([]);
  });

  it('сохраняет исходные номера и выбирает старый снимок по имени и номеру', () => {
    const latest = [png('развёртка.png', 'later', 1, 1), png('вид сбоку.png', 'later', 1, 2)];
    const input = { history, images: [...original, ...latest] };
    expect(revisionReferenceImages({ ...input, text: 'Сверь по матовая эмаль.png.' })).toEqual([original[1]]);
    expect(revisionReferenceImages({ ...input, text: 'Ориентируйся на исходное фото №2.' })).toEqual([original[1]]);
    expect(revisionReferenceImages({ ...input, text: 'Сделай по второму фото.' })).toEqual([latest[1]]);
    expect(revisionReferenceImages({ ...input, images: [original[1]], text: 'Возьми фото №2.' })).toEqual([original[1]]);
    expect(revisionReferenceImages({ ...input, text: 'Сделай по фото №3.' })).toEqual([]);
  });

  it('восстанавливает явно указанный старый снимок в повторе правки без свежего вложения', () => {
    const source = png('Оригинальный план.png', 'initial', undefined, 2);
    const unrelated = png('Учебная деталь.png', 'other', 2, 1);
    expect(revisionReferenceImages({ text: 'Ещё раз.', history: [...history, user('Сверь по Оригинальный план.png.')],
      images: [unrelated, source] })).toEqual([source]);
  });

  it('возвращает пустой выбор для неоднозначных и недостающих файлов', () => {
    const recent = png('проверка.png', 'unrelated', 1, 1);
    const different = png('чертёж.png', 'other-duplicate-name', 2, 1);
    expect(revisionReferenceImages({ text: 'По чертёж.png и проверка.png', history, images: [...original, recent] })).toEqual([]);
    expect(revisionReferenceImages({ text: 'По чертёж.png и missing.jpg.', history, images: original })).toEqual([]);
    expect(revisionReferenceImages({ text: 'По чертёж.png.', history, images: [...original, different] })).toEqual([]);
    expect(revisionReferenceImages({ text: 'По чертёж.png.', history, images: [original[0]] })).toEqual([original[0]]);
  });
});
