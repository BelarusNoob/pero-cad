import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { designWebFurniture } from '../src/design-web-furniture.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastSources } from '../src/fast-sources.js';
import {
  materializeMeasuredCaseworkPhoto, measuredCaseworkPhotoRequest, planMeasuredCaseworkPhoto, readMeasuredCaseworkPhoto,
} from '../src/measured-casework-photo-facts.js';
import { createStepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';
import { compileScene } from '../src/scene.js';
import { checkpointKey, withTurnCheckpoints } from '../src/validated-step-cache.js';

const collect = vi.hoisted(() => vi.fn());
// Exercise the independent fallback when edges cannot locate the whole arrangement.
// The registered normal-entry scenario below uses the real detector on the same synthetic photograph.
const registration = vi.hoisted(() => ({ available: false }));
vi.mock('../src/measured-casework-registration.js', async original => {
  const real = await original<typeof import('../src/measured-casework-registration.js')>();
  return { ...real, registerMeasuredCaseworkUnits: (...args: Parameters<typeof real.registerMeasuredCaseworkUnits>) =>
    registration.available ? real.registerMeasuredCaseworkUnits(...args) : Promise.resolve(undefined) };
});
vi.mock('../src/fast-sources.js', async original => ({
  ...await original<typeof import('../src/fast-sources.js')>(), collectFastSources: collect,
}));
afterEach(() => { registration.available = false; vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const size = { width: 760, height: 520 };
const context = { session: 'measured-appearance-test', deadline: Infinity };
const reply = (value: unknown) => ({ role: 'assistant' as const, content: JSON.stringify(value) });
const box = (x: number, y: number, w: number, h: number, fill: string) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;

function picture(joint: boolean, handle = false, pairedHandle = false) {
  const parts = [box(0, 0, 760, 520, '#e4ddd3'), box(76, 125, 186, 300, '#977751'),
    box(76, 395, 186, 30, '#564332'), box(380, 65, 246, 360, '#ae8559'),
    box(380, 395, 246, 30, '#58483b'), box(380, 122, 246, 2, '#2f2116')];
  if (joint) parts.push(box(380, 124, 123, 271, '#807d73'), box(502, 65, 2, 330, '#4c351f'));
  if (handle) parts.push(box(496, 275, 4, 108, '#3b3029'));
  if (pairedHandle) parts.push(box(509, 275, 4, 108, '#3b3029'));
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="760" height="520">${parts.join('')}</svg>`)).jpeg().toBuffer();
}

function makeSources(): FastSources {
  const drawing = (widthMm: number, heightMm: number, left: number, columns: number, tier?: number): FastSources['views'][number] => ({
    image: 1, widthMm, heightMm, depthMm: 420, plinthMm: 100, bounds: { left, right: left + widthMm / 4,
      top: 100, bottom: 100 + heightMm / 4 }, imageSize: size, mmPerPixel: 4, measurements: [], unresolved: [],
    profile: { steps: [{ from: 0, to: 1, height: 1 }] },
    shells: [{ leftMm: 0, rightMm: widthMm, widthMm, topMm: heightMm }],
    columns: Array.from({ length: columns }, (_, i) => {
      const leftMm = i * widthMm / columns + (i === 0 ? 16 : 8);
      const rightMm = (i + 1) * widthMm / columns - (i === columns - 1 ? 16 : 8);
      return { leftMm, rightMm, topMm: heightMm, bottomMm: 100, clearWidthMm: rightMm - leftMm, clearWidthSource: 'label',
        shelfLevelsMm: [], shelves: [] };
    }),
    ...(tier && { topBox: { heightMm: tier, bottomMm: heightMm - tier } }),
  });
  return { notes: [{ image: 3, role: 'specification', subject: 'Материалы и конструкция', transcribed: true,
    requirements: ['Корпус: ЛДСП Белый 16 мм.', 'Фасад: ЛДСП Белый 16 мм.', 'Внутреннее наполнение: 2 внутренние полки.',
      '1 зеркальная дверь.'], layout: [], measured: [], uncertainty: [] }],
    roles: ['layout', 'appearance', 'specification'], sizes: [size, size, size], hints: [],
    views: [drawing(820, 1200, 25, 2, 200), drawing(620, 1000, 410, 1)] };
}

let source: Buffer;
let concealedJoint: Buffer;
beforeAll(async () => { [source, concealedJoint] = await Promise.all([picture(true), picture(false)]); });
const input = (): WebTurnInput => ({ text: 'Повтори два корпуса с чертежа по визуализации и карточке.',
  images: ['Чертёж', 'Визуализация', 'Техкарта'].map(name => ({ name, data: source.toString('base64'), mimeType: 'image/jpeg' })), current: null, history: [] });

const facts = () => ({ units: [
  { unit: 'u1', frame: [['380.1', 65], [626, 425]], basis: { support: 'plinth' },
    roles: [{ slots: ['c1m'], kind: 'mirror' }, ['c2m', 'door'], [['c1u', 'c2u'], 'door']],
    pulls: [{ slot: 'c1m', kind: 'edge', bbox: [485, 275, 490, 382], sameFinish: false }] },
  { unit: 'u2', frame: [76, 125, 262, 425], roles: [{ slots: ['c1m'], kind: 'door' }] },
] });

function steppedCase(reverse: boolean, level = false, drawersOnly = false) {
  const src = makeSources(), imageSize = { width: 900, height: 540 };
  src.sizes = [imageSize, imageSize, imageSize];
  const board = src.views[0];
  const byPosition = reverse ? [{ width: 450, top: 700, divisions: [430] }, { width: 330, top: level ? 700 : 400, divisions: [] }] :
    [{ width: 330, top: level ? 700 : 400, divisions: [] }, { width: 450, top: 700, divisions: [430] }];
  const rows = [{ width: 420, top: 1200, divisions: [] }, ...byPosition];
  let x = 0;
  board.widthMm = 1200;
  board.topBox = undefined;
  board.shells = rows.map(row => ({ leftMm: x, rightMm: x += row.width, widthMm: row.width, topMm: row.top }));
  board.columns = board.shells.map((part, i) => ({ leftMm: part.leftMm + 16, rightMm: part.rightMm - 16, clearWidthMm: part.widthMm - 32,
    bottomMm: 100, topMm: part.topMm, clearWidthSource: 'label', shelves: rows[i].divisions.map(toMm => ({ toMm, levelMm: toMm - 16, confirmed: true })),
    shelfLevelsMm: rows[i].divisions.map(level => level - 16) }));
  src.notes[0].requirements.push(drawersOnly ? '3 выдвижных ящика. 0 откидных секций.' : '1 выдвижной ящик и 2 откидные секции.',
    'Фурнитура: BLUM. Открывание нажатием у ящиков и откидных секций.');
  const pictureParts = [box(0, 0, 900, 540, '#e4ddd3'), box(570, 130, 186, 300, '#8c8982'), box(570, 400, 186, 30, '#564332')];
  for (const [i, part] of board.shells.entries()) {
    const left = 60 + part.leftMm * .3, width = part.widthMm * .3, top = 430 - part.topMm * .3;
    pictureParts.push(box(left, top, width, 430 - top, i % 2 ? '#977751' : '#ae8559'), box(left, 400, width, 30, '#564332'));
    for (const seam of rows[i].divisions) pictureParts.push(box(left, 430 - seam * .3, width, 2, '#33271a'));
  }
  const benchSlot = reverse ? 'c3l1' : 'c2l1', stackSlots = reverse ? ['c2l1', 'c2l2'] : ['c3l1', 'c3l2'];
  const reading = { units: [{ unit: 'u1', frame: [60, 70, 420, 430], roles: [{ slots: ['c1m'], kind: 'door' },
    { slots: [benchSlot], kind: 'drawer' }, { slots: stackSlots, kind: 'drawer' }] },
  { unit: 'u2', frame: [570, 130, 756, 430], roles: [{ slots: ['c1m'], kind: 'mirror' }] }] };
  return { src, reading, photo: sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="540">${pictureParts.join('')}</svg>`))
    .jpeg().toBuffer() };
}

