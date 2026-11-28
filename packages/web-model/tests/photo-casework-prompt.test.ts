import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FastSources } from '../src/fast-sources.js';
import { compactPhotoCaseworkBrief } from '../src/photo-casework-prompt.js';
import { photoDimensionRequest, readPhotoDimensions, type PhotoDimensionOptions } from '../src/photo-dimension-perception.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';

const size = { width: 96, height: 96 };
const card: SourceNote = { image: 2, role: 'specification', subject: 'Карточка изделия', transcribed: true,
  requirements: ['Корпус: ЛДСП 16 мм.'], layout: [], measured: [], uncertainty: [] };
const context = { session: 'compact-photographic-casework', deadline: Infinity };
const options = { imageSizes: [size], purpose: 'dimensions' } as const;
const image = (data: Buffer, name: string): WebTurnInput['images'][number] =>
  ({ data: data.toString('base64'), mimeType: 'image/jpeg', name, source: 'current' });
let photo: WebTurnInput['images'][number];
let drawing: WebTurnInput['images'][number];

beforeAll(async () => {
  const pixels = Buffer.alloc(96 * 96 * 3);
  for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
    const offset = (y * 96 + x) * 3;
    pixels[offset] = 10 + x * 2;
    pixels[offset + 1] = 15 + y * 2;
    pixels[offset + 2] = 18 + x * 2;
  }
  photo = image(await sharp(pixels, { raw: { ...size, channels: 3 } }).jpeg().toBuffer(), 'Входное фото');
  const lineArt = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">' +
    '<rect width="96" height="96" fill="white"/><path stroke="black" d="M12 20H83V80H12ZM47 20V80M12 49H83"/></svg>');
  drawing = image(await sharp(lineArt).jpeg().toBuffer(), 'Без подписи');
});

const sources = (roles: FastSources['roles'] = [undefined], notes: SourceNote[] = []): FastSources =>
  ({ roles, notes, views: [], hints: [], sizes: roles.map(() => size) });
const request = (text = 'Сделай шкаф по фото. Высота шкафа 2400 мм.'): WebTurnInput =>
  ({ text, images: [photo], current: null, history: [] });

