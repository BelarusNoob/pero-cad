import { Ajv } from 'ajv';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { callModel, type ModelCall, type ProviderMessage } from '../src/go.js';
import type { MeasuredCaseworkPhotoPlan } from '../src/measured-casework-photo-facts.js';
import { addMeasuredSlotGuide, measuredSlotObservationRequest, measuredSlotObservationResponseFormat,
  type MeasuredSlotDispute, type MeasuredSlotRegistration } from '../src/measured-slot-observation.js';
import type { WebTurnInput } from '../src/planner.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';
import { readMeasuredShelfSpecification } from '../src/measured-shelf-specification.js';

const size = { width: 850, height: 520 };
const context = { session: 'registered-slots-unit', deadline: Infinity };
const original = Buffer.from('selected photo bytes').toString('base64');
const input: WebTurnInput = { text: 'Собери корпуса по чертежу и фото.', current: null, history: [], images: [
  { mimeType: 'image/png', data: 'YXJjaGl2ZQ==' }, { mimeType: 'image/jpeg', data: original },
  { mimeType: 'image/png', data: 'dGV4dA==' },
] };
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const json = (message: ProviderMessage) => JSON.parse(message.content!);
const reviewDispute = () => vi.fn<(message: ProviderMessage | undefined, issue: MeasuredSlotDispute) => void>();

function fixture(): { plan: MeasuredCaseworkPhotoPlan; registration: MeasuredSlotRegistration } {
  const view = (widthMm: number): MeasuredCaseworkPhotoPlan['units'][number]['view'] => ({ image: 1, widthMm, heightMm: 2000,
    depthMm: 420, plinthMm: 80, bounds: { left: 0, top: 0, right: 250, bottom: 400 }, imageSize: size, mmPerPixel: 5,
    measurements: [], columns: [], unresolved: [], shells: [{ leftMm: 0, rightMm: widthMm, widthMm, topMm: 2000 }] });
  return { plan: { photo: 2, size, roles: [{ image: 1, role: 'drawing' }, { image: 2, role: 'appearance' },
    { image: 3, role: 'specification' }], push: true, schedule: { mirrors: 2, wallMirrors: 1, drawers: 1, flaps: 2, hooks: 4 },
    units: [{ id: 'u1', view: view(1400), slots: [
      { id: 'c1m', position: 'main', rect: [0,80,560,2000] }, { id: 'c2l1', position: 'low', rect: [560,80,840,540] },
      { id: 'c3l1', position: 'low', rect: [840,80,1400,420] }, { id: 'c3l2', position: 'low', rect: [840,420,1400,710] },
    ] }, { id: 'u2', view: view(1000), slots: [
      { id: 'c1m', position: 'main', rect: [0,80,500,2000] }, { id: 'c2m', position: 'main', rect: [500,80,1000,2000] },
    ] }] }, registration: [{ unit: 'u1', frame: [450,80,720,430], slots: [
      { id: 'c1m', bbox: [450,80,565,416] }, { id: 'c2l1', bbox: [565,330,628,416] },
      { id: 'c3l1', bbox: [628,357,720,416] }, { id: 'c3l2', bbox: [628,305,720,357] },
    ] }, { unit: 'u2', frame: [60,100,240,430], slots: [
      { id: 'c1m', bbox: [60,100,150,416] }, { id: 'c2m', bbox: [150,100,240,416] },
    ] }] };
}

function reading() {
  return { roles: ['door', 'closed', 'closed', 'closed', 'mirror', 'mirror'],
    pulls: [{ slot: 5, kind: 'edge', bbox: [146,270,149,345], sameFinish: true }],
    accessories: [{ unit: 1, kind: 'mirror', bbox: [584,127,655,254] }, { unit: 1, kind: 'hooks', bbox: [575,270,650,284] }] };
}