describe('Привязка измеренной сетки к фотографии корпусов', () => {
  it('сохраняет подписанные оси при обратной расстановке, разворачивает группу створок и сохраняет владельца ручки', async () => {
    const request = input();
    const plan = planMeasuredCaseworkPhoto(request, makeSources())!;
    expect(plan?.units.map(unit => unit.slots.length)).toEqual([4, 1]);
    const call = measuredCaseworkPhotoRequest(request, plan, context);
    const parts = call.messages[1].content;
    if (!Array.isArray(parts) || parts[0].type !== 'text') throw Error('Expected original photo message');
    expect(parts.filter(part => part.type === 'image_url')).toHaveLength(1);
    expect(JSON.parse(parts[0].text)).toMatchObject({ image: 2, units: [{ id: 'u1', W: 820, H: 1200 }, { id: 'u2', W: 620, H: 1000 }] });
    expect(call.outputValidator?.validate(reply(facts()))).toBe(true);
    const observed = await materializeMeasuredCaseworkPhoto(plan, reply(facts()), source);
    expect(observed?.views.map(view => view.widthMm)).toEqual([620, 820]);
    expect(observed?.layout.blocks).toMatchObject([{ id: 'u2', dimensions: { widthMm: 620, heightMm: 1000, depthMm: 420 } },
      { id: 'u1', dimensions: { widthMm: 820, heightMm: 1200, depthMm: 420, plinthMm: 100, topTierMm: 200 },
        faces: [{ kind: 'mirror', pull: { kind: 'edge' } }, { kind: 'door' }, { kind: 'door' }, { kind: 'door' }] }]);
    expect(observed?.layout.blocks.flatMap(unit => unit.faces.filter(face => face.pull))).toHaveLength(1);
    expect(observed?.layout.blocks[1].faces[0].pull?.sameFinish).toBeUndefined();
    expect(observed?.layout.blocks[1].faces[0].bbox[1]).toBeLessThan(245);
  });

  it('оставляет обычное распознавание при неподтверждённом шве, конфликте ролей или попытке внести другой размер', async () => {
    const request = input(), plan = planMeasuredCaseworkPhoto(request, makeSources())!;
    const call = measuredCaseworkPhotoRequest(request, plan, context);
    expect(await materializeMeasuredCaseworkPhoto(plan, reply(facts()), concealedJoint)).toBeUndefined();
    const wrongRole = facts();
    wrongRole.units[0].roles[0] = { slots: ['c1m'], kind: 'door' };
    expect(() => call.outputValidator?.validate(reply(wrongRole))).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'count-mismatch', observationField: 'units',
    }));
    const dimensions = facts();
    Object.assign(dimensions.units[0], { dimensions: { widthMm: 510 } });
    expect(() => call.outputValidator?.validate(reply(dimensions))).toThrow();
    const duplicate = facts();
    duplicate.units[0].roles.push(['c1m', 'door']);
    expect(() => call.outputValidator?.validate(reply(duplicate))).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'invalid-field', observationField: 'units.0.roles.3.slots',
    }));
    const unresolved = reply({ status: 'unresolved' });
    expect(call.outputValidator?.validate(unresolved)).toBe(true);
    expect(call.outputValidator?.validate({ role: 'assistant', content: '```json\n' + JSON.stringify(facts()) + '\n```' })).toBe(true);
    expect(() => call.outputValidator?.validate({ role: 'assistant', content: '{}\n' + JSON.stringify(facts()) })).toThrow();
    expect(await materializeMeasuredCaseworkPhoto(plan, unresolved, source)).toBeUndefined();
  });

  it('ограничивает сокращённое чтение полностью заданными отдельными корпусами на одном листе', () => {
    const request = input();
    const partial = makeSources();
    partial.views[0].depthMm = undefined;
    expect(planMeasuredCaseworkPhoto(request, partial)).toBeUndefined();
    const missing = makeSources();
    missing.notes[0].needsOriginal = true;
    expect(planMeasuredCaseworkPhoto(request, missing)).toBeUndefined();
    const conflicting = makeSources();
    conflicting.notes[0].requirements.push('Левый блок — 850 × 1200 × 420 мм.');
    expect(planMeasuredCaseworkPhoto(request, conflicting)).toBeUndefined();
    expect(planMeasuredCaseworkPhoto({ ...request, text: request.text + ' Сделай скрытую подсветку.' }, makeSources())).toBeUndefined();
    expect(planMeasuredCaseworkPhoto({ ...request, modelId: 'opencode/free' }, makeSources())).toBeUndefined();
    expect(planMeasuredCaseworkPhoto({ ...request, dimensionReview: { action: 'prepare' } }, makeSources())).toBeUndefined();
  });

  it.each([false, true])('назначает подписанные механизмы разным измеренным пролётам при перестановке (%s)', async reverse => {
    const { src, reading, photo } = steppedCase(reverse);
    const plan = planMeasuredCaseworkPhoto(input(), src)!;
    expect(plan.schedule).toMatchObject({ drawers: 1, flaps: 2 });
    const observed = await materializeMeasuredCaseworkPhoto(plan, reply(reading), await photo);
    const closures = observed?.layout.blocks[0].faces.filter(face => face.kind === 'drawer' || face.kind === 'flap');
    expect(closures?.map(face => face.kind)).toEqual(['drawer', 'flap', 'flap']);
    const [drawer, flap] = closures!;
    expect(reverse ? drawer.bbox[0] > flap.bbox[0] : drawer.bbox[0] < flap.bbox[0]).toBe(true);
  });

  it('сохраняет настоящие ящики и оставляет неоднозначное распределение прежней ветке', async () => {
    const explicit = steppedCase(false, false, true);
    const plan = planMeasuredCaseworkPhoto(input(), explicit.src)!;
    expect(plan.schedule).toMatchObject({ drawers: 3, flaps: 0 });
    const observed = await materializeMeasuredCaseworkPhoto(plan, reply(explicit.reading), await explicit.photo);
    expect(observed?.layout.blocks[0].faces.filter(face => face.kind === 'drawer')).toHaveLength(3);
    const ambiguous = steppedCase(false, true);
    const uncertain = planMeasuredCaseworkPhoto(input(), ambiguous.src)!;
    const validate = measuredCaseworkPhotoRequest(input(), uncertain, context).outputValidator!.validate;
    expect(() => validate(reply(ambiguous.reading))).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'count-mismatch', observationField: 'units',
    }));
    ambiguous.reading.units[0].roles.forEach(group => { if (group.kind === 'drawer') group.kind = 'push-closure'; });
    expect(() => validate(reply(ambiguous.reading))).toThrow(expect.objectContaining({
      code: 'MODEL_INVALID', observationIssue: 'invalid-field', observationField: 'units',
    }));
    const addressed = { ...input(), text: 'Два корпуса. Выдвижной ящик в правой секции.' };
    expect(planMeasuredCaseworkPhoto(addressed, steppedCase(false).src)).toBeUndefined();
  });

  it('при сборке оставляет два настоящих ящика вместе и отдельной откидную секцию', async () => {
    const { src, reading, photo } = steppedCase(false);
    const requirements = src.notes[0].requirements;
    requirements[requirements.length - 2] = '2 выдвижных ящика и 1 откидная секция.';
    reading.units[0].roles[1].kind = 'flap';
    const request = input(), bytes = await photo;
    const plan = planMeasuredCaseworkPhoto(request, src)!;
    const observed = await materializeMeasuredCaseworkPhoto(plan, reply(reading), bytes);
    expect(observed).toBeDefined();
    const layout = await refineFacadeLayout(observed!.layout, bytes, observed!.views, src.notes, request.text);
    const { spec } = compileFastCasework({ layout, views: observed!.views, notes: src.notes, brief: request.text, closurePlacement: 'measured-slots' });
    const scene = compileScene(spec);
    const motions = scene.motions ?? [];
    const flap = motions.find(motion => motion.tracks.some(track => track.type === 'hinge' && Math.abs(track.axis[1]) < .001));
    const drawers = motions.filter(motion => motion.kind === 'drawer');
    const fronts = (motion: NonNullable<typeof flap>) => scene.panels.filter(panel => panel.role === 'front' &&
      motion.tracks.some(track => track.partIds.includes(panel.id)));
    expect(drawers).toHaveLength(2);
    expect(flap && fronts(flap)[0]?.max[0]).toBeLessThan(Math.min(...drawers.flatMap(motion => fronts(motion).map(panel => panel.min[0]))));
  });

  it('восстанавливает оптически видимую ручку у пограничного шва только на её собственной створке', async () => {
    const request = input(), plan = planMeasuredCaseworkPhoto(request, makeSources())!;
    const reading = facts();
    reading.units[0].pulls![0].bbox = [496, 275, 507, 382];
    const observed = await materializeMeasuredCaseworkPhoto(plan, reply(reading), await picture(true, true));
    const leaf = observed?.layout.blocks[1].faces.find(face => face.kind === 'mirror');
    expect(leaf?.pull?.bbox).toBeDefined();
    expect(leaf!.pull!.bbox![2]).toBeLessThanOrEqual(leaf!.bbox[2]);
    expect(await materializeMeasuredCaseworkPhoto(plan, reply(reading), source)).toBeUndefined();
  });
});

