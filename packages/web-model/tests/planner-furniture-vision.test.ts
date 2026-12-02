import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { PlannerSourceLabel } from '../src/planner-ai-source-types.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';
import { placeMeasuredFurniture } from '../src/planner-furniture-match.js';
import { inferPlannerFurniture } from '../src/planner-furniture-vision.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const snapshot: PlannerSnapshot = { schemaVersion: 1,
  room: { widthMm: 4200, depthMm: 3000, heightMm: 2600, wallThicknessMm: 100, openings: [
    { id: 'existing-window', kind: 'window', wall: 'back', offsetMm: 800, widthMm: 1100, heightMm: 1050, bottomMm: 950 },
  ] } };
const createPng = (width: number, height: number, background: string) =>
  sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
const label = (text: string, box: PlannerSourceLabel['box']): PlannerSourceLabel => ({ text, source: 'pdf-text', box });
const labels = [
  label('План сверху · задняя стена · размеры в мм', [.056, .122, .452, .162]),
  label('ДУХОВКА', [.379, .286, .452, .308]), label('600 мм', [.379, .335, .443, .359]),
  label('МОЙКА', [.481, .286, .541, .308]), label('800 мм', [.485, .335, .555, .359]),
  label('ЯЩИКИ', [.624, .286, .687, .308]), label('600 мм', [.626, .335, .687, .359]),
  label('От левого угла 1500 мм', [.112, .478, .359, .508]),
  label('Глубина нижних шкафов 620 мм', [.112, .55, .457, .580]),
  label('Высота', [.112, .608, .181, .639]), label('нижних шкафов', [.189, .608, .365, .639]),
  label('900', [.373, .608, .415, .639]), label('мм', [.422, .608, .455, .639]),
];
const diagram = { png: await createPng(1120, 760, '#ffffff'), widthPx: 1120, heightPx: 760, labels, page: 1 };
const reference = { png: await createPng(1060, 730, '#b89570'), widthPx: 1060, heightPx: 730,
  labels: [label('DO-NOT-INFER-DIMENSIONS 7777 мм', [.1, .2, .4, .3])], page: 1 };
const instruction = 'Размести мебель по схеме и подбери отделку по референсу.';
const input = { snapshot, instruction, diagram, reference };
const appearance = { category: 'wood', tone: 'light', material: 'Светлый дуб и светлая столешница', color: '#b89570' };
const row = { wall: 'back', offset: { mm: 1500, label: 8 }, height: { mm: 900, label: 12 }, depth: { mm: 620, label: 9 },
  items: [
    { name: 'Духовка', family: 'oven', templateId: 'appliance-base', box: [373, 255, 478, 415], width: { mm: 600, label: 3 } },
    { name: 'Мойка', family: 'sink', templateId: 'sink-base', box: [478, 255, 619, 415], width: { mm: 800, label: 5 } },
    { name: 'Ящики', family: 'drawers', templateId: 'base-drawers', box: [619, 255, 727, 415], width: { mm: 600, label: 7 } },
  ] };
