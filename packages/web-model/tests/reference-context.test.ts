import { describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import {
  asksForInformation, describesKitchen, notesText, readSources, resolveRetry, userBrief, type SourceNote,
} from '../src/reference-context.js';

const firstImage = {
  mimeType: 'image/png' as const, name: 'план.png', data: Buffer.from('original plan').toString('base64'),
  source: 'project' as const,
};
const secondImage = {
  mimeType: 'image/jpeg' as const, name: 'отделка.jpg', data: Buffer.from('original finishing').toString('base64'),
  source: 'current' as const,
};
const brief = 'Построй Г-образную кухню по плану. Газовую панель оставь справа от мойки.';
const inputFor = (sessionId: string, input: Partial<WebTurnInput> = {}): WebTurnInput => ({
  text: brief, current: null, history: [], images: [firstImage, secondImage], sessionId, ...input,
});
const user = (text: string) => ({ role: 'user' as const, text });

function received(request: ModelCall) {
  return (request.messages[1] as {
    content: [{ text: string }, { image_url: { url: string } }];
  }).content;
}

function response(patch: Partial<Omit<SourceNote, 'image'>> = {}): ProviderMessage {
  return {
    role: 'assistant',
    tool_calls: [{
      id: 'source', type: 'function',
      function: { name: 'furniture_read_source', arguments: JSON.stringify({
        role: 'layout', subject: 'Кухня', layout: [], requirements: [], measured: [], uncertainty: [], ...patch,
      }) },
    }],
  };
}

function context(reply: (request: ModelCall) => ProviderMessage | Promise<ProviderMessage> = () => response()) {
  const call = vi.fn(async (request: ModelCall) => reply(request));
  const ctx: StepContext = { session: 'isolated-fixture', deadline: Date.now() + 5_000, call };
  return { ctx, call };
}

describe('Ввод и источники мебельного проекта', () => {
  it('распознаёт кириллические вопросы с корректными границами слов', () => {
    for (const text of [
      'Почему шкаф зелёный?', 'Объясните, как крепится полка.', 'Пожалуйста, сколько стоит?',
      'А сколько стоят фасады?', 'Из чего сделана ручка?', 'Пока не проектируй.',
    ]) expect(asksForInformation(text)).toBe(true);
    for (const text of [
      'Почемутон такой', 'Объяснимые детали нужны для заказа.', 'Пересобери полку.',
      'Пока не проектируйся', 'Сколько стоитость в формуле, посчитай.',
    ]) expect(asksForInformation(text)).toBe(false);
  });

  it('отличает цельный гарнитур от отдельной мебели в кухне', () => {
    for (const text of [
      'Угловая кухня по плану с островом', 'Построй в проекте Г-образную кухню.',
      'Спроектируй кухонный гарнитур.', 'Нужен гарнитур для маленькой кухни.',
      'План кухни, мойка слева.', 'Кухня с отдельным столом для кухни.',
    ]) expect(describesKitchen(text)).toBe(true);
    for (const text of [
      'Спроектируй шкаф для кухни.', 'Стол для маленькой угловой кухни с одним ящиком.',
      'Поставь кухонный стол.', 'Нужна полка в кухне.', 'Подвесной шкаф кухни.',
      'Поставь стул на кухню и полку в маленькой кухне.', 'Не кухня, а одна тумба.',
      'Сделай шкаф по фото кухни.',
    ]) expect(describesKitchen(text)).toBe(false);
  });

  it('считает явную команду исправления продолжением вопроса', () => {
    expect(asksForInformation('Почему фасады гладкие? Исправь нижний ряд.')).toBe(false);
    expect(asksForInformation('Почему не похоже? Пожалуйста, исправьте по фото.')).toBe(false);
    expect(asksForInformation('Почему не похоже? Сделай как на снимке.')).toBe(false);
    expect(asksForInformation('Почему нельзя просто исправить фасад?')).toBe(true);
    expect(asksForInformation('Почему так? Сначала объясни. Пока не проектируй.')).toBe(true);
  });

  it('берёт каждую исходную картинку ровно для её карточки и отделяет негеометрические числа', async () => {
    const measured = [
      { label: 'Цена', mm: 1900 }, { label: 'Артикул', mm: 4200 },
      { label: 'Температура света', mm: 4000 }, { label: 'Тёплый свет', mm: 3000 },
      { label: '3000 K', mm: 3000 }, { label: 'Количество фасадов', mm: 3 },
      { label: 'Price', mm: 500 }, { label: 'Light temperature', mm: 3500 },
      { label: 'Высота светового проёма', mm: 400 }, { label: 'Длина LED-профиля', mm: 920 },
    ];
    const task = inputFor('source-pictures');
    const { ctx, call } = context((request) => {
      const [description] = received(request);
      return response({
        role: description.text.includes('изображение №1') ? 'layout' : 'specification', measured,
        requirements: ['Свет 3000 K', 'Цена 1900 BYN'],
      });
    });
    const notes = await readSources(task, ctx);
    expect(call).toHaveBeenCalledTimes(2);
    for (const [i, image] of task.images.entries()) {
      const [description, actual] = received(call.mock.calls[i][0]);
      expect(description.text).toContain(brief);
      expect(description.text).toContain('изображение №' + (i + 1) + ' из 2');
      expect(description.text).toContain(image.name);
      expect(actual).toEqual({ type: 'image_url', image_url: { url: 'data:' + image.mimeType + ';base64,' + image.data } });
    }
    expect(notes.map((note) => [note.image, note.role, note.measured.length])).toEqual([
      [1, 'layout', 2], [2, 'specification', 2],
    ]);
    const facts = notesText(notes);
    expect(facts).toContain('Высота светового проёма — 400 мм');
    expect(facts).toContain('Длина LED-профиля — 920 мм');
    expect(facts).toContain('Свет 3000 K');
    expect(facts).toContain('Цена 1900 BYN');
    expect(facts).not.toMatch(/(?:Цена|Артикул|Температура света|Тёплый свет|Количество фасадов)[^\n]*мм/iu);
  });

  it('сохраняет задание и два фото при повторах нескольких неудачных ходов', () => {
    const first = 'Спроектируй кухню. ' + 'Каркас по техническому заданию. '.repeat(60) + 'Мойка строго слева.';
    const repeated = Array.from({ length: 9 }, () => user('Попробуй снова.'));
    const requested = inputFor('source-brief', {
      text: 'Попробуй заново.', history: [user(first), ...repeated, user('На втором фото способ отделки.'), ...repeated],
    });
    const resolved = resolveRetry(requested);
    expect(resolved.text).toBe('На втором фото способ отделки.');
    expect(resolved.images).toEqual([firstImage, secondImage]);
    expect(userBrief(requested)).toBe(first + '\nНа втором фото способ отделки.');
    const noPending = { ...requested, history: [user(first), { role: 'assistant' as const, text: 'Готово.' }] };
    expect(resolveRetry(noPending)).toBe(noPending);
  });
});

describe('Срок и изоляция разбора фото', () => {
  it('пропускает не прошедшую схему карточку и повторно считывает её при возможности', async () => {
    const task = inputFor('source-invalid-card', { images: [firstImage] });
    const bad = context(() => response({ requirements: ['x'.repeat(270)] }));
    await expect(readSources(task, bad.ctx)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(bad.call).toHaveBeenCalledTimes(2);
    const fresh = context(() => response({ subject: 'Валидный план' }));
    expect((await readSources(task, fresh.ctx, true))[0].subject).toBe('Валидный план');
    expect(fresh.call).toHaveBeenCalledTimes(1);
  });

  it('переиспользует только успевшую пройти схему карточку при явном повторе', async () => {
    const task = inputFor('source-partial');
    const first = context((request) => {
      if (received(request)[0].text.includes('№2')) throw Error('Provider stopped');
      return response({ subject: 'План', requirements: ['Сохранить остров'] });
    });
    await expect(readSources(task, first.ctx)).rejects.toThrow('Provider stopped');
    const resumed = context(() => response({ subject: 'Фасад' }));
    const repeat = { ...task, text: 'Попробуй снова', history: [user(task.text)] };
    const notes = await readSources(repeat, resumed.ctx, true);
    expect(notes.map((note) => [note.image, note.subject])).toEqual([[1, 'План'], [2, 'Фасад']]);
    expect(resumed.call).toHaveBeenCalledTimes(1);
    expect(received(resumed.call.mock.calls[0][0])[0].text).toContain('№2');
    notes[0].requirements.push('Временное изменение вызывающего кода');
    const cached = context();
    expect((await readSources(repeat, cached.ctx, true))[0].requirements).toEqual(['Сохранить остров']);
    expect(cached.call).not.toHaveBeenCalled();
    await readSources(task, cached.ctx);
    expect(cached.call).toHaveBeenCalledTimes(2);
  });

  it('не смешивает проекты, модели, изменённый brief, новый снимок и другой порядок', async () => {
    const task = inputFor('source-isolation');
    const saved = context();
    await readSources(task, saved.ctx);
    const sameDefault = context();
    await readSources({ ...task, modelId: 'opencode-go/glm-5.3-flash' }, sameDefault.ctx, true);
    expect(sameDefault.call).not.toHaveBeenCalled();
    for (const changed of [
      { ...task, sessionId: 'another-project' },
      { ...task, modelId: 'opencode/other-model' },
      { ...task, text: brief + ' Цвет синий.' },
      { ...task, images: [firstImage, { ...secondImage, data: Buffer.from('new image').toString('base64') }] },
      { ...task, images: [secondImage, firstImage] },
    ]) {
      const fresh = context();
      await readSources(changed, fresh.ctx, true);
      expect(fresh.call).toHaveBeenCalledTimes(2);
    }
  });

  it('перечитывает по окончании TTL и вытесняет самые старые карточки сверх границы', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const seed = context();
    try {
      const withOne = (project: string) => inputFor(project, { images: [firstImage] });
      await readSources(withOne('source-expiry'), seed.ctx);
      clock.mockReturnValue(now + 60 * 60_000 + 1);
      const expired = context();
      await readSources(withOne('source-expiry'), expired.ctx, true);
      expect(expired.call).toHaveBeenCalledTimes(1);
      for (let i = 0; i <= 64; i++) await readSources(withOne('shelf-note-' + i), seed.ctx);
      const newest = context(), oldest = context();
      await readSources(withOne('shelf-note-64'), newest.ctx, true);
      await readSources(withOne('shelf-note-0'), oldest.ctx, true);
      expect(newest.call).not.toHaveBeenCalled();
      expect(oldest.call).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
});