it.each(['measured', 'occluded', 'partial'] as const)('публикует через обычный вход после проверки сетки (%s)', async mode => {
  const request = input(), local = makeSources();
  request.text = 'Собери два шкафа с чертежа как на общем виде. Материалы на второй картинке.';
  const photo = mode === 'occluded' ? concealedJoint : source;
  request.images = [photo, source, source].map((bytes, index) => ({ mimeType: 'image/jpeg', source: 'current',
    data: bytes.toString('base64'), name: 'Источник ' + (index + 1) }));
  local.roles = ['appearance', 'specification', 'layout'];
  local.views = local.views.map((view, i) => {
    const shift = mode === 'occluded' ? (i ? -385 : 385) : 0;
    return { ...view, image: 3, bounds: { ...view.bounds, left: view.bounds.left + shift, right: view.bounds.right + shift } };
  });
  if (mode === 'occluded') local.views.reverse();
  local.notes = local.notes.map(note => ({ ...note, image: 2 }));
  collect.mockResolvedValue(local);
  vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-fixture');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'max');
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    expect(request.reasoning_effort).toBe('max');
    const prompt = JSON.parse(request.messages[1].content[0].text);
    if (prompt.target) {
      expect(mode).toBe('partial');
      expect(prompt.target).toEqual({ type: 'slot', unit: 'u1', slot: 'c2m' });
      expect(prompt.units).toBeUndefined();
      requests.push('repair');
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop',
        message: reply({ type: 'slot', image: 1, unit: 'u1', slot: 'c2m', kind: 'door' }) }] });
    }
    const compact = Array.isArray(prompt.units);
    requests.push(compact ? 'compact' : 'ordinary');
    if (compact) expect(prompt.image).toBe(1);
    const reading = facts();
    if (mode === 'partial') reading.units[0].roles.splice(1, 1);
    if (mode === 'occluded') for (const unit of reading.units) unit.unit = unit.unit === 'u1' ? 'u2' : 'u1';
    const answer = compact ? reading : { visualImage: 1, blocks: [
      { id: 'measured-r', kind: 'cabinet', bbox: [380, 65, 626, 425], faces: [
        { kind: 'mirror', bbox: [380, 124, 503, 395], pull: { kind: 'edge', bbox: [485, 275, 490, 382] } },
        { kind: 'door', bbox: [503, 124, 626, 395] }, { kind: 'door', bbox: [380, 65, 626, 124], count: 2, repeat: 'x' },
      ] },
      { id: 'measured-l', kind: 'cabinet', bbox: [76, 125, 262, 425], faces: [{ kind: 'door', bbox: [76, 125, 262, 395] }] },
    ], accessories: [] };
    return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(answer) }] });
  }));
  const receipts = new Map<string, ProviderCallReceipt>();
  const built = await withProviderReceipts(async receipt => { receipts.set(receipt.id, receipt); }, () => designWebFurniture(request));
  expect(requests).toEqual(mode === 'measured' ? ['compact'] : ['compact', mode === 'partial' ? 'repair' : 'ordinary']);
  expect([...receipts.values()].map(receipt => [receipt.status, receipt.operation])).toEqual(mode === 'measured' ?
    [['completed', 'furniture_confirm_measured_facades']] :
    mode === 'partial' ? [['failed', undefined], ['completed', 'furniture_repair_measured_facade_fact']] :
      [['failed', undefined], ['completed', 'furniture_perceive_casework']]);
  if (mode === 'occluded') expect([...receipts.values()][0]).toMatchObject({
    errorCode: 'MODEL_INVALID', rejectionKind: 'unmatched-source', schemaPath: 'units.0.frame',
  });
  if (mode === 'partial') expect([...receipts.values()][0]).toMatchObject({
    errorCode: 'MODEL_INVALID', rejectionKind: 'count-mismatch', schemaPath: 'units.0.roles',
  });
  expect(built.kind, built.text).toBe('propose');
  if (built.kind !== 'propose') return;
  expect(built.caseworkSource?.layout.visualImage).toBe(1);
  expect(built.caseworkSource?.layout.blocks.map(block => block.dimensions)).toMatchObject([
    { widthMm: 620, heightMm: 1000, sourceImage: 3 }, { widthMm: 820, heightMm: 1200, sourceImage: 3 },
  ]);
  if (mode !== 'occluded') expect(built.caseworkSource?.views.map(view => view.widthMm)).toEqual([620, 820]);
  expect(local.views.map(view => view.widthMm)).toEqual(mode === 'occluded' ? [620, 820] : [820, 620]);
});

