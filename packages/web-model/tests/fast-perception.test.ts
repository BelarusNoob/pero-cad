import { describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { WebTurnInput } from '../src/planner.js';
import { fastPerceptionCall, fastPerceptionSchema, perceiveCasework, readFastPerception } from '../src/fast-perception.js';

const input: WebTurnInput = {
  text: 'Первое — чертёж, второе — целевой вид, третье — рабочая карточка.', current: null, history: [],
  images: ['Чертёж', 'Фото', 'Карточка'].map((name, index) => ({ name, mimeType: index === 1 ? 'image/jpeg' : 'image/png',
    data: Buffer.from(name).toString('base64') })),
};
const size = { width: 1000, height: 1000 };
const imageSizes = [size, size, size];
const annotation = {
  visualImage: 2,
  sources: [{ image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }, { image: 3, role: 'specification' }],
  blocks: [{ id: 'closet', name: 'Шкаф', kind: 'cabinet', bbox: [100, 100, 800, 900],
    dimensions: { widthMm: 680, heightMm: 1920, sourceImage: 1 },
    faces: [{ kind: 'mirror', bbox: [105, 101, 410, 888], count: 2, repeat: 'x', pull: { kind: 'edge', form: 'projecting', bbox: [220, 450, 225, 830] } },
      { kind: 'door', bbox: [413, 101, 794, 888] }],
  }],
  accessories: [{ id: 'panel', parentId: 'closet', kind: 'panel', bbox: [800, 200, 990, 700] },
    { id: 'hooks', parentId: 'panel', kind: 'hooks', bbox: [840, 300, 970, 350], count: 5 }],
  finishes: { body: 'Кашемир', front: 'Дуб', grain: 'vertical' }, inventory: { shelves: 3 },
};

const toolMessage = (value: unknown): ProviderMessage => ({ role: 'assistant', tool_calls: [{ id: 'perception', type: 'function',
  function: { name: 'furniture_perceive_casework', arguments: JSON.stringify(value) } }] });
const jsonMessage = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
type Content = { type: string; text?: string; image_url?: { url: string } }[];
const userParts = (request: ModelCall) => (request.messages[1] as { content: Content }).content;

describe('единая быстрая разметка для детерминированного CAD', () => {
  it('принимает пустое направление одиночной детали и сохраняет счёт и ось подлинного ряда',()=>{
    const one={kind:'fixed',bbox:[110,120,385,850],count:1,repeat:null};
    const repeated={kind:'door',bbox:[420,110,785,880],count:3,repeat:'по горизонтали'};
    const data={...annotation,blocks:[{...annotation.blocks[0],faces:[one,repeated]}],accessories:[]};
    const read=(raw:unknown)=>readFastPerception(input,jsonMessage(raw),'json',imageSizes).blocks[0].faces;
    expect(read(data)).toMatchObject([{kind:'fixed',count:1,repeat:undefined},{kind:'door',count:3,repeat:'x'}]);
    const multi={...repeated,repeat:'rectangular grid'};
    expect(()=>read({...data,blocks:[{...data.blocks[0],faces:[one,multi]}]})).toThrow();
  });
  it('делает ровно один вызов с оригиналами в их порядке, OCR и быстрым режимом', async () => {
    const call = vi.fn(async () => toolMessage(annotation));
    const session = 'perception', deadline = Date.now() + 100_000;
    const report = vi.fn();
    const dto = await perceiveCasework(input, { call, report, session, deadline }, { imageSizes, ocr: [{ image: 1, text: '680 × 1920' }] });
    expect(dto).toEqual(annotation);
    expect(dto.blocks[0].dimensions?.depthMm).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    const [request, stage, recovery] = call.mock.calls[0] as unknown as [ModelCall, string, string];
    expect(request).toMatchObject({ session, deadline, forceTool: 'furniture_perceive_casework',
      retryConnection: false });
    expect(request.recovery).toBeUndefined();
    expect(request.tools).toHaveLength(1);
    expect(stage).toBe('reference');
    expect(recovery).toBe('split');
    expect(userParts(request)[0].text).toContain('Чертёж · ширина 1000, высота 1000 пикселей\nПрочитанный текст:\n680 × 1920');
    expect(userParts(request).filter(part => part.type === 'image_url').map(part => part.image_url?.url)).toEqual(input.images.map(image =>
      'data:' + image.mimeType + ';base64,' + image.data));
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('у инструментального и текстового форматов одна выходная схема, у текстового и JSON-входа одни пиксели', () => {
    const context = { session: 'perception', deadline: Infinity };
    const a = fastPerceptionCall(input, context, { requestFormat: 'text', responseFormat: 'json', imageSizes });
    const b = fastPerceptionCall(input, context, { requestFormat: 'json', responseFormat: 'json', imageSizes });
    const c = fastPerceptionCall(input, context, { imageSizes });
    expect(a.messages[0]).toEqual(b.messages[0]);
    expect(userParts(a).slice(1)).toEqual(userParts(b).slice(1));
    expect(userParts(c)).toEqual(userParts(a));
    expect(JSON.parse(userParts(b)[0].text!)).toMatchObject({ request: input.text,
      sources: [{ number: 1, name: 'Чертёж', pixels: size }, { number: 2, name: 'Фото', pixels: size }, { number: 3, name: 'Карточка', pixels: size }] });
    expect(a.forceTool).toBeUndefined();
    expect(readFastPerception(input, jsonMessage(annotation), 'json', imageSizes)).toEqual(readFastPerception(input, toolMessage(annotation), 'tool', imageSizes));
  });

  it('нормализует пиксельный прямоугольник однозначно, не трогает размеры и не обрезает выход за кадр', () => {
    const sizes = [size, { width: 1280, height: 720 }, size];
    const cabinet = annotation.blocks[0];
    const raw = { ...annotation, blocks: [{ ...cabinet, bbox: [128, 72, 1024, 648], faces: [
      { kind: 'mirror', bbox: [128, 72, 512, 648], pull: { kind: 'edge', bbox: [480, 432, 504, 504] } },
    ] }], accessories: [] };
    const result = readFastPerception(input, toolMessage(raw), 'tool', sizes);
    expect(result.blocks[0]).toMatchObject({ bbox: [100, 100, 800, 900], dimensions: cabinet.dimensions,
      faces: [{ bbox: [100, 100, 400, 900], pull: { bbox: [375, 600, 394, 700] } }],
    });
    raw.blocks[0].bbox[2] = 1281;
    expect(() => readFastPerception(input, toolMessage(raw), 'tool', sizes)).toThrow(/полную проверяемую/u);
  });

  it('при доказанных ролях отправляет только исходный целевой вид и деталь, а роли возвращает сама программа', async () => {
    const four = { ...input, images: [...input.images, { mimeType: 'image/png' as const, name: 'Кромка', data: 'ZGV0YWls' }] };
    const sizes = [...imageSizes, { width: 100, height: 90 }];
    const knownSources = [
      { image: 4, role: 'detail' }, { image: 2, role: 'appearance' }, { image: 3, role: 'specification' }, { image: 1, role: 'drawing' },
    ] as const;
    const options = { purpose: 'appearance-only', knownSources, knownUnitCount: 1,
      requestFormat: 'json', responseFormat: 'json', imageSizes: sizes, ocr: [{ image: 3, text: 'internal-card-values' }],
    } as const;
    const cabinet = annotation.blocks[0];
    const response = jsonMessage({ visualImage: 2, blocks: [{ id: cabinet.id, kind: cabinet.kind, bbox: cabinet.bbox, faces: cabinet.faces }],
      accessories: annotation.accessories });
    const call = vi.fn(async () => response);
    const result = await perceiveCasework(four, { session: 'case-photos', deadline: Infinity, call }, options);
    expect(result.sources.map(source => source.image)).toEqual([1, 2, 3, 4]);
    expect(result.blocks[0].dimensions).toBeUndefined();
    expect(result.finishes).toBeUndefined();
    expect(result.inventory).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    const [request] = call.mock.calls[0] as unknown as [ModelCall];
    expect(request.outputValidator?.validate(response)).toBe(true);
    const parts = userParts(request);
    expect(JSON.parse(parts[0].text!)).toMatchObject({ independentFurnitureUnits: 1,
      viewPixels: [{ image: 2, pixels: size }, { image: 4, pixels: { width: 100, height: 90 } }] });
    expect(parts.filter(part => part.type === 'image_url').map(part => part.image_url?.url)).toEqual([2, 4].map(id => {
      const image = four.images[id - 1];
      return 'data:' + image.mimeType + ';base64,' + image.data;
    }));
    expect(JSON.stringify(request.messages)).not.toMatch(/internal-card-values|Полное JSON-описание|"\$schema"/u);
  });

  it.each(['tool', 'missing-unit'] as const)('не переносит факты всей группы на другой контракт чтения (%s)', branch => {
    const knownSources = [
      { image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }, { image: 3, role: 'specification' },
    ] as const;
    const request = fastPerceptionCall(input, { session: 'measured-review', deadline: Infinity }, {
      purpose: 'appearance-only', knownSources, imageSizes, requestFormat: 'json',
      responseFormat: branch === 'tool' ? 'tool' : 'json', knownUnitCount: branch === 'missing-unit' ? 1 : 2,
      measuredAppearance: { units: [{ widthMm: 640, heightMm: 780 }, { widthMm: 720, heightMm: 920 }],
        quantities: { mirrorDoors: 2 }, visibleAccessories: [] },
    });
    expect(JSON.parse(userParts(request)[0].text!)).not.toHaveProperty('readDrawing');
    expect((request.messages[0] as { content: string }).content).not.toContain('writtenRequirements');
    expect(userParts(request).filter(part => part.type === 'image_url')).toHaveLength(1);
  });

  it('сокращённый режим проверяет внешний холст, ожидаемые блоки и полноту подтверждённых источников', () => {
    const knownSources = [
      { image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }, { image: 3, role: 'specification' },
    ] as const;
    const options = { purpose: 'appearance-only', knownSources, knownUnitCount: 1 } as const;
    const visible = { visualImage: 2, blocks: [{ id: 'block', kind: 'cabinet', bbox: [10, 20, 900, 800], faces: [] }] };
    expect(() => readFastPerception(input, jsonMessage({ ...visible, visualImage: 1 }), 'json', imageSizes, options)).toThrow(/проверяемую/u);
    expect(() => readFastPerception(input, jsonMessage(visible), 'json', imageSizes, { ...options, knownUnitCount: 2 })).toThrow(/проверяемую/u);
    expect(() => fastPerceptionCall(input, { session: 'missing-source', deadline: Infinity },
      { ...options, imageSizes, knownSources: knownSources.slice(0, 2) })).toThrow(/роли всех источников/u);
  });

  it('отклоняет перевёрнутый bbox, несуществующую родительскую область, циклы и выдуманные поля CAD', () => {
    for (const invalid of [
      { ...annotation, blocks: [{ ...annotation.blocks[0], bbox: [600, 100, 500, 900] }] },
      { ...annotation, accessories: [{ ...annotation.accessories[0], parentId: 'missing' }] },
      { ...annotation, accessories: [{ ...annotation.accessories[0], parentId: 'hooks' }, annotation.accessories[1]] },
      { ...annotation, blocks: [{ ...annotation.blocks[0], width: 610 }] },
      { ...annotation, blocks: [{ ...annotation.blocks[0], dimensions: { widthMm: 610, sourceImage: 4 } }] },
    ]) expect(fastPerceptionSchema.safeParse(invalid).success).toBe(false);
  });

  it('не требует от OpenCode V2 варианта глубины GLM', () => {
    const request = fastPerceptionCall({ ...input, modelId: 'opencode/qa-vision' }, { session: 'native', deadline: Infinity }, { imageSizes });
    expect(request.forceTool).toBe('furniture_perceive_casework');
    expect(request.recovery).toBeUndefined();
  });

  it('не принимает частичный или неструктурированный ответ и не добирает детали новыми вызовами', async () => {
    const missing = { ...annotation, sources: annotation.sources.slice(0, 2) };
    const call = vi.fn(async () => toolMessage(missing));
    await expect(perceiveCasework(input, { session: 'perception', deadline: Infinity, call }, { imageSizes })).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(call).toHaveBeenCalledTimes(1);
    expect(() => readFastPerception(input, { role: 'assistant', content: '```json\n{}\n```' }, 'json')).toThrow(/полную проверяемую/u);
  });

  it('не принимает оптические отметки наружных стыков от провайдера',()=>{
    const raw={...annotation,blocks:[{...annotation.blocks[0],observedClosureSeams:[
      {leftMm:16,rightMm:664,dividerBottomMm:430,frontYmm:470},
    ]}]};
    expect(fastPerceptionSchema.safeParse(raw).success).toBe(true);
    expect(()=>readFastPerception(input,jsonMessage(raw),'json',imageSizes)).toThrow(/проверяемую/u);
  });
});