describe('Первичное распознавание корпусного изделия по фото', () => {
  it('запрашивает корпус и отдельный масштабный ориентир в первом чтении', () => {
    const input = request('Сделай только тумбу с фото. Размер столешницы 1800 мм используй для масштаба. Стол не строить.');
    const read = photoDimensionRequest(input, context, { ...options, compound: 'required', observeCabinetAndRuler: true });
    expect(read.jsonObject).toBe(true);
    expect(read.messages[0].content).toContain('casework с фасадами и worktop');
    expect(read.messages[0].content).toContain('В anchor привяжи указанный размер');
    expect(read.messages[0].content).not.toContain('Для одного отдельного корпуса верни');
    expect(JSON.stringify(read.messages[1].content)).toContain(input.text);
  });

  it('передаёт подписанную высоту, исходное фото и сведения с прочитанной техкарты в коротком запросе', async () => {
    const input = request();
    input.images.push(drawing);
    const inputSources = sources([undefined, 'specification'], [card]);
    const caseworkBrief = await compactPhotoCaseworkBrief(input, inputSources);
    expect(caseworkBrief).toMatchObject({ appearanceImage: 1, requestedProduct: 'шкаф', writtenSizeMm: { height: 2400 } });
    const config = { ...options, imageSizes: inputSources.sizes, ocr: [{ image: 2, text: card.requirements[0] }] };
    const compact = photoDimensionRequest(input, context, { ...config, caseworkBrief });
    const full = photoDimensionRequest(input, context, config);
    const guide = compact.messages[0].content;
    expect(typeof guide).toBe('string');
    expect(guide!.length).toBeLessThan(full.messages[0].content!.length * .6);
    for (const instructions of [guide, full.messages[0].content]) {
      expect(instructions).toContain('из subject или observations в разметку');
      expect(instructions).toContain('открытый отсек как kind=open');
      expect(instructions).toContain('в cabinet.accessories с их bbox');
      expect(instructions).toContain('прямой адресной подписи');
    }
    for (const field of ['edge-open', 'front-to-side', 'round-flush', 'lightPattern=ring', 'pockets:', 'hooks', 'casters?', 'throughNotch?'])
      expect(guide).toContain(field);
    expect(guide).not.toContain('kind=partition');
    expect(compact.jsonObject).toBe(true);
    expect(compact.outputValidator?.operation).toBe(full.outputValidator?.operation);
    const parts = compact.messages[1].content;
    const fullParts = full.messages[1].content;
    if (!Array.isArray(parts) || !Array.isArray(fullParts) || parts[0].type !== 'text') throw Error('Expected media message');
    expect(parts.slice(1)).toEqual(fullParts.slice(1));
    expect(JSON.parse(parts[0].text)).toMatchObject({ caseworkBrief: { appearanceImage: 1, writtenSizeMm: { height: 2400 }, writtenQuantities: {} },
      sources: [{ image: 1 }, { image: 2, ocr: card.requirements[0] }] });
  });

  it('распознаёт техническое описание корпуса и отделяет комплекты направляющих от числа движущихся фасадов', async () => {
    const text = 'Корпус материал ЛДСП Кроноспан. Фасад: шпон дуба. Выдвижные ящики, 4 шт — BLUM Tandem.';
    const brief = await compactPhotoCaseworkBrief(request(text), sources());
    expect(brief).toMatchObject({ requestedProduct: 'Корпусное изделие с выдвижными ящиками', writtenSizeMm: {},
      writtenQuantities: { drawerHardwareSets: 4 } });
  });

  it('сохраняет произвольный видимый ориентир, его плоскость и исходную числовую цитату', async () => {
    const input = request('Сделай комод как на фото. Маркер 22 см в длину. Маркер — ориентир масштаба.');
    const caseworkBrief = await compactPhotoCaseworkBrief(input, sources());
    expect(caseworkBrief).toMatchObject({ appearanceImage: 1, requestedProduct: 'комод', writtenSizeMm: {} });
    const compact = photoDimensionRequest(input, context, { ...options, caseworkBrief });
    const anchor = { id: 'marker', kind: 'other', image: 1, label: 'Маркер', plane: 'parallel-offset', relation: 'on-product',
      basis: 'Видны оба торца маркера на комоде.', span: { from: [22, 10], to: [44, 10], axis: 'length',
        projection: 'front-parallel', valueMm: 220, source: 'user', quote: 'Маркер 22 см в длину' } };
    const message = { role: 'assistant' as const, content: JSON.stringify({ kind: 'cabinet', subject: 'Комод',
      overview: { image: 1, quad: [[10, 15], [85, 15], [85, 90], [10, 90]], framing: 'full', pose: 'front' },
      sources: [{ image: 1, role: 'appearance' }], cabinet: { faces: [{ kind: 'drawer', bbox: [11, 16, 84, 44] }] }, anchors: [anchor] }) };
    expect(compact.outputValidator?.validate(message)).toBe(true);
    expect(readPhotoDimensions(message, [size], 'json')).toMatchObject({ kind: 'cabinet', anchors: [anchor] });
  });

  it('оставляет общий путь свободной модели, чертежам, неопределённому объекту и неполным источникам', async () => {
    const base = request();
    const cases: [WebTurnInput, FastSources][] = [
      [request('Сделай как на фото. Высота 2400 мм.'), sources()],
      [request('Сделай стол. Шкаф около стола высотой 2400 мм.'), sources()],
      [request('Сделай перегородку по фото. Высота 2400 мм.'), sources()],
      [request('Сделай шкаф и комод по фото. Высота 2400 мм.'), sources()],
      [request('Сделай шкаф по фото.'), sources()],
      [request('Сделай шкаф по чертежу. Высота шкафа 2400 мм.'), sources(['appearance'])],
      [{ ...base, images: [drawing] }, sources()],
      [base, sources(['layout'])],
      [{ ...base, images: [photo, photo] }, sources(['appearance', 'appearance'])],
      [{ ...base, images: [photo, drawing] }, sources(['appearance', 'specification'], [{ ...card, needsOriginal: true }])],
      [{ ...base, modelId: 'openrouter/free' }, sources()],
      [{ ...base, dimensionReview: { action: 'prepare' } }, sources()],
      [{ ...base, images: [{ ...photo, source: 'project' }] }, sources()],
    ];
    for (const [input, inputSources] of cases)
      expect(await compactPhotoCaseworkBrief(input, inputSources), input.text).toBeUndefined();
  });

  it('сохраняет существующие запросы для инструментов, специализированной проверки и крупного плана', async () => {
    const input = request();
    const caseworkBrief = await compactPhotoCaseworkBrief(input, sources());
    expect(caseworkBrief).toBeDefined();
    const alternates: PhotoDimensionOptions[] = [{ responseFormat: 'tool' }, { purpose: 'construction' },
      { scaleCloseup: true }, { engineeringPrompt: 'Узкие инструкции отдельного этапа.' }];
    for (const alternate of alternates) {
      const config = { ...options, ...alternate };
      const fallback = photoDimensionRequest(input, context, config);
      const received = photoDimensionRequest(input, context, { ...config, caseworkBrief });
      expect(received.messages).toEqual(fallback.messages);
      expect(received.tools).toEqual(fallback.tools);
    }
  });
});