const observation = { kind: 'layout', rows: [row], style: appearance };
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const system = (request: ModelCall) => (request.messages[0] as { content: string }).content;

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Разбор схемы мебели и отделки', () => {
  it('передаёт точную схему и компактный референс и сохраняет все прочитанные размеры', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(observation));
    await expect(inferPlannerFurniture(input, invoke)).resolves.toEqual({ kind: 'layout', rows: [{ wall: 'back', offsetMm: 1500,
      items: [
        { name: 'Духовка', family: 'oven', templateId: 'appliance-base', widthMm: 600, depthMm: 620, heightMm: 900 },
        { name: 'Мойка', family: 'sink', templateId: 'sink-base', widthMm: 800, depthMm: 620, heightMm: 900 },
        { name: 'Ящики', family: 'drawers', templateId: 'base-drawers', widthMm: 600, depthMm: 620, heightMm: 900 },
      ] }], style: appearance });
    const [request] = invoke.mock.calls[0];
    expect(request).toMatchObject({ stage: 'planning', tools: [], jsonObject: true, retryConnection: false, visualRead: 'measured',
      outputValidator: { operation: 'planner_furniture_plan' } });
    const user = request.messages[1] as { role: string; content: { type: string; text?: string; image_url?: { url: string } }[] };
    expect(user.role).toBe('user');
    expect(user.content[0]).toEqual({ type: 'text', text: instruction });
    expect(user.content.map(part => part.type)).toEqual(['text', 'text', 'image_url', 'text', 'image_url']);
    expect(user.content[1].text).toContain('Схема мебели');
    expect(user.content[2].image_url?.url).toBe('data:image/png;base64,' + diagram.png.toString('base64'));
    expect(user.content[3].text).toContain('Референс');
    const referenceUrl = user.content[4].image_url?.url ?? '';
    expect(referenceUrl).toMatch(/^data:image\/jpeg;base64,/u);
    const referenceJpeg = Buffer.from(referenceUrl.split(',')[1], 'base64');
    await expect(sharp(referenceJpeg).metadata()).resolves.toMatchObject({ format: 'jpeg', width: 512, height: 353 });
    const sample = await sharp(referenceJpeg).extract({ left: 256, top: 176, width: 1, height: 1 }).raw().toBuffer();
    expect([...sample].every((channel, index) => Math.abs(channel - [184, 149, 112][index]) <= 4)).toBe(true);
    await expect(sharp(reference.png).metadata()).resolves.toMatchObject({ format: 'png', width: 1060, height: 730 });
    expect(system(request)).toContain('"lengthMm":4200');
    expect(system(request)).toContain('"id":"wardrobe-mirror"');
    expect(system(request)).toContain('"id":"base-drawers"');
    const [, catalogContext] = system(request).split('\nСохранённое помещение и каталог\n');
    const { templates } = JSON.parse(catalogContext);
    expect(templates.find((template: { id: string }) => template.id === 'base-drawers')).toEqual({
      id: 'base-drawers', name: 'Нижний шкаф с ящиками', group: 'lower',
    });
    expect(JSON.stringify(request)).not.toContain('DO-NOT-INFER-DIMENSIONS');
    expect(request.outputValidator?.validate(reply(observation))).toBe(true);
  });

  it('использует референс отдельно для уже поставленных блоков', async () => {
    const fitted: PlannerSnapshot = { ...snapshot, blocks: [{ id: 'saved-block', templateId: 'base-door', templateVersion: 1,
      wall: 'back', offsetMm: 1500, elevationMm: 0, dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } }] };
    const style = { kind: 'layout', rows: [], style: appearance };
    const invoke = vi.fn(async (_: ModelCall) => reply(style));
    await expect(inferPlannerFurniture({ ...input, snapshot: fitted, diagram: undefined }, invoke)).resolves.toEqual(style);
    await expect(inferPlannerFurniture({ ...input, snapshot: fitted, diagram: undefined }, async () => reply(observation)))
      .resolves.toMatchObject({ kind: 'clarify' });
    await expect(inferPlannerFurniture({ ...input, diagram: undefined }, async () => reply(style)))
      .resolves.toMatchObject({ kind: 'clarify' });
    expect(JSON.stringify(invoke.mock.calls[0][0])).not.toContain('DO-NOT-INFER-DIMENSIONS');
  });

  it('уточняет размеры при отсутствии доказательства и отвергает ширину из соседней секции', async () => {
    await expect(inferPlannerFurniture({ ...input, diagram: { ...diagram, labels: [] } }, async () => reply(observation)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/отступ/u) });
    const misplaced = { ...row, items: [{ ...row.items[0], width: { mm: 800, label: 5 } }] };
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [misplaced] })))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/ширин/u) });
    const wrongOffset = { ...row, offset: { mm: 600, label: 3 } };
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [wrongOffset] })))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/отступ/u) });
    const wrongHeight = { ...row, height: { mm: 620, label: 9 } };
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [wrongHeight] })))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/высот/u) });
    const reused = { ...row, items: [row.items[0], row.items[0]] };
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [reused] })))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/ширину каждого/u) });
  });

  it('принимает явно подписанные замеры пользователя и проверяет направление отсчёта по стене', async () => {
    const measured = { kind: 'layout', rows: [{ wall: 'back', offsetFrom: 'end', offset: { mm: 1500, quote: 'отступ 1500 мм' },
      items: [{ name: 'Духовка', family: 'oven', width: { mm: 600, quote: 'ширина духовки 600 мм' },
        height: { mm: 900, quote: 'высота 900 мм' }, depth: { mm: 620, quote: 'глубина 620 мм' } }] }] };
    await expect(inferPlannerFurniture({ ...input, reference: undefined, diagram: { ...diagram, labels: [] },
      instruction: 'От правого торца отступ 1500 мм, ширина духовки 600 мм, высота 900 мм, глубина 620 мм.' },
    async () => reply(measured))).resolves.toEqual({ kind: 'layout', rows: [{ wall: 'back', offsetMm: 2100,
      items: [{ name: 'Духовка', family: 'oven', widthMm: 600, heightMm: 900, depthMm: 620 }] }] });
    await expect(inferPlannerFurniture({ ...input, reference: undefined, diagram: { ...diagram, labels: [] },
      instruction: 'Отступ 1500 мм, ширина духовки 600 мм, высота 900 мм, глубина 620 мм.' }, async () => reply(measured)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/какого конца стены/u) });
  });

  it('сохраняет подтверждённые размеры, если подсказанный шаблон не подходит', async () => {
    const request = { ...input, instruction: 'По схеме ширина шкафа с ящиками 1050 мм.' };
    for (const templateId of ['base-drawers', 'unknown-drawers']) {
      const answer = await inferPlannerFurniture(request, async () => reply({ ...observation, rows: [{ ...row, items: [
        { ...row.items[2], templateId, width: { mm: 1050, quote: 'ширина шкафа с ящиками 1050 мм' } },
      ] }] }));
      expect(answer).toMatchObject({ kind: 'layout', rows: [{ items: [{ widthMm: 1050, heightMm: 900, depthMm: 620 }] }] });
      if (answer.kind !== 'layout') throw new Error(answer.message);
      const placed = placeMeasuredFurniture('Контроль каталога', snapshot, answer.rows);
      expect(placed.snapshot.blocks).toMatchObject([{ templateId: 'base-deep-drawers',
        dimensions: { widthMm: 1050, heightMm: 900, depthMm: 620 } }]);
    }
  });

  it('сохраняет источник отделки и отвергает посторонние свойства, инструменты и второй JSON', async () => {
    for (const invalid of [reply({ ...observation, commands: [{ op: 'room' }] }),
      reply({ ...observation, style: { ...appearance, color: 'rgb(120,120,120)' } }),
      { ...reply(observation), content: JSON.stringify(observation) + '\n{}' },
      { ...reply(observation), tool_calls: [{ id: 'tool', type: 'function', function: { name: 'write', arguments: '{}' } }] },
    ]) await expect(inferPlannerFurniture(input, async () => invalid)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    await expect(inferPlannerFurniture({ ...input, reference: undefined }, async () => reply(observation)))
      .rejects.toMatchObject({ code: 'MODEL_INVALID' });
  });

  it('принимает нулевую отметку пола и требует подтверждения остальных высот', async () => {
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [{ ...row, elevation: 0 }] })))
      .resolves.toMatchObject({ kind: 'layout', rows: [{ elevationMm: 0 }] });
    await expect(inferPlannerFurniture(input, async () => reply({ ...observation, rows: [{ ...row, elevation: 200 }] })))
      .rejects.toMatchObject({ code: 'MODEL_INVALID' });
  });

  it('подтверждает две подписанные величины из одной фразы пользователя', async () => {
    const measured = { ...row, height: { mm: 900, quote: 'высота модулей 900 мм' },
      depth: { mm: 620, quote: 'глубина модулей 620 мм' } };
    await expect(inferPlannerFurniture({ ...input, instruction: 'По схеме мебели высота модулей 900 мм и глубина модулей 620 мм.' },
      async () => reply({ ...observation, rows: [measured] }))).resolves.toMatchObject({ kind: 'layout', rows: [{
        items: [{ heightMm: 900, depthMm: 620 }, { heightMm: 900, depthMm: 620 }, { heightMm: 900, depthMm: 620 }],
      }] });
  });

  it('сохраняет роль отступа при смешении букв в распознанном предлоге', async () => {
    const mixed = labels.map(item => item.text.startsWith('От левого') ? { ...item, text: item.text.replace(/^От/u, 'OT') } : item);
    await expect(inferPlannerFurniture({ ...input, diagram: { ...diagram, labels: mixed } }, async () => reply(observation)))
      .resolves.toMatchObject({ kind: 'layout', rows: [{ offsetMm: 1500 }] });
  });

  it('проверяет ответ через штатный OpenCode Go и прерывает отменённый запрос', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-furniture-plan-wire-fixture');
    const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      expect(body).toMatchObject({ model: 'glm-5.3-flash', tools: [], response_format: { type: 'json_object' } });
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(observation) }] });
    });
    vi.stubGlobal('fetch', fetch);
    const receipts: ProviderCallReceipt[] = [];
    await expect(withProviderReceipts(async receipt => { receipts.push(receipt); }, () => inferPlannerFurniture(input)))
      .resolves.toMatchObject({ kind: 'layout' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(receipts.at(-1)).toMatchObject({ status: 'completed', operation: 'planner_furniture_plan', validation: 'command-validated' });
    await expect(inferPlannerFurniture({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