const sourceDigest = (value: Buffer) => createHash('sha256').update(value).digest('hex');

it('восстанавливает прежнюю привязанную разметку только для того же заказа и тех же байтов', async () => {
  const request = input(), sources = makeSources();
  sources.notes[0].requirements.push('Настенная полка 680 × 240 × 22 мм.');
  const plan = planMeasuredCaseworkPhoto(request, sources)!;
  expect(plan.separateShelves).toEqual({sizesMm:[[680,240,22]]});
  const { separateShelves: _, ...oldPlan } = plan;
  const hashes = request.images.map(image => sourceDigest(Buffer.from(image.data, 'base64')));
  const key = checkpointKey('furniture_confirm_measured_facades', 'reconciled-pulls-v1', context.session, request.modelId,
    request.text, oldPlan, hashes);
  const old = { hash:hashes[1], image:2, reading:facts(), bindings:[{unit:'u1',from:'c1m',to:'c1m',
    hint:[485,275,490,382],bbox:[485,275,490,382],proof:'endpoints-and-leaf'}] };
  const checks = { values:new Map([[key, old]]), save:async()=>{} };
  const call = vi.fn(async () => reply({status:'unresolved'}));
  const read = (next:WebTurnInput) => withTurnCheckpoints(checks, () => readMeasuredCaseworkPhoto(next,sources,{...context,call}));
  const expected = await materializeMeasuredCaseworkPhoto(plan,reply(facts()),source);
  expect(await read(request)).toEqual(expected);
  expect(expected?.layout.blocks).toHaveLength(2);
  expect(call).not.toHaveBeenCalled();
  expect(await read({...request,text:request.text+' Дополнение к заданию.'})).toBeUndefined();
  const edited = structuredClone(request);
  edited.images[2].data = Buffer.from('other signed technical card').toString('base64');
  expect(await read(edited)).toBeUndefined();
  expect(call).toHaveBeenCalledTimes(2);
});

it('не восстанавливает новую компактную разметку после изменения полки, вложения или текста', async () => {
  registration.available = true;
  const request = input(), sources = makeSources();
  sources.notes[0].requirements.push('Настенная полка 680 × 240 × 22 мм.');
  vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-source-context');
  const cached = new Map<string, unknown>();
  const transport = vi.fn(async () => Response.json({ model:'glm-5.3-flash', choices:[{ finish_reason:'stop',
    message:reply({roles:['mirror','door','door','door','door'],pulls:[],accessories:[]}) }] }));
  vi.stubGlobal('fetch', transport);
  const read = (next:WebTurnInput, plan:FastSources, session = context.session) => withProviderReceipts(async()=>{}, () =>
    withTurnCheckpoints({values:cached,save:async(key,value)=>{cached.set(key,value);}},
      () => readMeasuredCaseworkPhoto(next,plan,createStepContext(next.modelId,session,Infinity))));
  const first = await read(request,sources);
  expect(first?.layout.blocks).toHaveLength(2);
  expect(await read(request,sources,'resumed-registered-observation')).toEqual(first);
  expect(transport).toHaveBeenCalledTimes(1);

  const changedShelf = structuredClone(sources);
  changedShelf.notes[0].requirements.splice(-1, 1, 'Настенная полка 870 × 250 × 30 мм.');
  expect(await read(request,changedShelf)).toEqual(first);
  expect(transport).toHaveBeenCalledTimes(2);
  const changedSource = structuredClone(request);
  changedSource.images[0].data = Buffer.from('different drawing with the same registered layout').toString('base64');
  expect(await read(changedSource,sources)).toEqual(first);
  expect(transport).toHaveBeenCalledTimes(3);
  expect(await read({...request,text:request.text+' Новое задание.'},sources)).toEqual(first);
  expect(transport).toHaveBeenCalledTimes(4);
});

it('один compact ответ с повтором аксессуара сохраняет две отдельные полки', async () => {
  registration.available = true;
  const request=input(), sources=makeSources();
  sources.notes[0].requirements.push('Две настенные полки 660 × 240 × 22 мм.');
  vi.stubEnv('OPENCODE_GO_API_KEY','offline-duplicate-accessory-response');
  const upper={unit:1,kind:'shelf',bbox:[390,201,611,212]}, lower={unit:1,kind:'shelf',bbox:[390,254,611,266]};
  const runs=[[upper,lower],[upper,lower,{...upper}],[lower,{...lower},upper]];
  const transport=vi.fn(async () => {
    const accessories=runs[transport.mock.calls.length-1];
    if(!accessories)throw Error('No extra observation is needed');
    return Response.json({model:'glm-5.3-flash',choices:[{finish_reason:'stop',message:reply({
      roles:['mirror','door','door','door','door'],pulls:[],accessories,
    })}]});
  });
  vi.stubGlobal('fetch',transport);
  const positions=[];
  for(let i=0;i<runs.length;i++){
    const receipts=new Map<string,ProviderCallReceipt>();
    const observed=await withProviderReceipts(async value=>{receipts.set(value.id,value);},()=>
      readMeasuredCaseworkPhoto(request,sources,createStepContext(request.modelId,`accessory-duplicates-${i}`,Infinity)));
    expect([...receipts.values()]).toMatchObject([{operation:'furniture_read_registered_facade_slots',status:'completed'}]);
    expect(transport).toHaveBeenCalledTimes(i+1);
    expect(observed?.layout.accessories).toHaveLength(2);
    positions.push(observed?.layout.accessories.map(part=>part.bbox).sort((a,b)=>a[1]-b[1]));
  }
  expect(positions.every(value=>JSON.stringify(value)===JSON.stringify(positions[0]))).toBe(true);
});

