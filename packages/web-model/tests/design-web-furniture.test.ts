import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastSources } from '../src/fast-sources.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { modelError } from '../src/spec.js';

const call = vi.hoisted(() => vi.fn<(input: ModelCall) => Promise<ProviderMessage>>());
const collect = vi.hoisted(() => vi.fn<(input: WebTurnInput) => Promise<FastSources>>());
const legacy = vi.hoisted(() => vi.fn());
vi.mock('../src/go.js', () => ({ callModel: call }));
vi.mock('../src/fast-sources.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/fast-sources.js')>(), collectFastSources: collect,
}));
vi.mock('../src/planner.js', () => ({ planWebTurn: legacy }));
import { designWebFurniture } from '../src/design-web-furniture.js';
import { compileScene } from '../src/scene.js';

const view = { image: 1, widthMm: 640, heightMm: 780, depthMm: 380,
  bounds: { left: 10, top: 10, right: 110, bottom: 110 }, imageSize: { width: 120, height: 120 }, mmPerPixel: 6.4,
  profile: { aspect: 1, steps: [{ from: 0, to: 1, height: 1 }] },
  columns: [{ leftMm: 16, rightMm: 624, clearWidthMm: 608, bottomMm: 0, topMm: 780, shelves: [], shelfLevelsMm: [] }],
  shells: [], measurements: [], unresolved: [],
};
const card: SourceNote = { image: 3, transcribed: true, role: 'specification', subject: 'Карточка', layout: [], uncertainty: [], measured: [],
  requirements: ['Корпус: EGGER U702 ST9.', 'Фасад: EGGER H3157 ST12.', 'Всего 1 внутренняя полка.'] };
const proof: FastSources = { notes: [card], views: [view], hints: [{ image: 1, text: 'Наружный размер 640 × 780 мм' }],
  sizes: Array.from({ length: 3 }, () => ({ width: 120, height: 120 })), roles: ['layout', 'appearance', 'specification'] };
const example = { visualImage: 2, blocks: [{ id: 'measured', kind: 'cabinet', bbox: [10, 10, 110, 110],
  faces: [{ kind: 'door', bbox: [10, 10, 110, 110], count: 2, repeat: 'x' }] }], accessories: [] };
const normalizedRoles = [{ image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }, { image: 3, role: 'specification' }];
const turn = (text: string, images: WebTurnInput['images'] = []): WebTurnInput => ({ text, images, current: null, history: [] });
const validated = (payload: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(payload) });
const pixels = async () => Buffer.from(await sharp({ create: { width: 120, height: 120, channels: 3, background: '#b28f6f' } }).png().toBuffer());
async function images(): Promise<WebTurnInput['images']> {
  const png = await pixels();
  return ['drawing.png', 'appearance.png', 'card.png'].map(name => ({ name, mimeType: 'image/png', data: png.toString('base64'), byteLength: png.length }));
}
const payloads = (request: ModelCall) => (request.messages[1] as {content: {type: string; image_url?: {url: string};text?: string}[]}).content;

beforeEach(() => {
  call.mockReset();
  collect.mockReset().mockResolvedValue(proof);
  legacy.mockReset().mockResolvedValue({ kind: 'answer', text: 'Требуется общий конструктор.' });
});

