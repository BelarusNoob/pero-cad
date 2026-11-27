import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFastCasework, type CaseworkInput } from '../src/fast-casework.js';
import type { FastSources } from '../src/fast-sources.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { createInferenceWatchdog } from '../src/inference-watchdog.js';
import { DEFAULT_WEB_MODEL } from '../src/model-catalog.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { modelError, webSpecSchema } from '../src/spec.js';

const call = vi.hoisted(() => vi.fn<(input: ModelCall) => Promise<ProviderMessage>>());
const collect = vi.hoisted(() => vi.fn<(input: WebTurnInput) => Promise<FastSources>>());
const legacy = vi.hoisted(() => vi.fn());
vi.mock('../src/go.js', () => ({ callModel: call }));
vi.mock('../src/fast-sources.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/fast-sources.js')>(), collectFastSources: collect,
}));
vi.mock('../src/planner.js', () => ({ planWebTurn: legacy }));
import { designWebFurniture } from '../src/design-web-furniture.js';
import { reviewedCaseworkInput } from '../src/dimension-casework.js';
import { userBrief } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import * as facadeRefinement from '../src/fast-appearance.js';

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
  it.each([
    ['Габариты изделия 800 × 950 × 550 мм, включая фурнитуру.', 'including-hardware'],
    ['Ширина шкафа 800 мм. Высота 950 мм. Глубина 55 см по выступающей фурнитуре.', 'including-hardware'],
    ['Глубина с ручками 550 мм. Высота 950 мм. Ширина 800 мм.', 'including-hardware'],
    ['Габариты корпуса 800 × 950 × 550 мм, без учёта вылета ручек.', 'closed-panels'],
    ['Глубина закрытого корпуса 550 мм. Ширина 800 мм. Высота 950 мм.', 'closed-panels'],
    ['Габариты корпуса 800 × 950 × 550 мм, исключая ручки.', 'closed-panels'],
  ] as const)('переносит явно указанную глубину из рабочей карточки в физический габарит: %s', async (size, datum) => {
    const [photo]=await images();
    collect.mockResolvedValue({notes:[],views:[],hints:[],roles:['appearance'],sizes:[{width:120,height:120}]});
    call.mockResolvedValue(validated({kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
      overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'front'},
      cabinet:{mounting:{support:'floor'},faces:[
        {kind:'door',bbox:[10,10,60,110],pull:{kind:'bar',form:'projecting',bbox:[52,55,56,91]}},
        {kind:'door',bbox:[60,10,110,110],pull:{kind:'bar',form:'projecting',bbox:[64,55,68,91]}},
      ]}}));
    const brief='Собери шкаф по фото. '+size;
    const pending=await designWebFurniture({...turn(brief,[photo]),dimensionReview:{action:'prepare'}});
    if(pending.kind!=='clarify'||!pending.dimensionReview)throw Error(pending.text);
    const draft=JSON.parse(JSON.stringify(pending.dimensionReview)) as NonNullable<typeof pending.dimensionReview>;
    expect(draft.snapshot).toMatchObject({kind:'casework',depthDatum:datum});
    expect(draft.groups[0].dimensions.map(({id,valueMm,source})=>[id,valueMm,source]))
      .toEqual([['width',800,'user'],['height',950,'user'],['depth',550,'user']]);
    const confirm=async(saved:typeof draft,depth=550)=>{
      const result=await designWebFurniture({...turn('Подтверждаю размеры.'),dimensionReview:{action:'confirm',draft:saved}});
      if(result.kind!=='propose')throw Error(result.text);
      const scene=compileScene(result.spec), hardware=scene.solids?.filter(part=>part.role==='handle')??[];
      expect(hardware).toHaveLength(2);
      const extents=scene.bounds.max.map((value,axis)=>value-scene.bounds.min[axis]);
      const closed=Math.max(...scene.panels.map(part=>part.max[2]))-Math.min(...scene.panels.map(part=>part.min[2]));
      expect(extents.slice(0,2)).toEqual([800,950]);
      expect(closed).toBeCloseTo(result.spec.modules[0].depth);
      if(datum==='including-hardware'){
        expect(extents[2]).toBeCloseTo(depth);
        expect(closed).toBeLessThan(depth);
      }else{
        expect(closed).toBeCloseTo(depth);
        expect(extents[2]).toBeGreaterThan(depth);
      }
      return result.spec;
    };
    const built=await confirm(draft);
    const saved=structuredClone(draft);
    if(saved.snapshot.kind!=='casework')throw Error('Ожидалась карточка корпуса.');
    saved.snapshot.depthDatum='closed-panels';
    saved.snapshot.requestText='Габариты изделия 800 × 950 × 550 мм.';
    expect(reviewedCaseworkInput(saved).depthDatum).toBe(datum);
    expect(await confirm(saved)).toEqual(built);
    if(size.includes('исключая ручки')){
      const direct=compileScene(compileFastCasework({...reviewedCaseworkInput(saved),requestText:brief}).spec);
      expect(direct.solids?.filter(part=>part.role==='handle')).toHaveLength(2);
      expect(direct.bounds.max[2]-direct.bounds.min[2]).toBeGreaterThan(550);
    }
    if(size.includes('включая фурнитуру')){
      const revised=await designWebFurniture({...turn('Глубина 560 мм.'),dimensionReview:{action:'revise',draft:saved}});
      if(revised.kind!=='clarify'||!revised.dimensionReview)throw Error(revised.text);
      expect(reviewedCaseworkInput(revised.dimensionReview).depthDatum).toBe(datum);
      await confirm(revised.dimensionReview,560);
      const tooShallow=structuredClone(draft);
      tooShallow.groups[0].dimensions.find(row=>row.id==='depth')!.valueMm=66;
      const conflict=await designWebFurniture({...turn('Подтверждаю.'),dimensionReview:{action:'confirm',draft:tooShallow}});
      expect(conflict).toMatchObject({kind:'clarify',text:expect.stringMatching(/общую глубину 66 мм.*фурнитура/u)});
    }
    expect(call).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('оставляет неподтверждённое направление группы в карточке даже при известных наружных размерах',async()=>{
    const [photo]=await images();
    collect.mockResolvedValue({notes:[],views:[],hints:[],roles:['appearance'],sizes:[{width:120,height:120}]});
    call.mockResolvedValue(validated({kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
      overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'front'},
      cabinet:{faces:[{kind:'door',count:2,bbox:[10,10,110,110]}]}}));
    const proposal=await designWebFurniture(turn('Собери шкаф по фото. Габариты изделия 600 × 600 × 400 мм.',[{...photo,name:'Общий вид.png'}]));
    expect(proposal.kind).toBe('clarify');
    if(proposal.kind!=='clarify')throw Error(proposal.text);
    expect(proposal.text).toContain('Направление швов');
    expect(proposal.dimensionReview?.snapshot.kind).toBe('casework');
  });
  it('останавливает недопустимый контур из локальной разметки с понятным уточнением вместо сообщения схемы', async () => {
    const [photo] = await images();
    collect.mockResolvedValue({ notes: [], views: [], hints: [], roles: ['appearance'], sizes: [{ width: 120, height: 120 }] });
    call.mockResolvedValue(validated({ kind: 'cabinet', subject: 'Шкаф', sources: [{ image: 1, role: 'appearance' }],
      overview: { image: 1, quad: [[10, 10], [110, 10], [110, 110], [10, 110]], framing: 'full', pose: 'front' },
      cabinet: { faces: [{ kind: 'door', bbox: [10, 10, 110, 110] }] } }));
    const refinement = vi.spyOn(facadeRefinement, 'refineFacadeLayout').mockImplementationOnce(async raw => {
      const broken = structuredClone(raw);
      broken.blocks[0].bbox[2] = 1051;
      return broken;
    });
    try {
      const result = await designWebFurniture(turn('Собери шкаф по фото. Высота 600 мм, остальное оцени.', [{ ...photo, name: 'Общий вид.png' }]));
      expect(result).toEqual({ kind: 'clarify', text:
        'Не удалось согласовать наружные границы корпуса. Уточните его габариты или отметьте границы на общем виде.' });
      expect(refinement).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledTimes(1);
    } finally { refinement.mockRestore(); }
  });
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

  it.each(['default', 'selected', 'free'] as const)('сохраняет нужное чтение конструкции для выбранного режима %s', async mode => {
    const [photo] = await images();
    const source: CaseworkInput = { brief: 'Комод. Габариты изделия 700 × 890 × 450 мм.',
      layout: { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [
        { id: 'body', kind: 'cabinet', bbox: [100, 100, 900, 900], faces: [
          { kind: 'drawer', count: 2, repeat: 'y', bbox: [125, 125, 875, 875], pull: { kind: 'edge' } },
        ] },
      ] } };
    const current = compileFastCasework(source).spec;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      call.mockImplementation(async request => {
        expect(request.forceTool).toBe('furniture_perceive_photo_dimensions');
        expect(request.deadline).toBe(mode === 'free' ? Date.now() + 90_000 : Infinity);
        const watch = createInferenceWatchdog(request.deadline);
        try {
          for (let i = 0; i < 3; i++) {
            vi.advanceTimersByTime(120_000);
            if (watch.signal.aborted) throw modelError('PROVIDER_TIMEOUT', 'Истекло время ожидания данных.');
            watch.touch();
          }
          return { role: 'assistant', tool_calls: [{ id: 'photo', type: 'function', function: {
            name: request.forceTool!, arguments: JSON.stringify({ kind: 'cabinet', subject: 'Комод',
              overview: { image: 1, framing: 'full', pose: 'front', quad: [[12, 12], [108, 12], [108, 108], [12, 108]] },
              cabinet: { mounting: { support: 'floor' }, faces: [{ kind: 'drawer', count: 2, repeat: 'y', bbox: [15, 15, 105, 105],
                pull: { kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top', bbox: [22, 15, 98, 21] } }] } }),
          } }] };
        } finally {
          watch.close();
        }
      });
      const result = designWebFurniture({ ...turn('Сделай ручки как на новом фото.', [{ ...photo, source: 'current' }]), current,
        caseworkSource: source, modelId: mode === 'free' ? 'opencode/mock-vision' : mode === 'selected' ? DEFAULT_WEB_MODEL : undefined });
      if (mode === 'free') await expect(result).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
      else {
        const revised = await result;
        if (revised.kind !== 'propose') throw Error(revised.text);
        expect(revised.execution).toBe('fast-casework');
        const fronts = compileScene(revised.spec).panels.filter(panel => panel.role === 'drawer-front');
        expect(fronts).toHaveLength(2);
        for (const panel of fronts) expect(panel.milling).toContainEqual(expect.objectContaining({ boundary: 'edge-open' }));
      }
      expect(call).toHaveBeenCalledTimes(1);
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('передаёт Go только нужный целевой вид при полной локальной проверке пакета', async () => {
    const attached = await images();
    call.mockImplementation(async request => {
      expect(request.tools).toEqual([]);
      expect(request.recovery).toBeUndefined();
      expect(request.outputValidator?.operation).toBe('furniture_perceive_casework');
      expect(request.forceTool).toBeUndefined();
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
      const envelope = JSON.parse(payloads(request)[0].text!);
      expect(envelope.readDrawing).toEqual({ unitsLeftToRight: [{ widthMm: 640, heightMm: 780 }] });
      expect(envelope.writtenRequirements).toEqual({ quantities: {}, visibleAccessories: [] });
      expect(payloads(request)[0].text).not.toMatch(/EGGER|полк/u);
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

  it('использует буквальные наружные количества и размерный профиль без назначения деталей корпусу', async () => {
    const right = { ...view, widthMm: 620, bounds: { ...view.bounds, left: 130, right: 230 },
      topBox: { heightMm: 180, bottomMm: 600 }, profile: { aspect: .8, steps: [{ from: 0, to: .65, height: 1 }, { from: .65, to: 1, height: .42 }] } };
    const measured = { ...proof, views: [right, view], notes: [{ ...card, requirements: [...card.requirements,
      'Две зеркальные двери. Один выдвижной ящик. Две откидные секции. Настенное зеркало. Вешалка на 5 крючков.'] }] };
    collect.mockResolvedValue(measured);
    call.mockImplementation(async request => {
      const envelope = JSON.parse(payloads(request)[0].text!);
      expect(envelope).toMatchObject({ independentFurnitureUnits: 2, readDrawing: { unitsLeftToRight: [
        { widthMm: 640, heightMm: 780 }, { widthMm: 620, heightMm: 780, outlineSteps: [[0, .65, 1], [.65, 1, .42]], upperTierRatio: .231 },
      ] }, writtenRequirements: { quantities: { mirrorDoors: 2, drawers: 1, flaps: 2, hooks: 5 } } });
      expect(envelope.writtenRequirements.quantities).not.toHaveProperty('shelves');
      expect(envelope.writtenRequirements).not.toHaveProperty('parentId');
      expect((request.messages[0] as { content: string }).content).toContain('При расхождении верни видимое количество');
      throw modelError('PROVIDER_AUTH', 'Остановка перед сборкой фикстуры');
    });
    await expect(designWebFurniture(turn('Собери шкаф по чертежу и фото.', await images()))).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('оставляет полный разбор при недочитанной карточке', async () => {
    collect.mockResolvedValue({ ...proof, notes: [{ ...card, needsOriginal: true }] });
    call.mockImplementation(async request => {
      const envelope = JSON.parse(payloads(request)[0].text!);
      expect(envelope).toHaveProperty('request');
      expect(envelope).not.toHaveProperty('readDrawing');
      expect(envelope).not.toHaveProperty('writtenRequirements');
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(3);
      return validated({ ...example, sources: normalizedRoles });
    });
    await expect(designWebFurniture(turn('Собери шкаф по чертежу и фото.', await images()))).resolves.toMatchObject({ kind: 'propose' });
    expect(call).toHaveBeenCalledTimes(1);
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
    'адресно исправляет видимое расхождение отдельно от восстановления формата: %s', async variant => {
      const observations = structuredClone(example);
      observations.blocks[0].faces[0].count = 1;
      call.mockImplementationOnce(async () => variant === 'уже был повтор JSON' ? { role: 'assistant', content: '{' } : validated(observations));
      call.mockImplementationOnce(async request => {
        expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(1);
        if (variant === 'уже был повтор JSON') return {role:'assistant',tool_calls:[{id:'fixed-format',type:'function',
          function:{name:'furniture_perceive_casework',arguments:JSON.stringify(observations)}}]};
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
      if(variant==='уже был повтор JSON')call.mockImplementationOnce(async request=>{
        expect(JSON.stringify(request.messages)).toContain('Створки по заданию 2');
        const normalized=(box:number[])=>box.map(v=>Math.round(v/120*1000));
        return validated({visualImage:1,coordinates:'normalized-1000',accessories:[],blocks:example.blocks.map(block=>({...block,
          bbox:normalized(block.bbox),faces:block.faces.map(face=>({...face,bbox:normalized(face.bbox)}))}))});
      });
      const result = designWebFurniture(turn('Собери шкаф. Две распашные двери.', await images()));
      if (variant !== 'повторно не прошла сверка') {
        const outcome = await result;
        if (outcome.kind !== 'propose') throw Error(outcome.text);
        expect(compileScene(outcome.spec).motions?.filter(motion => motion.kind === 'door')).toHaveLength(2);
      } else await expect(result).rejects.toMatchObject({ code: 'MODEL_INVALID', message: expect.stringContaining('Створки по заданию') });
      expect(call).toHaveBeenCalledTimes(variant==='уже был повтор JSON'?3:2);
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

  it('строит с первого чтения, когда неподвижная полоса повторяет цоколь с чертежа', async () => {
    const measured = { ...view, plinthMm: 100, columns: [{ ...view.columns[0], bottomMm: 100 }] };
    collect.mockResolvedValue({ ...proof, views: [measured] });
    const block = { ...example.blocks[0], faces: [
      { kind: 'door', bbox: [10, 10, 110, 97], count: 2, repeat: 'x' },
      { kind: 'fixed', bbox: [10, 100, 110, 110], basis: { support: 'plinth' } },
    ] };
    call.mockResolvedValue(validated({ ...example, blocks: [block] }));
    const result = await designWebFurniture(turn('Собери шкаф по чертежу и фото. Две распашные двери.', await images()));
    if (result.kind !== 'propose') throw Error(result.text);
    const scene = compileScene(result.spec);
    expect(scene.panels.filter(part => part.role === 'plinth').map(part => [part.min[1], part.max[1]])).toEqual([[0, 100]]);
    expect(scene.panels.filter(part => part.role === 'fixed-fascia')).toHaveLength(0);
    expect(scene.motions?.filter(motion => motion.kind === 'door')).toHaveLength(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([0, 100])('сохраняет отдельную нижнюю панель и цоколь по чертежу высотой %s мм', async plinth => {
    const measured = { ...view, ...(plinth && { plinthMm: plinth }), columns: [{ ...view.columns[0], bottomMm: plinth }] };
    collect.mockResolvedValue({ ...proof, views: [measured] });
    const block = { ...example.blocks[0], mounting: { support: 'plinth', evidence: 'visual', basis: 'Видна полоса под фасадом.' },
      faces: [{ kind: 'door', bbox: [10, 10, 110, 76] },
        { kind: 'fixed', bbox: [10, 76, 110, plinth ? 97 : 110], basis: { support: 'plinth' } }] };
    call.mockResolvedValue(validated({ ...example, blocks: [block] }));
    const result = await designWebFurniture(turn('Собери шкаф по чертежу и фото.', await images()));
    if (result.kind !== 'propose') throw Error(result.text);
    const scene = compileScene(result.spec);
    expect(scene.panels.filter(part => part.role === 'fixed-fascia')).toHaveLength(1);
    expect(scene.panels.filter(part => part.role === 'plinth')).toHaveLength(plinth ? 1 : 0);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('называет спорный отсек после одной неудачной адресной проверки фасадов', async () => {
    const name = 'Высокий шкаф';
    call.mockResolvedValueOnce(validated({ ...example, blocks: [{ ...example.blocks[0], name, faces: [
      { kind: 'fixed', bbox: [10, 10, 110, 14] },
      { kind: 'door', bbox: [10, 14, 110, 110] },
    ] }] })).mockImplementationOnce(async input => {
      expect(payloads(input)[0].text).toContain(name + ', вертикальный отсек 1');
      return validated({ visualImage: 1, coordinates: 'normalized-1000', partial: true, blocks: [], accessories: [] });
    });
    const result = await designWebFurniture(turn('Собери шкаф по чертежу и фото.', await images()));
    expect(result).toMatchObject({ kind: 'clarify', execution: 'fast-casework',
      text: expect.stringContaining(name + ', вертикальный отсек 1 — уточните, где проходит стык') });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('отправляет явно выбранной free-модели реальный контракт инструмента со всеми кадрами', async () => {
    call.mockImplementation(async request => {
      expect(request.modelId).toBe('opencode/mock-vision');
      expect(request.forceTool).toBe('furniture_perceive_casework');
      expect(payloads(request).filter(part => part.type === 'image_url')).toHaveLength(3);
      expect(payloads(request)[0].text).not.toMatch(/readDrawing|writtenRequirements/u);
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

  it('предлагает размеры всего шкафа после уточнения вместо повторного вопроса о детали', async () => {
    const [original] = await images();
    const request = { ...turn('Оцени все детали шкафа.', [{ ...original, source: 'project', sourceImageNumber: 1 }]), history: [
      { role: 'user' as const, text: 'Сделай шкаф по общему виду. Ручки фрезерованные и без них (от нажатия). Подсветка 3000 К. Шкаф 2400 в высоту.' },
      { role: 'assistant' as const, text: 'Уточните, какую деталь на общем виде нужно оценить.' },
    ] };
    collect.mockResolvedValue({ notes: [], views: [], hints: [], sizes: [{ width: 120, height: 120 }], roles: ['appearance'] });
    call.mockImplementation(async input => {
      expect(input.outputValidator?.operation).toBe('furniture_perceive_photo_dimensions');
      expect(payloads(input).filter(part => part.type === 'image_url')).toHaveLength(1);
      const message = validated({kind:'cabinet',subject:'Шкаф с открытой нишей',sources:[{image:1,role:'appearance'}],
        overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'front'},cabinet:{faces:[
          {kind:'door',bbox:[10,10,65,110],count:2,repeat:'x'}, {kind:'open',bbox:[65,10,110,90]}, {kind:'drawer',bbox:[65,90,110,110]},
        ]}});
      expect(input.outputValidator?.validate(message)).toBe(true);
      return message;
    });
    const result = await designWebFurniture(request);
    if (result.kind !== 'clarify' || !result.dimensionReview) throw Error(result.text);
    expect(result.dimensionReview.groups[0].dimensions).toContainEqual(expect.objectContaining({ id:'height', valueMm:2400, source:'user' }));
    const snapshot = result.dimensionReview.snapshot;
    expect(snapshot.kind).toBe('casework');
    expect(snapshot.brief).toContain('Ручки фрезерованные и без них (от нажатия). Подсветка 3000 К.');
    expect(snapshot.brief).not.toContain('Уточните, какую деталь');
    if (snapshot.kind === 'casework') expect(snapshot.layout.blocks.flatMap(block => block.faces.map(face => face.kind))).toEqual(['door','open','drawer']);
    expect(legacy).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('дочитывает раскладку по тому же фото, когда известен адресат шкафа, а первичная классификация неоднозначна', async () => {
    const [original] = await images();
    collect.mockResolvedValue({ notes: [], views: [], hints: [], sizes: [{ width: 120, height: 120 }], roles: ['appearance'] });
    call.mockResolvedValueOnce(validated({kind:'other',subject:'Мебель по фото',sources:[{image:1,role:'appearance'}]}));
    call.mockImplementationOnce(async input => {
      expect(input.outputValidator?.operation).toBe('furniture_perceive_casework');
      expect(payloads(input).filter(part => part.type === 'image_url').map(part=>part.image_url?.url)).toEqual(['data:image/png;base64,'+original.data]);
      return validated({ ...example, visualImage: 1, sources: [{ image:1,role:'appearance' }] });
    });
    const result = await designWebFurniture(turn('Сделай шкаф по фото. Оцени ширину и высоту.', [original]));
    expect(result).toMatchObject({ kind:'clarify', dimensionReview:{snapshot:{kind:'casework'}} });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('сообщает, какой части исходного вида не хватает, после одного уточнения разметки', async () => {
    const [original] = await images();
    collect.mockResolvedValue({ notes: [], views: [], hints: [], sizes: [{ width: 120, height: 120 }], roles: ['appearance'] });
    const incomplete={kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
      overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'front'}};
    call.mockResolvedValueOnce(validated(incomplete)).mockImplementationOnce(async input => {
      expect(input.forceTool).toBe('furniture_perceive_photo_dimensions');
      return { role:'assistant',tool_calls:[{id:'retry-photo',type:'function',function:{name:input.forceTool!,arguments:JSON.stringify(incomplete)}}] };
    });
    const result=await designWebFurniture(turn('Сделай шкаф по фото. Оцени размеры.', [original]));
    expect(result).toMatchObject({kind:'clarify',text:expect.stringContaining('разделить детали')});
    expect(call).toHaveBeenCalledTimes(2);
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([true,false])('до показа карточки проверяет комплектацию и делает один адресный повтор (%s)', async repaired => {
    const [original] = await images();
    collect.mockResolvedValue({ notes:[],views:[],hints:[],sizes:[{width:120,height:120}],roles:['appearance'] });
    call.mockResolvedValueOnce(validated({kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
      overview:{image:1,quad:[[12,12],[108,12],[108,108],[12,108]],framing:'full',pose:'front'},
      cabinet:{faces:[{kind:'door',bbox:[12,12,108,108]}]}}));
    call.mockImplementationOnce(async input => {
      const initial = payloads(input)[0].text ?? '';
      const layout = JSON.parse(initial.split('Предыдущие видимые поля:\n')[1]);
      expect(initial).toContain('Створки по заданию 2');
      expect(initial).toContain('Требования задания:');
      expect(payloads(input).filter(part => part.type === 'image_url').map(part=>part.image_url?.url)).toEqual(['data:image/png;base64,'+original.data]);
      const blocks = layout.blocks.map((block: typeof layout.blocks[number]) => ({ ...block, faces: block.faces.map((face: unknown) =>
        ({ ...(face as object), ...(repaired && { count:2,repeat:'x' }) })) }));
      return validated({visualImage:1,coordinates:'normalized-1000',blocks,accessories:[]});
    });
    const request=turn('Собери шкаф. Две распашные двери. Оцени размеры по фото.',[original]);
    const found=await designWebFurniture(request);
    expect(found.kind).toBe('clarify');
    expect(call).toHaveBeenCalledTimes(2);
    if(found.kind!=='clarify')throw Error(found.text);
    if(!repaired){
      expect(found.dimensionReview).toBeUndefined();
      expect(found.text).toContain('Створки по заданию 2');
      return;
    }
    expect(found.dimensionReview).toBeDefined();
    const built=await designWebFurniture({...request,text:'',images:[],dimensionReview:{action:'confirm',draft:found.dimensionReview}});
    if(built.kind!=='propose')throw Error(built.text);
    expect(compileScene(built.spec).motions?.filter(motion=>motion.kind==='door')).toHaveLength(2);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('сохраняет первый заказ до выпуска модели и не вносит служебные ответы согласования в задание', () => {
    const first = 'Построй высокий шкаф 2400 в высоту по общему виду.';
    const history: WebTurnInput['history'] = [{ role:'user',text:first }];
    for(let i=0;i<9;i++)history.push({role:'assistant',text:'Нужны детали.'},{role:'user',text:`Материал уточнение ${i}.`});
    history.push({role:'user',text:'Подготовить согласование размеров.'},{role:'user',text:'Нет, уточнить.'});
    const brief = userBrief({ ...turn('Оцени по общему виду и не забудь подсветку.'), history });
    expect(brief.startsWith(first)).toBe(true);
    expect(brief).not.toMatch(/Нужны детали|Подготовить согласование|Нет, уточнить/u);
    expect(brief.endsWith('Оцени по общему виду и не забудь подсветку.')).toBe(true);
  });

  it('для формы вне узких рецептов согласует реальный CAD, а поправку пересчитывает до подтверждения', async () => {
    const [original] = await images();
    collect.mockResolvedValue({ notes:[],views:[],hints:[],sizes:[{width:120,height:120}],roles:['appearance'] });
    const staged = (width: number) => webSpecSchema.parse({version:1,name:'Декоративная подставка',panels:[{
      id:'surface',name:'Опора со скруглениями',uSize:width,vSize:300,thickness:30,materialId:'board-oak',plane:'xz',outline:'rounded',radius:25,
    }]});
    legacy.mockResolvedValueOnce({kind:'propose',text:'Чертёж заполнен.',spec:staged(1200)})
      .mockResolvedValueOnce({kind:'propose',text:'Размер обновлён.',spec:staged(1250)});
    call.mockResolvedValueOnce(validated({kind:'other',subject:'Декоративная подставка',sources:[{image:1,role:'appearance'}],
      overview:{image:1,quad:[[10,10],[110,10],[110,110],[10,110]],framing:'full',pose:'oblique'}}));
    const initial = { ...turn('Сделай декоративную подставку. Ширина изделия 1200 мм. Оцени остальные габариты.', [original]) };
    const preview = await designWebFurniture(initial);
    if(preview.kind!=='clarify'||!preview.dimensionReview)throw Error(preview.text);
    expect(preview.dimensionReview.snapshot).toMatchObject({kind:'general',extents:[1200,30,300]});
    expect(preview.dimensionReview.groups[0].dimensions).toContainEqual(expect.objectContaining({id:'width',valueMm:1200,source:'user'}));
    expect(legacy.mock.calls[0][0].images[0].data).toBe(original.data);
    expect(legacy.mock.calls[0][0].text).toContain('Ширина изделия 1200 мм');

    const revised=await designWebFurniture({...initial,text:'Ширина 1250 мм.',
      images:[{...original,source:'project',sourceTurnOffset:1}],dimensionReview:{action:'revise',draft:preview.dimensionReview}});
    if(revised.kind!=='clarify'||!revised.dimensionReview)throw Error(revised.text);
    expect(revised.dimensionReview.snapshot).toMatchObject({kind:'general',extents:[1250,30,300]});
    expect(legacy.mock.calls[1][0].images[0].data).toBe(original.data);
    expect(legacy.mock.calls[1][0].text).toContain('Ширина изделия 1250 мм');

    const built=await designWebFurniture({...initial,text:'',images:[],dimensionReview:{action:'confirm',draft:revised.dimensionReview}});
    if(built.kind!=='propose')throw Error(built.text);
    expect(built.execution).toBe('local-parameters');
    expect(compileScene(built.spec).bounds.max[0]).toBe(1250);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('не предлагает подтвердить произвольную форму с геометрией, нарушившей явно заданную ось', async () => {
    const actual = webSpecSchema.parse({version:1,name:'Деталь',panels:[{
      id:'part',name:'Полотно',plane:'xz',uSize:580,vSize:360,thickness:20,materialId:'board-oak',
    }]});
    legacy.mockResolvedValueOnce({kind:'propose',text:'Габарит будто бы точный.',spec:actual});
    const result=await designWebFurniture(turn('Сделай опору. Ширина изделия 600 мм, оцени высоту и глубину.'));
    expect(result).toMatchObject({kind:'clarify',text:expect.stringContaining('ширина 600 мм → 580 мм')});
    expect(result).not.toHaveProperty('dimensionReview');
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  it.each(['Спроектируй круглую тумбу.', 'Создай полноценную угловую кухню.', 'Объясни, какие материалы нужны для шкафа.'])(
    'сохраняет специализированный маршрут для запроса «%s»', async text => {
      const input = turn(text, await images());
      expect(await designWebFurniture(input)).toMatchObject({ kind: 'answer' });
      expect(legacy).toHaveBeenCalledWith(input);
      expect(collect).toHaveBeenCalledTimes(text.startsWith('Спроектируй круглую')?1:0);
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