it('передаёт зрению только роли уже найденных зон и строит через обычный вход', async () => {
  registration.available = true;
  const request = input();
  request.text = 'Собери два шкафа с чертежа как на общем виде. Материалы на третьей картинке.';
  collect.mockResolvedValue(makeSources());
  vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-registered-geometry');
  vi.stubEnv('PERO_CAD_VISION_POLICY', 'adaptive');
  const calls: ProviderCallReceipt[] = [], transport = vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const parts = body.messages.find((m: { role: string }) => m.role === 'user').content;
    const descriptor = JSON.parse(parts[0].text);
    expect(body.reasoning_effort).toBe('max');
    expect(descriptor.image).toBe(2);
    expect(descriptor.signed.mirrorDoors).toBe(1);
    expect(descriptor.units.map((unit: { slots: unknown[][] }) => unit.slots.map(slot => slot[0]))).toEqual([[1, 2, 3, 4], [5]]);
    const images = parts.filter((part: { type: string }) => part.type === 'image_url');
    expect(images).toHaveLength(2);
    expect(sourceDigest(Buffer.from(images[0].image_url.url.split(',')[1], 'base64'))).toBe(sourceDigest(source));
    return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply({
      roles: ['mirror', 'door', 'door', 'door', 'door'], pulls: [{ slot: 1, kind: 'edge', bbox: [485, 275, 490, 382] }], accessories: [],
    }) }] });
  });
  vi.stubGlobal('fetch', transport);
  const built = await withProviderReceipts(async receipt => { calls.push(receipt); }, () => designWebFurniture(request));
  expect(built.kind, built.text).toBe('propose');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(calls.filter(call => call.status === 'completed')).toMatchObject([{ operation: 'furniture_read_registered_facade_slots' }]);
  if (built.kind === 'propose') expect(built.caseworkSource?.layout.blocks.flatMap(block => block.faces)
    .filter(face => face.kind === 'mirror')).toHaveLength(1);
});

const transport = (value: unknown) => Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop',
  message: { ...reply(value), reasoning_content: 'PRIVATE_REJECTED_REASONING' } }] });

function replayRejection(first: unknown, correction: unknown) {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-partial-fixture');
  const calls: { target?: unknown; image: number; parts: unknown[] }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, req: RequestInit) => {
    expect(url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    const body = JSON.parse(String(req.body)), parts = body.messages[1].content;
    const { image, target } = JSON.parse(parts[0].text);
    calls.push({ image, target, parts: parts.filter((item: { type: string }) => item.type === 'image_url') });
    return transport(target ? correction : first);
  }));
  return calls;
}

function storedRead(request: WebTurnInput, key: string, map: Map<string, unknown>, receipts: Map<string, ProviderCallReceipt>,
  save = async (id: string, value: unknown) => { map.set(id, structuredClone(value)); }) {
  return withTurnCheckpoints({ values: map, save }, () => withProviderReceipts(async call => { receipts.set(call.id, call); }, () =>
    readMeasuredCaseworkPhoto(request, makeSources(), createStepContext(request.modelId, key, Infinity))));
}

it.each(['single','swapped','duplicate-address','crop','fixed-crop','unresolved','known-neighbor','duplicate-body','other-unit'] as const)(
  'разбирает только спорные ручки в зарегистрированных створках (%s)',async mode=>{
    registration.available=true;
    vi.stubEnv('OPENCODE_GO_API_KEY','offline-measured-pulls');
    vi.stubEnv('OPENCODE_GO_REASONING_EFFORT','max');
    vi.stubEnv('PERO_CAD_VISION_POLICY',mode==='fixed-crop'?'fixed':'adaptive');
    const photograph=await picture(true,true,true), req=input();
    req.images[1].data=photograph.toString('base64');
    const exact=[{slot:'c1m',kind:'bar',bbox:[495,275,501,383]},{slot:'c2m',kind:'bar',bbox:[508,275,514,383]}];
    const first={roles:['mirror','door','door','door','door'],pulls:exact.map((p,i)=>({...p,slot:i?1:3})),
      accessories:[{unit:2,kind:'hooks',bbox:[91,219,134,242]}]};
    const pending=mode==='unresolved'||mode==='known-neighbor';
    const repair=mode==='crop'||mode==='fixed-crop'||pending;
    if(repair)(mode==='known-neighbor'?first.pulls.slice(0,1):first.pulls).forEach(p=>{p.bbox=[p.bbox[0],318,p.bbox[2],339];});
    if(mode==='known-neighbor')first.pulls[1].slot=3;
    if(mode==='single')first.pulls.pop();
    if(mode==='duplicate-address')first.pulls[0].slot=1;
    if(mode==='duplicate-body')first.pulls[1].bbox=first.pulls[0].bbox;
    if(mode==='other-unit')first.pulls[0].bbox=[90,275,96,383];
    const operations:string[]=[];
    const send=vi.fn(async(_url:unknown,init:RequestInit)=>{
      const body=JSON.parse(String(init.body)), data=body.messages[1].content;
      const metadata=JSON.parse(data[0].text);
      expect(body.reasoning_effort).toBe('max');
      if(!metadata.target){operations.push('registered');return transport(first);}
      operations.push('crop');
      expect(metadata).toEqual({image:2,target:{type:'pulls'}});
      expect(data).toHaveLength(3);
      const region=JSON.parse(data[1].text);
      expect(region.items.map((p:{item:number})=>p.item)).toEqual(mode==='known-neighbor'?[1]:[1,2]);
      if(mode==='known-neighbor')expect(region.items[0].allowed).toEqual(['c1m']);
      const crop=Buffer.from(data[2].image_url.url.split(',')[1],'base64');
      const fromOriginal=await sharp(photograph).rotate().extract({left:region.origin[0],top:region.origin[1],
        width:region.width,height:region.height}).removeAlpha().toColourspace('srgb').raw().toBuffer();
      expect(await sharp(crop).raw().toBuffer()).toEqual(fromOriginal);
      return transport(pending?{type:'pulls',image:2,pulls:[]}:{type:'pulls',image:2,
        pulls:region.items.map(({item,hint}:{item:number;hint:number[]})=>{
          const grip=exact[hint[0]+region.origin[0]<503?0:1];
          return {...grip,item,unit:region.unit,bbox:grip.bbox.map((v,i)=>v-region.origin[i%2])};
        })});
    });
    vi.stubGlobal('fetch',send);
    const store=new Map<string,unknown>(), receipts=new Map<string,ProviderCallReceipt>();
    const result=await storedRead(req,context.session,store,receipts);
    const renders=mode!=='duplicate-body'&&mode!=='other-unit';
    expect(operations).toEqual(repair?['registered','crop']:['registered']);
    const recovered=mode==='single'||mode==='swapped'||mode==='duplicate-address';
    expect([...receipts.values()][0]).toMatchObject(recovered?
      {status:'completed',operation:'furniture_read_registered_facade_slots',validation:'command-validated'}:
      {status:'failed',attemptedOperation:'furniture_read_registered_facade_slots'});
    if(recovered)expect([...store.values()]).toContainEqual(expect.objectContaining({hash:sourceDigest(photograph),
      wireIssue:{kind:expect.any(String),path:expect.stringMatching(/^pulls\./u)},
      bindings:expect.arrayContaining([expect.objectContaining({from:mode==='single'?'c2m':'c1m',to:mode==='single'?'c1m':'c2m',
        proof:'endpoints-and-leaf'})])}));
    if(!renders){expect(result).toBeUndefined();return;}
    expect(result?.layout.accessories).toMatchObject([{parentId:'u2',kind:'hooks'}]);
    const actual=result?.layout.blocks.find(b=>b.id==='u1')?.faces.filter(face=>face.pull);
    if(pending){
      expect(actual?.map(face=>face.kind)).toEqual(mode==='known-neighbor'?['door']:[]);
      expect(result?.pendingPulls?.items).toHaveLength(mode==='known-neighbor'?1:2);
      expect(result?.pendingPulls?.items.every(item=>item.choices.length===0&&item.faceIndex>=0)).toBe(true);
      if(mode==='known-neighbor')expect(result?.pendingPulls?.items[0].nearby.map(leaf=>leaf.slot).sort()).toEqual(['c1m','c2m']);
    }else{
      expect(result?.pendingPulls).toBeUndefined();
      expect(actual?.map(face=>face.kind)).toEqual(mode==='single'?['mirror']:['mirror','door']);
      if(mode!=='single')expect(actual?.[0].pull!.bbox![2]).toBeLessThan(actual![1].pull!.bbox![0]);
    }
    expect(await storedRead(req,context.session,new Map(store),new Map())).toEqual(result);
    expect(send).toHaveBeenCalledTimes(operations.length);
  });