async function photographicInput({ width, height }: typeof size, details = '') {
  const source = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="${width}" height="${height}" fill="#775544"/>${details}</svg>`)).jpeg({ quality: 94 }).toBuffer();
  return { ...input, images: [input.images[0], { mimeType: 'image/jpeg', data: source.toString('base64') }, input.images[2]] };
}

function pictureParts(request: ModelCall) {
  return (request.messages[1] as { content: Array<{ type: string; text?: string; image_url?: { url: string } }> }).content;
}

describe('Чтение отделки в зарегистрированных фасадных зонах', () => {
  it('назначает индексы по плану при перестановке корпусов и слотов и передаёт только исходный общий вид', () => {
    const { plan, registration } = fixture();
    const reordered = [...registration].reverse().map(unit => ({ ...unit, slots: [...unit.slots].reverse() }));
    const validate = vi.fn(() => true);
    const { request, decode } = measuredSlotObservationRequest(input, plan, reordered, context, validate)!;
    const canonical = measuredSlotObservationRequest(input, plan, registration, context, validate)!;
    expect(request).toMatchObject({ jsonObject: true, tools: [], retryConnection: false, visualRead: 'measured' });
    expect(request.messages).toEqual(canonical.request.messages);
    const messages = request.messages as Array<{ role: string; content: string | [{ text: string }, unknown] }>;
    expect(messages[0].content).toContain('внутри рамки фасада');
    expect(messages[0].content).toContain('зеркала на стене');
    const [description, attached] = messages[1].content as [{ text: string }, unknown];
    expect(attached).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + original } });
    expect(JSON.parse(description.text)).toEqual({ image: 2, pixels: size, signed: { mirrorDoors: 2, wallMirrors: 1, closedLow: 3 }, units: [
      { unit: 1, frame: [450,80,720,430], slots: [[1,'main',450,80,565,416], [2,'low',565,330,628,416],
        [3,'low',628,357,720,416], [4,'low',628,305,720,357]], builtHorizontals: [
        {kind:'roof',spanMm:[0,1400],levelMm:2000}, {kind:'base',spanMm:[0,1400],levelMm:80,edgePx:[450,416,720]},
      ] },
      { unit: 2, frame: [60,100,240,430], slots: [[5,'main',60,100,150,416], [6,'main',150,100,240,416]], builtHorizontals: [
        {kind:'roof',spanMm:[0,1000],levelMm:2000,edgePx:[60,100,240]}, {kind:'base',spanMm:[0,1000],levelMm:80,edgePx:[60,416,240]},
      ] },
    ] });
    const raw = reply(reading());
    expect(request.outputValidator?.validate(raw)).toBe(true);
    const mapped = decode(raw)!;
    expect(validate).toHaveBeenCalledExactlyOnceWith(mapped);
    expect(json(mapped)).toEqual({ units: [
      { unit: 'u1', frame: [450,80,720,430], roles: [{ slots: ['c1m'], kind: 'door' },
        { slots: ['c2l1','c3l1','c3l2'], kind: 'push-closure' }], pulls: [] },
      { unit: 'u2', frame: [60,100,240,430], roles: [{ slots: ['c1m','c2m'], kind: 'mirror' }],
        pulls: [{ slot: 'c1m', kind: 'edge', bbox: [146,270,149,345], sameFinish: true }] },
    ], accessories: [{ unit: 'u1', kind: 'mirror', bbox: [584,127,655,254] }, { unit: 'u1', kind: 'hooks', bbox: [575,270,650,284] }] });
  });

  it('добавляет данные подписанной полки и зарегистрированных горизонталей без изменения ответа модели', () => {
    const { plan, registration } = fixture();
    const left = plan.units[0].view, right = plan.units[1].view;
    plan.separateShelves = { count:2, sizesMm:[[680,240,22]] };
    left.shells = [{leftMm:0,rightMm:560,widthMm:560,topMm:2000},{leftMm:560,rightMm:840,widthMm:280,topMm:540},
      {leftMm:840,rightMm:1400,widthMm:560,topMm:710}];
    left.columns = [{leftMm:840,rightMm:1400,clearWidthMm:560,clearWidthSource:'label',topMm:710,bottomMm:80,
      shelfLevelsMm:[398,504],shelves:[{levelMm:398,toMm:420,confirmed:true},{levelMm:504,toMm:526,confirmed:false}]}];
    right.topBox = {bottomMm:1600,heightMm:400};
    const plain = fixture(), original = measuredSlotObservationRequest(input, plain.plan, plain.registration, context, () => true)!;
    const selection = measuredSlotObservationRequest(input, plan, registration, context, () => true)!;
    const [data] = pictureParts(selection.request);
    const payload = JSON.parse(data.text!);
    expect(payload.signed.separateShelves).toEqual({count:2,sizesMm:[[680,240,22]]});
    expect(payload.units[0].builtHorizontals).toEqual([
      {kind:'roof',spanMm:[0,560],levelMm:2000,edgePx:[450,80,565]},
      {kind:'deck',spanMm:[840,1400],levelMm:710,edgePx:[628,305,720]},
      {kind:'deck',spanMm:[560,840],levelMm:540,edgePx:[565,330,628]},
      {kind:'inside-shelf',spanMm:[840,1400],levelMm:420,edgePx:[628,357,720]},
      {kind:'base',spanMm:[0,1400],levelMm:80,edgePx:[450,416,720]},
    ]);
    expect(payload.units[1].builtHorizontals).toContainEqual({kind:'tier-floor',spanMm:[0,1000],levelMm:1600});
    expect(selection.request.responseFormat).toEqual(original.request.responseFormat);
    expect(selection.decode(reply(reading()))).toEqual(original.decode(reply(reading())));
    expect(selection.request.messages[0].content).toMatch(/собственной толщиной.*примыканием к опоре/u);
  });

  it('сохраняет только числа в бесспорно подписанном объёме отдельных полок', () => {
    expect(readMeasuredShelfSpecification(['11 внутренних полок и одна полка в коробе. Реечная панель и полка 1050 × 250 × 30 мм.']))
      .toEqual({sizesMm:[[1050,250,30]]});
    expect(readMeasuredShelfSpecification(['Полка настенная: 64,5 x 27 x 2,2 см, количество 2 шт.']))
      .toEqual({sizesMm:[[645,270,22]],count:2});
    expect(readMeasuredShelfSpecification(['На стене две полки. Внутри отсека 5 полок.'])).toEqual({count:2});
    expect(readMeasuredShelfSpecification(['Одна отдельная полка 600 × 240 × 22 мм слева.', 'Одна настенная полка 600 × 240 × 22 мм справа.']))
      .toEqual({sizesMm:[[600,240,22]]});
    expect(readMeasuredShelfSpecification(['2–3 настенные полки. Ориентировочно 4 отдельные полки.'])).toBeUndefined();
    expect(readMeasuredShelfSpecification(['Отдельная полка. Без навесных полок. 7 полок. Одна отдельная полка внутри отсека. Настенная полка 600 × 200 × 16 мм не нужна.'])).toBeUndefined();
    expect(readMeasuredShelfSpecification(['Две настенные полки.', 'Три навесные полки.'])).toBeUndefined();
    expect(readMeasuredShelfSpecification(['Добавь ещё одну настенную полку 600 × 240 × 22 мм.']))
      .toEqual({sizesMm:[[600,240,22]]});
    expect(readMeasuredShelfSpecification(['Всего 0 настенных полок.'])).toEqual({count:0});
  });

  it('нормализует одно и то же наблюдение полки по данным до округления и оставляет порядок и отдельные доски', () => {
    const {plan,registration}=fixture();
    const review=reviewDispute();
    const reader=measuredSlotObservationRequest(input,plan,registration,context,()=>true,review)!;
    const baseline=reading(), upper={unit:1,kind:'shelf',bbox:[490,270,690,282]}, lower={unit:1,kind:'shelf',bbox:[490,298,690,310]};
    const sameUpper={unit:'1',kind:'shelf',bbox:[['490.0',270],[690,282]]};
    const data={...baseline,accessories:[baseline.accessories[0],upper,baseline.accessories[1],lower]};
    const repeated=reply({...data,accessories:[baseline.accessories[0],sameUpper,baseline.accessories[1],lower,
      ...Array.from({length:12},()=>upper)]});
    expect(reader.request.outputValidator!.validate(repeated)).toBe(true);
    expect(reader.decode(repeated)).toEqual(reader.decode(reply(data)));
    const reordered=reader.decode(reply({...data,accessories:[baseline.accessories[0],lower,upper,baseline.accessories[1],sameUpper]}))!;
    expect(json(reordered).accessories.filter((part:{kind:string})=>part.kind==='shelf')).toEqual([
      {unit:'u1',kind:'shelf',bbox:lower.bbox}, {unit:'u1',kind:'shelf',bbox:upper.bbox},
    ]);
    expect(review).not.toHaveBeenCalled();

    const shifted={...upper,bbox:[490.1,270,690,282]};
    const contested=reply({...baseline,accessories:[...baseline.accessories,upper,sameUpper,shifted]});
    expect(()=>reader.request.outputValidator!.validate(contested)).toThrow();
    expect(review.mock.lastCall?.[1]).toMatchObject({schemaPath:'accessories.4.bbox',
      problems:[{field:'accessories',index:4,reason:'competing-box',bbox:shifted.bbox}]});
    const retained=review.mock.lastCall?.[0];
    expect(retained && json(retained).accessories.at(-1).bbox).toEqual(shifted.bbox);
  });

  it('даёт полному наблюдению с неверным числом зеркальных створок дойти до содержательной проверки', () => {
    const { plan, registration } = fixture();
    const validate = vi.fn((_canonical:ProviderMessage) => false);
    const { request } = measuredSlotObservationRequest(input, plan, registration, context, validate)!;
    const seen = reading();
    seen.roles.splice(1,3,'open','mirror','closed');
    expect(request.outputValidator?.validate(reply(seen))).toBe(false);
    expect(validate).toHaveBeenCalledOnce();
    expect(json(validate.mock.calls[0][0])).toMatchObject({ units: [
      { unit: 'u1', roles: [{ kind: 'door' }, { kind: 'open' }, { kind: 'mirror' }, { kind: 'push-closure' }] },
      { unit: 'u2', roles: [{ kind: 'mirror', slots: ['c1m','c2m'] }] },
    ], accessories: [{ kind: 'mirror', unit: 'u1' }, { kind: 'hooks', unit: 'u1' }] });
  });

  it.each([
    { 6: { role: 'mirror' }, 3: 'closed', 4: { kind: 'closed' }, 1: 'door', 5: 'mirror', 2: 'closed' },
    { mirror: [6, '5'], closed: ['4', 3, 2], door: [1] },
    reading().roles.map((kind, i) => ({ slot: String(i + 1), kind })).reverse(),
  ].map(roles => ({ roles })))('приводит полную адресную запись ролей к порядку исходной разметки', ({ roles }) => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    const expected = selection.decode(reply(reading()));
    const seen = reply({ ...reading(), roles });
    expect(selection.decode(seen)).toEqual(expected);
    expect(selection.request.outputValidator?.validate(seen)).toBe(true);
    expect(verify).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it.each([
    { 1: 'door', 2: 'closed', 3: 'closed', 4: 'closed', 6: 'mirror' },
    { 1: 'door', 2: 'closed', 3: 'closed', 4: 'closed', 5: 'mirror', 7: 'mirror' },
    { 0: 'door', 2: 'closed', 3: 'closed', 4: 'closed', 5: 'mirror', 6: 'mirror' },
    { '01': 'door', 2: 'closed', 3: 'closed', 4: 'closed', 5: 'mirror', 6: 'mirror' },
    { 1: { role: 'door', kind: 'door' }, 2: 'closed', 3: 'closed', 4: 'closed', 5: 'mirror', 6: 'mirror' },
    { 1: 'door', closed: [2, 3, 4], mirror: [5, 6] },
    { door: [1], closed: [2, 3, 4], mirror: [5, '5', 6] },
    { door: [1], closed: [2, 3, 4, '0'], mirror: [5, 6] },
    { door: [1], closed: [2, 3, 4], mirror: [5, 6], unknown: [] },
    reading().roles.map((kind, i) => ({ slot: i === 5 ? 5 : i + 1, kind })),
    [...reading().roles.slice(0, 5), { slot: 6, kind: 'mirror' }],
  ].map(roles => ({ roles })))('отклоняет неполное, повторное или смешанное присвоение ролей', ({ roles }) => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    const seen = reply({ ...reading(), roles });
    expect(selection.decode(seen)).toBeUndefined();
    expect(() => selection.request.outputValidator?.validate(seen)).toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
    expect(verify).not.toHaveBeenCalled();
  });

  it('не принимает последнее значение повторённого ключа исходного JSON даже при экранированном индексе', () => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    const { pulls, accessories } = reading();
    const message: ProviderMessage = { role: 'assistant', content: '```json\n' +
      '{"roles":{"1":"door","\\u0031":"open","2":"closed","3":"closed","4":"closed","5":"mirror","6":"mirror"},' +
      JSON.stringify({ pulls, accessories }).slice(1) + '\n```' };
    expect(selection.decode(message)).toBeUndefined();
    expect(() => selection.request.outputValidator?.validate(message)).toThrow(expect.objectContaining({ observationIssue: 'invalid-field' }));
    expect(verify).not.toHaveBeenCalled();
  });

  it('выдаёт провайдеру строгую позиционную схему с точной длиной и явным unresolved', () => {
    const { plan, registration } = fixture();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, () => true)!;
    const format = measuredSlotObservationResponseFormat(6, 2, plan.size);
    expect(selection.request.responseFormat).toEqual(format);
    expect(selection.request.jsonObject).toBe(true);
    expect(format).toMatchObject({ type: 'json_schema', json_schema: { name: 'furniture_read_registered_facade_slots', strict: true, schema: {
      type: 'object', anyOf: expect.arrayContaining([expect.objectContaining({ properties: expect.objectContaining({ roles: {
        type: 'array', minItems: 6, maxItems: 6, items: { type: 'string', enum: ['door','mirror','open','fixed','closed','drawer','flap'] },
      } }) })]),
    } } });
    const validate = new Ajv({ strict: true }).compile(format.json_schema.schema);
    const observed = reading(), unspecifiedFinish = { ...observed, pulls: [{ ...observed.pulls[0], sameFinish: null }] };
    expect(validate(observed)).toBe(true);
    expect(validate(unspecifiedFinish)).toBe(true);
    expect(json(selection.decode(reply(unspecifiedFinish))!).units[1].pulls[0]).not.toHaveProperty('sameFinish');
    expect(validate({ status: 'unresolved' })).toBe(true);
    expect(validate({ status: 'unresolved', roles: observed.roles })).toBe(false);
    expect(validate({ ...observed, roles: observed.roles.slice(1) })).toBe(false);
    expect(validate({ ...observed, roles: { mirror: [5,6], closed: [2,3,4], door: [1] } })).toBe(false);
    expect(validate({ ...observed, pulls: [{ ...observed.pulls[0], slot: 7 }] })).toBe(false);
    expect(validate({ ...observed, accessories: [{ ...observed.accessories[0], unit: 3 }] })).toBe(false);
    expect(validate({ ...observed, accessories: [{ ...observed.accessories[0], bbox: [1,2,851,4] }] })).toBe(false);
  });

  it('различает отдельное настенное зеркало и зеркальную створку до успешной квитанции', () => {
    const { plan, registration } = fixture();
    const validate = vi.fn(() => true);
    const { request } = measuredSlotObservationRequest(input, plan, registration, context, validate)!;
    const seen = reading();
    seen.accessories.shift();
    expect(() => request.outputValidator?.validate(reply(seen))).toThrow(expect.objectContaining({ observationIssue: 'count-mismatch',
      observationField: 'accessories' }));
    expect(validate).toHaveBeenCalledOnce();
    const alias = reading();
    alias.accessories[0] = { unit: 2, kind: 'mirror', bbox: [76,125,135,366] };
    expect(() => request.outputValidator?.validate(reply(alias))).toThrow(expect.objectContaining({ observationField: 'accessories.0.bbox' }));
  });

  it('оставляет неразличимую роль без успешной проверки, сохраняет реально видимые механизмы вне подписанного push', () => {
    const { plan, registration } = fixture(), validate = vi.fn(() => true);
    const { request, decode } = measuredSlotObservationRequest(input, plan, registration, context, validate)!;
    const unresolved = reply({ status: 'unresolved' });
    expect(request.outputValidator?.validate(unresolved)).toBe(false);
    expect(decode(unresolved)).toEqual(unresolved);
    expect(validate).not.toHaveBeenCalled();
    const other = measuredSlotObservationRequest(input, { ...plan, push: false }, registration, context, validate)!;
    const observed = reading();
    observed.roles.splice(1,3,'drawer','flap','flap');
    expect(other.request.outputValidator?.validate(reply(observed))).toBe(true);
    expect(json(other.decode(reply(observed))!).units[0].roles).toEqual([
      { slots: ['c1m'], kind: 'door' }, { slots: ['c2l1'], kind: 'drawer' }, { slots: ['c3l1','c3l2'], kind: 'flap' },
    ]);
  });

  it.each([
    ['roles', (seen: ReturnType<typeof reading>) => seen.roles.pop()],
    ['roles.0', (seen: ReturnType<typeof reading>) => { seen.roles[0] = 'closed'; }],
    ['roles.1', (seen: ReturnType<typeof reading>) => { seen.roles[1] = 'drawer'; }],
    ['pulls.0.slot', (seen: ReturnType<typeof reading>) => { seen.pulls[0].slot = 99; }],
    ['pulls.0.bbox', (seen: ReturnType<typeof reading>) => { seen.pulls[0].slot = 1; }],
    ['pulls.0.bbox', (seen: ReturnType<typeof reading>) => { seen.pulls[0].bbox = [147,270,153,345]; }],
    ['pulls.1.slot', (seen: ReturnType<typeof reading>) => { seen.pulls.push({ ...seen.pulls[0] }); }],
    ['accessories.0.unit', (seen: ReturnType<typeof reading>) => { seen.accessories[0].unit = 3; }],
    ['accessories.0.unit', (seen: ReturnType<typeof reading>) => { seen.accessories[0].bbox = [385,127,655,254]; }],
    ['accessories.2.bbox', (seen: ReturnType<typeof reading>) => { seen.accessories.push({ ...seen.accessories[0], bbox:[585,127,655,254] }); }],
  ] as const)('отклоняет неверный адрес или поле %s до вызова проверки', (path, damage) => {
    const { plan, registration } = fixture(), validate = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, validate)!;
    const seen = reading();
    damage(seen);
    expect(selection.decode(reply(seen))).toBeUndefined();
    expect(() => selection.request.outputValidator?.validate(reply(seen))).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationField: path,
    }));
    expect(validate).not.toHaveBeenCalled();
  });

  it('отбрасывает попытку подменить исходную геометрию или сообщить несколько JSON', () => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true);
    const { request, decode } = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    expect(decode(reply({ ...reading(), units: registration }))).toBeUndefined();
    expect(() => request.outputValidator?.validate({ role: 'assistant', content: '{}\n{}' })).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'invalid-json',
    }));
    expect(verify).not.toHaveBeenCalled();
  });

  it('отказывается формировать запрос при неполной, задвоенной или не связанной с кадром регистрации', () => {
    const { plan, registration: [left, right] } = fixture(), validate = vi.fn(() => true);
    for (const candidate of [[left], [left,left], [left,{ ...right, unit: 'unknown' }], [left,{ ...right, frame: [0,0,920,430] }],
      [left,{ ...right, slots: [right.slots[0], right.slots[0]] }], [left,{ ...right, slots: [right.slots[0], { id: 'c2m', bbox: [140,100,240,416] }] }],
      [left,{ ...right, slots: [right.slots[0], { id: 'c2m', bbox: [150,100,261,416] }] }]] satisfies MeasuredSlotRegistration[]) {
      expect(measuredSlotObservationRequest(input, plan, candidate, context, validate)).toBeUndefined();
    }
    expect(validate).not.toHaveBeenCalled();
  });

  it('принимает два угла и десятичные координаты в содержащих пиксельных ячейках', () => {
    const { plan, registration: [a,b] } = fixture();
    const registration: MeasuredSlotRegistration = [{ ...a, frame: [449.4,79.6,720.2,430.7] }, b];
    const verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    expect(JSON.parse(pictureParts(selection.request)[0].text!).units[0].frame).toEqual([449,79,721,431]);
    const base = reading();
    const seen = { ...base, pulls: [{ ...base.pulls[0], slot: '5', bbox: [['146.25', '270.3'], [148.6, '345.1']] }],
      accessories: [{ unit: '1', kind: 'mirror', bbox: [['584.2', '126.9'], ['721', 254.1]] }] };
    expect(selection.request.outputValidator?.validate(reply(seen))).toBe(true);
    expect(json(selection.decode(reply(seen))!)).toMatchObject({ units: [{ frame: [449.4,79.6,720.2,430.7] },
      { pulls: [{ slot: 'c1m', bbox: [146,270,149,345] }] }], accessories: [{ unit: 'u1', bbox: [584,127,721,254] }] });
    const throughCorner = { ...seen, accessories: [{ ...seen.accessories[0], bbox: [[584,'78.9'],['721.1',254]] }] };
    expect(selection.decode(reply(throughCorner))).toBeUndefined();
    expect(selection.decode(reply({ ...seen, pulls: [{ ...seen.pulls[0], slot: '5.1' }] }))).toBeUndefined();
    expect(selection.decode(reply({ ...seen, pulls: [{ ...seen.pulls[0], bbox: [[149.51,270],[150.4,345]] }] }))).toBeUndefined();
    expect(selection.decode(reply({ ...seen, accessories: [{ ...seen.accessories[0], bbox: [[584,127],[850.1,254]] }] }))).toBeUndefined();
  });

  it('сохраняет полный bbox выносной полки с однозначной опорой у внешнего края', () => {
    const { plan, registration } = fixture();
    const verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    const base = reading(), shelf = { unit: 1, kind: 'shelf', bbox: [610,275,747,292] };
    const seen = reply({ ...base, accessories: [...base.accessories, shelf] });
    expect(selection.request.outputValidator?.validate(seen)).toBe(true);
    expect(json(selection.decode(seen)!).accessories.at(-1)).toEqual({ ...shelf, unit: 'u1' });
    expect(registration[0].frame).toEqual([450,80,720,430]);
  });

  it('отклоняет постороннюю полку, слабую опору, угол и пересечение с соседним корпусом', () => {
    const { plan, registration: [a,b] } = fixture();
    const source = { ...plan, size: { ...plan.size, width: 1000 } };
    const shift = ([l,t,r,b]: [number,number,number,number]): [number,number,number,number] => [l+672,t,r+672,b];
    const registration = [a, { ...b, frame: shift(b.frame), slots: b.slots.map(slot => ({ ...slot, bbox: shift(slot.bbox) })) }];
    const verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, source, registration, context, verify)!;
    for (const bbox of [
      [260,260,415,282], // outside either owner
      [664,270,750,294], // centre inside, insufficient support area
      [701,275,747,292], // centre outside the supposed owner
      [595,78,724,97], // through two edges despite sufficient area
      [607,270,742,290], // strong primary support, also crosses the neighbouring frame
    ]) {
      const base = reading();
      const attempted = reply({ ...base, pulls: [], accessories: [...base.accessories, { unit: 1, kind: 'shelf', bbox }] });
      expect(selection.decode(attempted)).toBeUndefined();
      expect(() => selection.request.outputValidator?.validate(attempted)).toThrow(expect.objectContaining({
        code: 'MODEL_INVALID', observationField: 'accessories.2.unit',
      }));
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it('передаёт все наблюдения для исправления одного неверного адреса и удерживает отказ', () => {
    const { plan, registration } = fixture();
    const verify = vi.fn(() => true), dispute = reviewDispute();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify, dispute)!;
    const base = reading(), shelf = { unit: 2, kind: 'shelf', bbox: [610,275,747,292] };
    const seen = reply({ ...base, accessories: [...base.accessories, shelf] });
    expect(() => selection.request.outputValidator?.validate(seen)).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'unmatched-source', observationField: 'accessories.2.unit',
    }));
    expect(verify).not.toHaveBeenCalled();
    expect(dispute).toHaveBeenCalledOnce();
    const [retained, issue] = dispute.mock.calls[0];
    expect(issue).toEqual({ rejectionKind: 'unmatched-source', schemaPath: 'accessories.2.unit', problems: [
      { field: 'accessories', index: 2, reason: 'wrong-owner', address: 2, kind: 'shelf', bbox: shelf.bbox },
    ] });
    expect(json(retained!)).toMatchObject({ units: [
      { unit: 'u1', roles: [{ kind: 'door' }, { kind: 'push-closure', slots: ['c2l1','c3l1','c3l2'] }] },
      { unit: 'u2', roles: [{ kind: 'mirror', slots: ['c1m','c2m'] }] },
    ], accessories: [{ unit: 'u1', kind: 'mirror' }, { unit: 'u1', kind: 'hooks' }, { ...shelf, unit: 'u2' }] });
    expect(selection.decode(seen)).toBeUndefined();
  });

  it('передаёт исходный bbox второй ручки и обе группы ролей в отдельный обработчик спора', () => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true), dispute = reviewDispute();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify, dispute)!;
    const base = reading(), bbox = [72.3,272.6,84.8,345.2], first = [146.2,269.8,149.1,344.7];
    const message = reply({ ...base, pulls: [{ ...base.pulls[0], bbox: first }, { slot: 6, kind: 'bar', bbox }] });
    expect(() => selection.request.outputValidator?.validate(message)).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'unmatched-source', observationField: 'pulls.1.bbox',
    }));
    expect(verify).not.toHaveBeenCalled();
    expect(dispute).toHaveBeenCalledOnce();
    expect(dispute.mock.calls[0][1]).toMatchObject({ problems: [{ field: 'pulls', index: 1, address: 6, kind: 'bar', bbox, reason: 'off-slot' }] });
    expect(json(dispute.mock.calls[0][0]!)).toMatchObject({ units: [{ roles: [{ kind: 'door' }, { kind: 'push-closure' }] },
      { roles: [{ kind: 'mirror', slots: ['c1m','c2m'] }], pulls: [{ slot: 'c1m', bbox: first }, { slot: 'c2m', bbox }] }],
    accessories: base.accessories.map(part => ({ ...part, unit: 'u1' })) });
    expect(selection.decode(message)).toBeUndefined();
    expect(dispute).toHaveBeenCalledOnce();
  });

  it.each(['verified','other-facts','drop-pull','review-failed'] as const)('повторно валидирует только полную привязку ручек (%s)',mode=>{
    const {plan,registration}=fixture(), base=reading();
    const original=reply({...base,pulls:[...base.pulls,{slot:6,kind:'bar',bbox:[72,272,85,345]}]});
    const validate=vi.fn(()=>mode!=='review-failed');
    const selection=measuredSlotObservationRequest(input,plan,registration,context,validate,retained=>{
      const canonical=json(retained!);
      canonical.units[1].pulls[1].bbox=[184,272,191,345];
      if(mode==='other-facts')canonical.accessories[0].unit='u2';
      if(mode==='drop-pull')canonical.units[1].pulls.pop();
      return reply(canonical);
    })!;
    if(mode==='verified')expect(selection.request.outputValidator!.validate(original)).toBe(true);
    else expect(()=>selection.request.outputValidator!.validate(original)).toThrow(expect.objectContaining({
      code:'MODEL_INVALID',observationIssue:'unmatched-source',observationField:'pulls.1.bbox',
    }));
    expect(validate).toHaveBeenCalledTimes(mode==='verified'||mode==='review-failed'?1:0);
    expect(selection.decode(original)).toBeUndefined();
  });

  it.each([
    { slot: 5, kind: 'knob', bbox: [185,303,193,314], reason: 'duplicate-address', canonicalSlot: 'c1m' },
    { slot: 6, kind: 'bar', bbox: [146,270,149,345], reason: 'competing-box', canonicalSlot: 'c2m' },
  ])('сохраняет обе заявки на ручку при конкурирующем наблюдении', ({ slot, kind, bbox, reason, canonicalSlot }) => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true), dispute = reviewDispute();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify, dispute)!;
    const base = reading(), message = reply({ ...base, pulls: [...base.pulls, { slot, kind, bbox }] });
    expect(() => selection.request.outputValidator?.validate(message)).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'invalid-field', observationField: 'pulls.1.slot',
    }));
    expect(dispute.mock.calls[0][1]).toMatchObject({ problems: [{ field: 'pulls', index: 1, address: slot, kind, bbox, reason }] });
    expect(json(dispute.mock.calls[0][0]!).units[1].pulls).toEqual([
      { ...base.pulls[0], slot: 'c1m' }, { slot: canonicalSlot, kind, bbox },
    ]);
    expect(verify).not.toHaveBeenCalled();
    expect(selection.decode(message)).toBeUndefined();
  });

  it.each([undefined, 0, 8, 90000])('для непривязываемого индекса %s оставляет только ограниченную диагностику', slot => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true), dispute = reviewDispute();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify, dispute)!;
    const base = reading(), bbox = [146,270,149,345];
    const message = reply({ ...base, pulls: [{ slot, kind: 'edge', bbox }] });
    expect(() => selection.request.outputValidator?.validate(message)).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'unmatched-source', observationField: 'pulls.0.slot',
    }));
    expect(dispute).toHaveBeenCalledExactlyOnceWith(undefined, { rejectionKind: 'unmatched-source', schemaPath: 'pulls.0.slot',
      problems: [{ field: 'pulls', index: 0, ...(slot === 8 && { address: slot }), bbox, kind: 'edge',
        reason: slot === undefined ? 'missing-address' : 'unknown-address' }] });
    expect(verify).not.toHaveBeenCalled();
    expect(selection.decode(message)).toBeUndefined();
  });

  it('отличает подтверждённую квитанцию от спорной на штатном транспорте', async () => {
    const { plan, registration } = fixture(), verify = vi.fn(() => true), dispute = reviewDispute();
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify, dispute)!;
    const base = reading(), ledgers = new Map<string, ProviderCallReceipt>();
    const candidate = { ...base, pulls: [...base.pulls, { slot: 6, kind: 'bar', bbox: [71,275,83,351] }] };
    const mocked = vi.fn().mockResolvedValueOnce(Response.json({ model: 'glm-5.3-flash', choices: [{
      finish_reason: 'stop', message: reply(base),
    }] })).mockResolvedValueOnce(Response.json({ model: 'glm-5.3-flash', choices: [{
      finish_reason: 'stop', message: reply(candidate),
    }] }));
    vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-spatial-receipt');
    vi.stubGlobal('fetch', mocked);
    try {
      const invoke = () => withProviderReceipts(async item => { ledgers.set(item.id, item); },
        () => callModel({ ...selection.request, stage: 'reference' }));
      await expect(invoke()).resolves.toMatchObject({ role: 'assistant' });
      await expect(invoke()).rejects.toMatchObject({ code: 'MODEL_INVALID', observationField: 'pulls.1.bbox' });
      const [accepted, rejected] = [...ledgers.values()];
      expect(accepted).toMatchObject({ status: 'completed', validation: 'command-validated', operation: 'furniture_read_registered_facade_slots' });
      expect(rejected).toMatchObject({ status: 'failed', attemptedOperation: 'furniture_read_registered_facade_slots',
        errorCode: 'MODEL_INVALID', rejectionKind: 'unmatched-source', schemaPath: 'pulls.1.bbox' });
      expect(rejected).not.toHaveProperty('operation');
      expect(verify).toHaveBeenCalledOnce();
      expect(dispute).toHaveBeenCalledOnce();
      expect(mocked).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs(); vi.unstubAllGlobals();
    }
  });

  it('проверяет принадлежность ручки по физическому шву до и после округления', () => {
    const { plan, registration: [a,b] } = fixture();
    const registration: MeasuredSlotRegistration = [a, { ...b, slots: [
      { id: 'c1m', bbox: [60,100,149.5,416] }, { id: 'c2m', bbox: [149.5,100,240,416] },
    ] }];
    const verify = vi.fn(() => true);
    const selection = measuredSlotObservationRequest(input, plan, registration, context, verify)!;
    const base = reading();
    for (const slot of [5, 6]) {
      const equalCell = { ...base, pulls: [{ ...base.pulls[0], slot, bbox: [149,270,150,345] }] };
      expect(selection.decode(reply(equalCell))).toBeUndefined();
    }
    const becameEqual = { ...base, pulls: [{ ...base.pulls[0], slot: '5', bbox: [148.9,270.2,150.4,345.1] }] };
    expect(selection.decode(reply(becameEqual))).toBeUndefined();
    const belongsToRight = { ...base, pulls: [{ ...base.pulls[0], slot: '6', bbox: [[149.7,270],[152.2,345]] }] };
    expect(selection.request.outputValidator?.validate(reply(belongsToRight))).toBe(true);
    expect(json(selection.decode(reply(belongsToRight))!).units[1].pulls[0]).toMatchObject({ slot: 'c2m', bbox: [150,270,152,345] });
  });

  it('добавляет уменьшенную копию с читаемой меткой внутри зоны и сохраняет чистый снимок', async () => {
    const { plan: measured, registration: boxes } = fixture();
    const plan = { ...measured, size: { width: size.width * 2, height: size.height * 2 } };
    const scale = (box: [number,number,number,number]) => box.map(value => 2 * value) as typeof box;
    const registration = boxes.map(unit => ({ ...unit, frame: scale(unit.frame), slots: unit.slots.map(slot => ({ ...slot, bbox: scale(slot.bbox) })) }));
    registration[0].frame[0] -= .2;
    const photographic = await photographicInput(plan.size);
    const { request } = measuredSlotObservationRequest(photographic, plan, registration, context, vi.fn(() => true))!;
    const guide = await addMeasuredSlotGuide(photographic, plan, [...registration].reverse(), request);
    expect(guide).not.toBe(request);
    const content = pictureParts(guide), plain = pictureParts(request);
    expect(content).toHaveLength(4);
    expect(content.slice(0, 2)).toEqual(plain);
    expect(content[1].image_url?.url).toBe('data:image/jpeg;base64,' + photographic.images[1].data);
    expect(content[2].text).toContain('на чистом первом фото 1700×1040');
    expect(guide.outputValidator).toBe(request.outputValidator);
    expect(await addMeasuredSlotGuide(photographic, plan, registration, guide)).toBe(guide);
    const bytes = Buffer.from(content[3].image_url!.url.split(',')[1], 'base64');
    expect(await sharp(bytes).metadata()).toMatchObject({ format: 'jpeg', width: 1000, height: 612 });
    expect(bytes.length).toBeLessThanOrEqual(300_000);
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    const ix = (x:number,y:number) => (y * info.width + x) * info.channels;
    let whiteDigits = 0;
    for(let y = 101; y < 116; y++) for(let x = 535; x < 545; x++)
      if(data.slice(ix(x,y),ix(x,y)+3).every(channel => channel > 190)) whiteDigits++;
    expect(whiteDigits).toBeGreaterThan(5);
    const untouched = [...data.slice(ix(580,190),ix(580,190)+3)];
    expect(untouched.every((channel,i) => Math.abs(channel - [119,85,68][i]) <= 2)).toBe(true);
    const changed = [{ ...registration[0], frame: [899.9,160,1440,860] as typeof registration[0]['frame'] }, registration[1]];
    expect(await addMeasuredSlotGuide(photographic, plan, changed, request)).toBe(request);
    const missingPixels = { ...photographic, images: [photographic.images[0], input.images[1], photographic.images[2]] };
    expect(await addMeasuredSlotGuide(missingPixels, plan, registration, request)).toBe(request);
    const invalid = measuredSlotObservationRequest(missingPixels, plan, registration, context, vi.fn())!;
    expect(await addMeasuredSlotGuide(missingPixels, plan, registration, invalid.request)).toBe(invalid.request);
  });

  it('в контактном листе берёт тесную зону из реальных пикселей отдельно от соседней поверхности', async () => {
    const { plan, registration: [a,b] } = fixture();
    const slots = a.slots.map(slot => slot.id === 'c2l1' ? { ...slot, bbox: [565,330,575,349] as typeof slot.bbox } : slot);
    const registration = [{ ...a, slots }, b];
    const original = await photographicInput(size, '<rect x="565" y="330" width="10" height="19" fill="#e53935"/>' +
      '<rect x="575" y="330" width="20" height="19" fill="#00a0f0"/>');
    const { request } = measuredSlotObservationRequest(original, plan, registration, context, vi.fn(() => true))!;
    const guide = await addMeasuredSlotGuide(original, plan, registration, request);
    const content = pictureParts(guide);
    expect(content).toHaveLength(4);
    expect(content[2].text).toContain('пронумерованные фрагменты первого фото');
    const bytes = Buffer.from(content[3].image_url!.url.split(',')[1], 'base64');
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 408, height: 272 });
    const at = (60 * info.width + 204) * info.channels;
    expect(data[at]).toBeGreaterThan(195);
    expect(data[at + 2]).toBeLessThan(100);
  });
});