describe('Рабочий вход конструктора', () => {
  it('решает полное текстовое задание, а затем физически меняет исходный модуль локально', async () => {
    const first = await designWebFurniture(turn('Спроектируй шкаф 600 × 720 × 400 мм. Одна полка и две распашные двери.'));
    if (first.kind !== 'propose') throw Error(first.text);
    expect(first.execution).toBe('local-parameters');
    expect(first.spec.modules[0]).toMatchObject({ width: 600, shelves: 1, doors: 2 });
    const update = await designWebFurniture({ ...turn('Увеличь ширину до 800 мм и добавь вторую полку.'), current: first.spec,
      images: (await images()).map(image => ({ ...image, source: 'project' })) });
    if (update.kind !== 'propose') throw Error(update.text);
    expect(update.execution).toBe('local-parameters');
    expect(compileScene(update.spec).bounds.max[0]).toBe(800);
    expect(compileScene(update.spec).panels.filter(part => part.role === 'shelf')).toHaveLength(2);
    expect(first.spec.modules[0].width).toBe(600);
    expect(call).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('передаёт Go только нужный целевой вид при полной локальной проверке пакета', async () => {
    const attached = await images();
    call.mockImplementation(async request => {
      expect(request.tools).toEqual([]);
      expect(request.recovery?.reasoningEffort).toBe('low');
      expect(request.outputValidator?.operation).toBe('furniture_perceive_casework');
      expect(request.forceTool).toBeUndefined();
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
      const mapped = validated(example);
      expect(request.outputValidator?.validate(mapped)).toBe(true);
      return mapped;
    });
    const first = await designWebFurniture(turn('Собери шкаф: чертёж, целевой вид и карточка.', attached));
    if (first.kind !== 'propose') throw Error(first.text);
    expect(first.execution).toBe('fast-casework');
    expect(first.spec.modules[0]).toMatchObject({ width: 640, height: 780, depth: 380, boardMaterial: 'board-egger-u702-st9-16' });
    expect(compileScene(first.spec).panels.filter(panel => panel.role === 'shelf')).toHaveLength(1);
    expect(first.text).toMatch(/Проверено размеров и количеств/u);
    expect(call).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('даёт одну адресную попытку исправить разметку JSON, сохраняя исходный запрос при повторе', async () => {
    const attached = await images();
    call.mockResolvedValue({ role: 'assistant', content: '{' });
    await expect(designWebFurniture({ ...turn('Попробуй снова.', attached),
      history: [{ role: 'user', text: 'Собери шкаф по чертежу и фото.' }] })).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(collect.mock.calls[0][0].text).toContain('Собери шкаф');
    expect(call).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(call.mock.calls[1][0].messages)).toContain('Сверь номер основного вида');
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each(['исправлено', 'повторно не прошла сверка', 'уже был повтор JSON'] as const)(
    'использует общий бюджет одного повтора на видимые расхождения: %s', async variant => {
      const observations = structuredClone(example);
      observations.blocks[0].faces[0].count = 1;
      call.mockImplementationOnce(async () => variant === 'уже был повтор JSON' ? { role: 'assistant', content: '{' } : validated(observations));
      call.mockImplementationOnce(async request => {
        expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
        if (variant === 'уже был повтор JSON') return validated(observations);
        const correction = payloads(request).find(part => part.type === 'text')?.text;
        expect(correction).toContain('исходное изображение №2');
        expect(correction).toContain('Комплектация · Створки по заданию 2, в геометрии 1');
        expect(correction).toContain('Предыдущие видимые поля');
        const prior = variant === 'исправлено' ? example : observations;
        const box = (value: number[]) => value.map(pixel => Math.round(pixel / 120 * 1000));
        return validated({ visualImage: 1, coordinates: 'normalized-1000', accessories: [], blocks: prior.blocks.map(block => ({ ...block,
          bbox: box(block.bbox), faces: block.faces.map(face => ({ ...face, bbox: box(face.bbox) })),
        })) });
      });
      const result = designWebFurniture(turn('Собери шкаф. Две распашные двери.', await images()));
      if (variant === 'исправлено') {
        const outcome = await result;
        if (outcome.kind !== 'propose') throw Error(outcome.text);
        expect(compileScene(outcome.spec).motions?.filter(motion => motion.kind === 'door')).toHaveLength(2);
      } else await expect(result).rejects.toMatchObject({ code: 'MODEL_INVALID', message: expect.stringContaining('Створки по заданию') });
      expect(call).toHaveBeenCalledTimes(2);
      expect(legacy).not.toHaveBeenCalled();
    },
  );

  it('не перепрашивает модель вместо подтверждения противоречащих чистых ширин', async () => {
    collect.mockResolvedValue({ ...proof, views: [{ ...view, columns: [{ ...view.columns[0], clearWidthMm: 619 }] }] });
    call.mockResolvedValue(validated(example));
    await expect(designWebFurniture(turn('Собери шкаф по чертежу.', await images())))
      .rejects.toMatchObject({ code: 'MODEL_INVALID', message: expect.stringContaining('Чистые ширины') });
    expect(call).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('отправляет явно выбранной free-модели реальный контракт инструмента со всеми кадрами', async () => {
    call.mockImplementation(async request => {
      expect(request.modelId).toBe('opencode/mock-vision');
      expect(request.forceTool).toBe('furniture_perceive_casework');
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(3);
      return { role: 'assistant', tool_calls: [{ id: 'free-call', type: 'function', function: {
        name: 'furniture_perceive_casework', arguments: JSON.stringify({ ...example, sources: normalizedRoles }),
      } }] };
    });
    const result = await designWebFurniture({ ...turn('Собери шкаф по картинкам.', await images()), modelId: 'opencode/mock-vision' });
    expect(result).toMatchObject({ kind: 'propose', execution: 'fast-casework' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each(['корпус', 'криволинейное изделие'] as const)('распознаёт нейтральную просьбу по фото: %s', async subject => {
    const [original] = await images();
    const input = turn('Сделай как на фото.', [{ ...original, name: 'IMG_04.png' }]);
    collect.mockResolvedValue({ notes: [], views: [], hints: [], sizes: [{ width: 120, height: 120 }], roles: [undefined] });
    call.mockImplementation(async request => {
      const sources=[{image:1,role:'appearance'}];
      const response = subject === 'корпус' ? validated({kind:'cabinet',subject:'Шкаф',sources,
        overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'front'},cabinet:{faces:example.blocks[0].faces}})
        : validated({kind:'other',subject:'Неопознанная деталь',sources});
      expect(request.outputValidator?.validate(response)).toBe(true);
      return response;
    });
    const outcome = await designWebFurniture(input);
    if (subject === 'корпус') {
      expect(outcome).toMatchObject({kind:'clarify',execution:'fast-casework',dimensionReview:{snapshot:{kind:'casework'}}});
      expect(legacy).not.toHaveBeenCalled();
    } else {
      expect(outcome).toMatchObject({kind:'clarify',text:expect.stringContaining('какую деталь')});
      expect(legacy).not.toHaveBeenCalled();
    }
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each(['Спроектируй круглую тумбу.', 'Создай полноценную угловую кухню.', 'Объясни, какие материалы нужны для шкафа.'])(
    'сохраняет специализированный маршрут для запроса «%s»', async text => {
      const input = turn(text, await images());
      expect(await designWebFurniture(input)).toMatchObject({ kind: 'answer' });
      expect(legacy).toHaveBeenCalledWith(input);
      expect(collect).toHaveBeenCalledTimes(text.startsWith('Объясни')?0:1);
    },
  );

  it('после ограничения входа дочитывает все прочие источники и восстанавливает правильный номер кадра', async () => {
    const originals = await images();
    collect.mockResolvedValue({ ...proof, roles: ['layout', undefined, 'specification'] });
    let perception = 0;
    call.mockImplementation(async request => {
      if (request.outputValidator?.operation === 'furniture_perceive_casework') {
        if (++perception <= 2) throw modelError('PROVIDER_CONTEXT_LIMIT', 'Превышен размер пакета.');
        expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
        expect(payloads(request)[0].text).toContain('исходное изображение №2');
        expect(payloads(request)[0].text).toContain('Наружный размер 640');
        expect(payloads(request)[0].text).toContain('Фасад: EGGER H3157');
        return validated({ ...example, visualImage: 1, sources: [{ image: 1, role: 'appearance' }] });
      }
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
      expect(payloads(request)[0].text).toContain('изображение №2 из 3');
      return validated({ role: 'appearance', subject: 'Внешний вид шкафа', layout: ['Две двери'], requirements: [], measured: [], uncertainty: [] });
    });
    const result = await designWebFurniture(turn('Собери шкаф по картинкам.', originals));
    expect(result).toMatchObject({ kind: 'propose', execution: 'fast-casework' });
    expect(call).toHaveBeenCalledTimes(4);
  });
});