it.each(['unit', 'inventory'] as const)('сохраняет прочитанные корпуса и сверяет только пропуск или свойство фасадов (%s)', async type => {
  const first = facts(), sourceUnit = first.units[1];
  const matches = [{ unit: 'u1', slot: 'c1m' }];
  if (type === 'unit') first.units.pop();
  else first.units[0].roles[0] = { slots: ['c1m'], kind: 'door' };
  const repair = type === 'unit' ? { ...sourceUnit, type, image: 2, accessories: [] } : { type, image: 2, family: 'mirror', matches };
  const calls = replayRejection(first, repair), receipts = new Map<string, ProviderCallReceipt>(), saved = new Map<string, unknown>();
  const req = input(), observed = await storedRead(req, context.session, saved, receipts);
  expect(calls).toHaveLength(2);
  expect(calls[1].target).toMatchObject(type === 'unit' ? { type, unit: 'u2' } : { type, family: 'mirror', slots: expect.arrayContaining(matches) });
  expect([...receipts.values()]).toMatchObject([{ status: 'failed', rejectionKind: 'count-mismatch', schemaPath: 'units' },
    { status: 'completed', operation: 'furniture_repair_measured_facade_fact' }]);
  const original = await materializeMeasuredCaseworkPhoto(planMeasuredCaseworkPhoto(req, makeSources())!, reply(facts()), source);
  expect(observed).toEqual(original);
  expect(await storedRead(req, context.session, new Map(saved), new Map())).toEqual(original);
  expect(calls).toHaveLength(2);
});

it.each(['foreign-slot', 'duplicate', 'wrong-count', 'wrong-image', 'extra-unit'] as const)(
  'отклоняет неподтверждённое исправление ведомости (%s)', async defect => {
    const first = facts();
    first.units[0].roles[0] = { slots: ['c1m'], kind: 'door' };
    const valid = { unit: 'u1', slot: 'c1m' };
    const repair = { type: 'inventory', image: defect === 'wrong-image' ? 1 : 2, family: 'mirror',
      matches: defect === 'foreign-slot' ? [{ unit: 'u2', slot: 'c2u' }] : defect === 'duplicate' ? [valid, valid] :
        defect === 'wrong-count' ? [] : [valid], ...(defect === 'extra-unit' && { units: facts().units }) };
    const calls = replayRejection(first, repair), receipts = new Map<string, ProviderCallReceipt>();
    expect(await storedRead(input(), context.session, new Map(), receipts)).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect([...receipts.values()].every(call => call.status === 'failed')).toBe(true);
  });

it.each(['claimed-accessory', 'wrong-unit', 'overlap'] as const)('не заменяет подтверждённый корпус при дочитывании отсутствующего (%s)', async mode => {
  const first = facts(), absent = first.units.pop()!;
  const repair = { ...absent, type: 'unit', image: 2, unit: mode === 'wrong-unit' ? 'u1' : 'u2',
    frame: mode === 'overlap' ? [380, 65, 566, 365] : absent.frame,
    accessories: mode === 'claimed-accessory' ? [{ unit: 'u1', kind: 'shelf', bbox: [431, 100, 450, 109] }] : [] };
  const calls = replayRejection(first, repair), receipts = new Map<string, ProviderCallReceipt>();
  expect(await storedRead(input(), context.session, new Map(), receipts)).toBeUndefined();
  expect(calls).toHaveLength(2);
  expect([...receipts.values()].every(call => call.status === 'failed')).toBe(true);
});

it.each(['all-closed', 'one-open', 'same-height', 'already-open'] as const)(
  'уточняет видимые замкнутые фасады только при однозначной механике измеренных пролётов (%s)', async mode => {
    const { src, photo, reading } = steppedCase(false, mode === 'same-height');
    const req = input(), bytes = await photo;
    req.images[1].data = bytes.toString('base64');
    const plan = planMeasuredCaseworkPhoto(req, src)!;
    const baseline = await materializeMeasuredCaseworkPhoto(plan, reply(reading), bytes);
    reading.units[0].roles[1].kind = mode === 'already-open' ? 'open' : 'fixed';
    const entries = ['c2l1', 'c3l1', 'c3l2'].map(slot => ({ unit: 'u1', slot }));
    const fix = { type: 'inventory', family: 'closed-low', image: 2, matches: mode === 'one-open' ? entries.slice(1) : entries };
    const calls = replayRejection(reading, fix);
    const result = await readMeasuredCaseworkPhoto(req, src, createStepContext(req.modelId, context.session, Infinity));
    if (mode === 'all-closed') {
      expect(result).toBeDefined();
      expect(result).toEqual(baseline);
    } else expect(result).toBeUndefined();
    expect(calls).toHaveLength(mode === 'same-height' || mode === 'already-open' ? 1 : 2);
    if (calls.length === 2) expect(calls[1].target).toEqual({ type: 'inventory', family: 'closed-low', slots: entries });
  });

it.each([
  ['role', 'invalid-field', undefined],
  ['source', 'unmatched-source', 'units.0.unit'],
  ['frame', 'invalid-field', 'units.1.frame'],
  ['owner', 'unmatched-source', 'accessories.0.unit'],
  ['bounds', 'invalid-field', 'accessories.0.bbox'],
  ['handle', 'invalid-field', 'units.0.pulls.0.bbox'],
  ['late-handle', 'invalid-field', 'units.0.pulls.0.bbox'],
] as const)('сохраняет подтверждённую часть и дочитывает ровно одну запись (%s)', async (defect, rejectionKind, schemaPath) => {
  const first = { ...facts(), accessories: [{ unit: 'u2', kind: 'hooks', bbox: [91, 219, 134, 242] }] };
  let patch: unknown;
  switch (defect) {
    case 'role':
      first.units[0].roles[1] = { slots: ['c2m'], kind: 'PRIVATE_UNKNOWN_ROLE' };
      patch = { type: 'slot', image: 2, unit: 'u1', slot: 'c2m', kind: 'door' };
      break;
    case 'source':
      first.units[0].unit = 'u9';
      patch = { type: 'source', image: 2, unit: 'u1' };
      break;
    case 'frame':
      first.accessories = [];
      first.units[1].frame = [76, 125, 900, 425];
      patch = { type: 'frame', image: 2, unit: 'u2', frame: [76, 125, 262, 425] };
      break;
    case 'owner':
      first.accessories[0].unit = 'u1';
      patch = { type: 'accessory', image: 2, unit: 'u2', part: 1, kind: 'hooks', bbox: first.accessories[0].bbox };
      break;
    case 'bounds':
      first.accessories[0].bbox[2] = 900;
      patch = { type: 'accessory', image: 2, unit: 'u2', part: 1, kind: 'hooks', bbox: [91, 219, 134, 242] };
      break;
    case 'handle':
      first.units[0].pulls![0].bbox[2] = 900;
      patch = { type: 'pull', image: 2, unit: 'u1', pull: facts().units[0].pulls![0] };
      break;
    case 'late-handle':
      first.units[0].pulls![0].bbox = [440, 73, 450, 159];
      patch = { type: 'pull', image: 2, unit: 'u1', pull: facts().units[0].pulls![0] };
      break;
  }
  Object.assign(first.units[1], { basis: 'PRIVATE_NONSTRUCTURAL_UNIT_NOTE' });
  const calls = replayRejection(first, patch), checkpoints = new Map<string, unknown>(), receipts = new Map<string, ProviderCallReceipt>();
  const req = input(), original = await storedRead(req, context.session, checkpoints, receipts);
  expect(original?.layout.blocks.map(block => [block.id, block.faces.map(face => face.kind).sort()])).toEqual([
    ['u2', ['door']], ['u1', ['door', 'door', 'door', 'mirror']],
  ]);
  expect(original?.layout.blocks[1].faces.find(face => face.kind === 'mirror')?.pull?.kind).toBe('edge');
  if (defect !== 'frame') expect(original?.layout.accessories).toMatchObject([{ id: 'part-1', parentId: 'u2', kind: 'hooks' }]);
  expect(calls.map(call => call.target ? 'target' : 'whole')).toEqual(['whole', 'target']);
  expect(calls[1].parts).toEqual(calls[0].parts);
  expect([...receipts.values()]).toMatchObject([{ status: 'failed', errorCode: 'MODEL_INVALID', attemptedOperation: 'furniture_confirm_measured_facades', rejectionKind },
    { status: 'completed', validation: 'command-validated', operation: 'furniture_repair_measured_facade_fact' }]);
  const refused = [...receipts.values()][0];
  expect(refused).not.toHaveProperty('operation');
  expect(refused.schemaPath).toBe(schemaPath);
  expect([...checkpoints.values()].find(value => !!value && typeof value === 'object' && 'target' in value))
    .toMatchObject({ hash: sourceDigest(source), image: 2, attempted: true });
  expect(JSON.stringify([...checkpoints.values()])).not.toMatch(/PRIVATE_/u);
  expect(JSON.stringify([...receipts.values()])).not.toMatch(/PRIVATE_/u);
  const persisted = new Map([...checkpoints].map(([key, value]) => [key, structuredClone(value)]));
  const resumedReceipts = new Map<string, ProviderCallReceipt>();
  expect(await storedRead(req, context.session, persisted, resumedReceipts)).toEqual(original);
  expect(resumedReceipts.size).toBe(0);
  expect(calls).toHaveLength(2);
});

it.each([
  ['duplicate-source', 'unmatched-source', 'units.1.unit'],
  ['frame-with-handle', 'invalid-field', 'units.0.frame'],
  ['intersecting-frames', 'unmatched-source', 'units.0.frame'],
  ['unknown-slots', 'unmatched-source', 'units.0.roles.1.slots'],
  ['wrong-signed-count', 'count-mismatch', 'units'],
  ['unknown-handle-slot', 'unmatched-source', 'units.0.pulls.0.slot'],
  ['invalid-accessory-owner', 'unmatched-source', 'accessories.0.unit'],
] as const)('классифицирует семантический отказ без надёжного частичного чтения (%s)', async (defect, rejectionKind, schemaPath) => {
  const first = { ...facts(), accessories: [] as { unit: string; kind: string; bbox: number[] }[] };
  switch (defect) {
    case 'duplicate-source': first.units[1].unit = 'u1'; break;
    case 'frame-with-handle': first.units[0].frame = [380, 65, 1400, 425]; break;
    case 'intersecting-frames': first.units[1].frame = [380, 65, 566, 365]; break;
    case 'unknown-slots':
      first.units[0].roles[1] = ['c82m', 'door'];
      first.units[0].roles[2] = [['c89u', 'c99u'], 'door'];
      break;
    case 'wrong-signed-count':
      first.units[0].pulls = [];
      first.units[0].roles = [{ slots: ['c1m', 'c2m', 'c1u', 'c2u'], kind: 'fixed' }];
      first.units[1].roles = [{ slots: ['c1m'], kind: 'fixed' }];
      break;
    case 'unknown-handle-slot': first.units[0].pulls![0].slot = 'c85m'; break;
    case 'invalid-accessory-owner': first.accessories = [{ unit: 'u9', kind: 'hooks', bbox: [310, 440, 331, 470] }]; break;
  }
  const calls = replayRejection(first, {}), steps = new Map<string, unknown>(), receipts = new Map<string, ProviderCallReceipt>();
  expect(await storedRead(input(), context.session, steps, receipts)).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect([...steps.values()]).toMatchObject([{ state: 'unverified-facades', image: 2, hash: sourceDigest(source) }]);
  expect([...receipts.values()]).toMatchObject([{ status: 'failed', errorCode: 'MODEL_INVALID', rejectionKind, schemaPath,
    attemptedOperation: 'furniture_confirm_measured_facades' }]);
  expect([...receipts.values()][0]).not.toHaveProperty('operation');
  expect(JSON.stringify([...receipts.values()])).not.toMatch(/c82m|c85m|u9|PRIVATE_/u);
});

it('после записи частичного результата использует только его адресное продолжение и изолирует проект и байты всех источников', async () => {
  const first = facts(); first.units[0].roles.splice(1, 1);
  const patch = { type: 'slot', image: 2, unit: 'u1', slot: 'c2m', kind: 'door' };
  const calls = replayRejection(first, patch), stored = new Map<string, unknown>(), receipts = new Map<string, ProviderCallReceipt>();
  const request = input();
  await expect(storedRead(request, 'project-one', stored, receipts, async (key, value) => {
    if ((value as {attempted?:boolean}).attempted) throw new Error('Worker stopped after saving validated parts.');
    stored.set(key, structuredClone(value));
  })).rejects.toThrow(/Worker stopped/u);
  expect(calls).toHaveLength(1);
  const journal = new Map([...stored].map(([key, value]) => [key, structuredClone(value)]));
  expect(await storedRead(request, 'project-one', journal, receipts)).toBeDefined();
  expect(calls[1].target).toMatchObject({ type: 'slot', unit: 'u1', slot: 'c2m' });

  const other = replayRejection(facts(), patch);
  expect(await storedRead(request, 'other-project', new Map(stored), new Map())).toBeDefined();
  const changed = input();
  changed.images[2] = { ...changed.images[2], contentHash: sourceDigest(source), data: concealedJoint.toString('base64') };
  expect(await storedRead(changed, 'project-one', new Map(stored), new Map())).toBeDefined();
  expect(other.map(call => call.target)).toEqual([undefined, undefined]);
});

it.each(['two-targets', 'unverified-geometry', 'wrong-source', 'extra-edit', 'bad-geometry'] as const)
('оставляет безопасный обычный путь для непроверяемого остатка (%s)', async mode => {
  const req = input(), first = { ...facts(), accessories: [{ unit: 'u2', kind: 'hooks', bbox: [91, 219, 134, 242] }] };
  first.units[0].roles.splice(1, 1);
  let patch: unknown = { type: 'slot', image: 2, unit: 'u1', slot: 'c2m', kind: 'door' };
  if (mode === 'two-targets') first.accessories[0].unit = 'u1';
  if (mode === 'unverified-geometry') req.images[1].data = concealedJoint.toString('base64');
  if (mode === 'wrong-source') patch = { ...patch as object, image: 1 };
  if (mode === 'extra-edit') patch = { ...patch as object, units: facts().units };
  if (mode === 'bad-geometry') {
    first.units[0].roles = facts().units[0].roles;
    first.units[0].pulls![0].bbox[2] = 900;
    patch = { type: 'pull', image: 2, unit: 'u1', pull: { slot: 'c1m', kind: 'edge', bbox: [1, 2, 10, 20] } };
  }
  const calls = replayRejection(first, patch), checkpoints = new Map<string, unknown>(), receipts = new Map<string, ProviderCallReceipt>();
  expect(await storedRead(req, context.session, checkpoints, receipts)).toBeUndefined();
  expect([...receipts.values()].every(receipt => receipt.status === 'failed' && !receipt.operation)).toBe(true);
  if (mode === 'two-targets' || mode === 'unverified-geometry') {
    expect(calls).toHaveLength(1);
    expect([...checkpoints.values()]).toMatchObject([{ state: 'unverified-facades' }]);
  } else {
    expect(calls).toHaveLength(2);
    expect(await storedRead(req, context.session, new Map(checkpoints), receipts)).toBeUndefined();
    expect(calls).toHaveLength(2);
  }
});

it('сохраняет ограниченные измерения при расхождении, не перенося пояснения модели, и перепроверяет их по пикселям', async () => {
  const request = input(), bad = facts();
  bad.units[0].unit = 'u2';
  Object.assign(bad.units[1], { basis: 'PRIVATE_MODEL_NOTE' });
  const steps = new Map<string, unknown>(), receipts = new Map<string, ProviderCallReceipt>();
  replayRejection(bad, {});
  expect(await storedRead(request, context.session, steps, receipts)).toBeUndefined();
  const [key, item] = [...steps][0] as [string, { state: string; issue: string; reading: { units: unknown[] }; hash: string }];
  expect(item).toMatchObject({ state: 'unverified-facades', issue: 'unit-coverage', hash: sourceDigest(source) });
  expect(JSON.stringify(item)).not.toMatch(/PRIVATE_|basis|reasoning/u);
  // Retries must not turn a merely stored measurement into a confirmed cabinet.
  const calls = replayRejection(bad, {});
  expect(await storedRead(request, context.session, new Map(steps), new Map())).toBeUndefined();
  expect(calls).toHaveLength(1);
  // An older interpreter can have refused fields the current semantic + raster checks actually support.
  steps.set(key, { ...item, reading: facts() });
  const trusted = await storedRead(request, context.session, steps, new Map());
  expect(trusted).toBeDefined();
  expect(calls).toHaveLength(1);
});

it('на обычном входе спрашивает именно о неподтверждённой подписанной полке без широкого повторного осмотра', async () => {
  registration.available = true;
  const request = input(), sources = makeSources();
  request.text = 'Собери два шкафа с чертежа как на общем виде. Материалы на третьей картинке.';
  sources.notes[0].requirements.push('Самостоятельная полка 680 × 240 × 22 мм.');
  expect(planMeasuredCaseworkPhoto(request, sources)?.separateShelves).toEqual({ sizesMm: [[680, 240, 22]] });
  collect.mockResolvedValue(sources);
  vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-measured-shelf-conflict');
  const receipts: ProviderCallReceipt[] = [];
  const exchange = vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const descriptor = JSON.parse(body.messages.find((message: { role: string }) => message.role === 'user').content[0].text);
    expect(descriptor.signed?.separateShelves).toEqual({ sizesMm: [[680, 240, 22]] });
    return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply({
      roles: ['mirror', 'door', 'door', 'door', 'door'], pulls: [{ slot: 1, kind: 'edge', bbox: [485, 275, 490, 382] }], accessories: [],
    }) }] });
  });
  vi.stubGlobal('fetch', exchange);
  const answer = await withProviderReceipts(async receipt => { receipts.push(receipt); }, () => designWebFurniture(request));
  expect(answer).toMatchObject({ kind: 'clarify', execution: 'fast-casework', text: expect.stringMatching(/полка 680 × 240 × 22 мм/u) });
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(receipts.filter(call => call.status === 'completed')).toMatchObject([{ operation: 'furniture_read_registered_facade_slots' }]);
});
