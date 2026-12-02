import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { applyPlannerCommands } from '../src/planner-ai-commands.js';
import type { PlannerSourceLabel } from '../src/planner-ai-source-types.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';
import { inferPlannerRoomPlan } from '../src/planner-room-vision.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const widthPx = 1060, heightPx = 1500;
const png = await sharp({ create: { width: widthPx, height: heightPx, channels: 3, background: '#ffffff' } }).png().toBuffer();
const snapshot: PlannerSnapshot = { schemaVersion: 1,
  room: { widthMm: 3600, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
    openings: [], wallGraph: { vertices: [], walls: [] } } };
const label = (text: string, box: PlannerSourceLabel['box']): PlannerSourceLabel => ({ text, source: 'pdf-text', box });
const labels = [
  label('мм', [.319, .129, .348, .142]),
  label('4200', [.471, .215, .520, .233]),
  label('3000', [.897, .466, .947, .480]),
  label('800', [.191, .260, .229, .274]),
  label('ОКНО 1100 × 1050, низ 950', [.184, .324, .444, .342]),
  label('ДВЕРЬ 900 × 2100', [.549, .538, .730, .554]),
  label('350', [.801, .692, .839, .705]),
];
const rectangle = {
  kind: 'rectangle', box: [143, 303, 849, 659], width: { mm: 4200, label: 2 }, depth: { mm: 3000, label: 3 },
  openings: [{ kind: 'window', wall: 'back', offset: { mm: 800, label: 4 }, width: { mm: 1100, label: 5 },
    height: { mm: 1050, label: 5 }, bottom: { mm: 950, label: 5 } },
  { kind: 'door', wall: 'front', offset: { mm: 350, label: 7 }, width: { mm: 900, label: 6 }, height: { mm: 2100, label: 6 } }],
};
const instruction = 'Построй помещение по выбранной странице.';
const input = { png, widthPx, heightPx, page: 2, labels, snapshot, instruction };
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const system = (call: ModelCall) => (call.messages[0] as { content: string }).content;

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Разбор обмерного плана помещения', () => {
  it('передаёт одну выбранную PNG и создаёт точный прямоугольник с двумя проёмами', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(rectangle));
    const result = await inferPlannerRoomPlan(input, invoke);
    expect(result).toEqual({ kind: 'commands', commands: [
      { op: 'room', widthMm: 4200, depthMm: 3000 },
      { op: 'opening.add', kind: 'window', wall: 'back', offsetMm: 800, widthMm: 1100, heightMm: 1050, bottomMm: 950 },
      { op: 'opening.add', kind: 'door', wall: 'front', offsetMm: 350, widthMm: 900, heightMm: 2100, bottomMm: 0 },
    ] });
    if (result.kind !== 'commands') throw new Error('В ответе отсутствует помещение.');
    const edited = applyPlannerCommands('Готовое помещение', snapshot, result.commands);
    expect(edited.snapshot.room).toMatchObject({ widthMm: 4200, depthMm: 3000, heightMm: 2600, wallThicknessMm: 100 });
    expect(edited.snapshot.room.wallGraph?.walls).toHaveLength(4);
    expect(edited.snapshot.room.openings).toHaveLength(2);
    expect(snapshot.room.openings).toEqual([]);
    const [request] = invoke.mock.calls[0];
    expect(request).toMatchObject({ tools: [], jsonObject: true, retryConnection: false, visualRead: 'measured',
      outputValidator: { operation: 'planner_room_plan' } });
    expect(request.messages).toEqual([
      { role: 'system', content: expect.any(String) },
      { role: 'user', content: [{ type: 'text', text: instruction }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64') } }] },
    ]);
    expect(system(request)).toContain('"page":2');
    expect(system(request)).toContain('"box":[471,215,520,233]');
    expect(request.outputValidator?.validate(reply(rectangle))).toBe(true);
  });

  it('отсчитывает отступ передней двери от начала стены, даже если подписан остаток у другого края', async () => {
    for (const offsetFrom of ['start', 'end']) {
      const complement = { ...rectangle, openings: [{ ...rectangle.openings[1], offsetFrom, offset: { mm: 2950, label: 8 } }] };
      const answer = await inferPlannerRoomPlan({ ...input, labels: [...labels, label('2950', [.286, .694, .322, .706])] }, async () => reply(complement));
      expect(answer).toMatchObject({ kind: 'commands', commands: [expect.objectContaining({ op: 'room' }),
        expect.objectContaining({ op: 'opening.add', wall: 'front', offsetMm: 350 })] });
    }
  });

  it('исправляет указанную моделью сторону по выноске 350 мм у правого угла передней стены', async () => {
    const plan = { ...rectangle, openings: [{ ...rectangle.openings[1], offsetFrom: 'end' }] };
    const answer = await inferPlannerRoomPlan(input, async () => reply(plan));
    expect(answer).toEqual({ kind: 'commands', commands: [
      { op: 'room', widthMm: 4200, depthMm: 3000 },
      { op: 'opening.add', kind: 'door', wall: 'front', offsetMm: 350, widthMm: 900, heightMm: 2100, bottomMm: 0 },
    ] });
  });

  it('учитывает явно указанную пользователем сторону отсчёта', async () => {
    const plan = { ...rectangle, openings: [{ ...rectangle.openings[1], offsetFrom: 'end', offset: { mm: 350, quote: '350 мм' } }] };
    const answer = await inferPlannerRoomPlan({ ...input, instruction: 'Дверь на передней стене, отступ справа 350 мм.' },
      async () => reply(plan));
    expect(answer).toMatchObject({ kind: 'commands', commands: [expect.objectContaining({ op: 'room' }),
      expect.objectContaining({ op: 'opening.add', wall: 'front', offsetMm: 350 })] });
  });

  it.each([
    'Дверь на передней стене от другого конца 350 мм.',
    'Дверь на передней стене, отступ 350 мм, от левого угла.',
  ])('привязывает замер к другому концу в предложении «%s»', async instruction => {
    const plan = { ...rectangle, openings: [{ ...rectangle.openings[1], offsetFrom: 'end', offset: { mm: 350, quote: '350 мм' } }] };
    const answer = await inferPlannerRoomPlan({ ...input, instruction }, async () => reply(plan));
    expect(answer).toMatchObject({ kind: 'commands', commands: [expect.objectContaining({ op: 'room' }),
      expect.objectContaining({ op: 'opening.add', wall: 'front', offsetMm: 2950 })] });
  });

  it('различает уточнение стороны и соседнюю команду другому проёму', async () => {
    const plan = { ...rectangle, openings: [{ ...rectangle.openings[1], offsetFrom: 'end', offset: { mm: 350, quote: '350 мм' } }] };
    await expect(inferPlannerRoomPlan({ ...input, instruction: 'Отступ двери 350 мм, от левого угла, от правого угла.' }, async () => reply(plan)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/от какого конца стены/u) });
    for (const instruction of ['Отступ двери 350 мм, окно от левого угла.', 'Отступ двери 350 мм. От левого угла начинается другое окно.']) {
      await expect(inferPlannerRoomPlan({ ...input, instruction }, async () => reply(plan))).resolves.toMatchObject({
        kind: 'commands', commands: [expect.objectContaining({ op: 'room' }), expect.objectContaining({ wall: 'front', offsetMm: 350 })],
      });
    }
  });

  it('просит уточнить поперечное направление отступа, пока его сторону не подтверждает пролёт', async () => {
    const door = { ...rectangle.openings[1], offset: { mm: 350, quote: '350 мм' } };
    const request = { ...input, instruction: 'Дверь на передней стене, отступ сверху 350 мм.' };
    const plan = { ...rectangle, openings: [door] };
    await expect(inferPlannerRoomPlan(request, async () => reply(plan))).resolves.toMatchObject({
      kind: 'clarify', message: expect.stringMatching(/от какого конца стены/u),
    });
    const corroborated = { ...plan, openings: [{ ...door, span: [[790.167, 659], [638.881, 659]] }] };
    await expect(inferPlannerRoomPlan(request, async () => reply(corroborated))).resolves.toMatchObject({
      kind: 'commands', commands: [expect.objectContaining({ op: 'room' }), expect.objectContaining({ wall: 'front', offsetMm: 350 })],
    });
  });

  it('уточняет сторону при неоднозначной выноске и сохраняет размер при однозначном графическом пролёте', async () => {
    const unknownSide = { ...input, labels: [...labels.slice(0, -1), label('350', [.478, .692, .518, .705])] };
    const door = { ...rectangle.openings[1], offsetFrom: 'end' };
    const plan = { ...rectangle, openings: [door] };
    await expect(inferPlannerRoomPlan(unknownSide, async () => reply(plan))).resolves.toMatchObject({
      kind: 'clarify', message: expect.stringMatching(/от какого конца стены/u),
    });
    const graphic = { ...rectangle, openings: [{ ...door, span: [[790.167, 659], [638.881, 659]] }] };
    await expect(inferPlannerRoomPlan(unknownSide, async () => reply(graphic))).resolves.toMatchObject({ kind: 'commands', commands: [
      expect.objectContaining({ op: 'room' }), expect.objectContaining({ wall: 'front', offsetMm: 350, widthMm: 900 }),
    ] });
    const equalFit = { ...rectangle, openings: [{ ...door, offset: { mm: 2950, label: 7 } }] };
    await expect(inferPlannerRoomPlan({ ...input, labels: [...labels.slice(0, -1), label('2950', [.478, .692, .518, .705])] },
      async () => reply(equalFit))).resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/от какого конца стены/u) });
  });

  it('просит измеренную длину задней стены, когда заявленный размер нельзя подтвердить', async () => {
    for (const candidate of [
      { params: { ...input, labels: [] }, plan: rectangle },
      { params: input, plan: { ...rectangle, width: { mm: 5100, label: 2 } } },
      { params: input, plan: { ...rectangle, width: { mm: 2100, label: 6 } } },
      { params: { ...input, labels: labels.map(item => ({ ...item, source: 'ocr' as const, confidence: 12 })) }, plan: rectangle },
    ]) {
      await expect(inferPlannerRoomPlan(candidate.params, async () => reply(candidate.plan))).resolves.toEqual({
        kind: 'clarify', message: expect.stringMatching(/длин\p{L}*.+задн\p{L}* стен/iu),
      });
    }
    await expect(inferPlannerRoomPlan(input, async () => reply({ kind: 'clarify', message: 'Укажите масштаб.' })))
      .resolves.toEqual({ kind: 'clarify', message: 'Укажите измеренную длину задней стены в миллиметрах.' });
  });

  it('просит размер стены при совпадении числа только с подписью проёма или его замером пользователем', async () => {
    const windowAsWidth = { ...rectangle, width: { mm: 1100, label: 5 }, openings: [] };
    const windowQuote = { ...rectangle, width: { mm: 1100, quote: 'ширина окна 1100 мм' }, openings: [] };
    const badLabel = await inferPlannerRoomPlan(input, async () => reply(windowAsWidth));
    const badQuote = await inferPlannerRoomPlan({ ...input, instruction: 'Построй по плану, ширина окна 1100 мм.' },
      async () => reply(windowQuote));
    const bareQuote = { ...windowQuote, width: { mm: 1100, quote: '1100 мм' } };
    const badBareQuote = await inferPlannerRoomPlan({ ...input, instruction: 'Построй по плану: ширина окна 1100 мм.' },
      async () => reply(bareQuote));
    const offsetQuote = { ...windowQuote, width: { mm: 1100, quote: 'от стены 1100 мм' } };
    const badOffsetQuote = await inferPlannerRoomPlan({ ...input, instruction: 'Окно от стены 1100 мм.' }, async () => reply(offsetQuote));
    expect([badLabel, badQuote, badBareQuote, badOffsetQuote]).toEqual(Array(4).fill({
      kind: 'clarify', message: 'Укажите измеренную длину задней стены в миллиметрах.',
    }));
  });

  it('использует явную ширину помещения, даже когда подпись находится внутри контура и разбита на слова', async () => {
    const interiorLabels = [...labels,
      label('Ширина', [.25, .420, .326, .437]), label('помещения', [.330, .420, .438, .437]), label('4200', [.444, .420, .488, .437]),
    ];
    const plan = { ...rectangle, width: { mm: 4200, label: 10 }, openings: [] };
    await expect(inferPlannerRoomPlan({ ...input, labels: interiorLabels }, async () => reply(plan)))
      .resolves.toEqual({ kind: 'commands', commands: [{ op: 'room', widthMm: 4200, depthMm: 3000 }] });
  });

  it('не использует наружную размерную строку окна как ширину помещения', async () => {
    const outsideLabels = [...labels, label('ОКНО', [.365, .240, .411, .254]), label('1100', [.418, .240, .462, .254])];
    const plan = { ...rectangle, width: { mm: 1100, label: 9 }, openings: [] };
    await expect(inferPlannerRoomPlan({ ...input, labels: outsideLabels }, async () => reply(plan)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/задней стены/u) });
  });

  it('просит длину стены, когда снаружи найден только размер оконного отступа у угла', async () => {
    const plan = { ...rectangle, width: { mm: 800, label: 4 }, openings: [] };
    await expect(inferPlannerRoomPlan(input, async () => reply(plan)))
      .resolves.toEqual({ kind: 'clarify', message: 'Укажите измеренную длину задней стены в миллиметрах.' });
  });

  it('сохраняет явно подписанную ширину помещения, когда наружная надпись сдвинута к углу', async () => {
    const shifted = [...labels, label('Ширина помещения 4200', [.166, .253, .240, .273])];
    const plan = { ...rectangle, width: { mm: 4200, label: 8 }, openings: [] };
    await expect(inferPlannerRoomPlan({ ...input, labels: shifted }, async () => reply(plan)))
      .resolves.toEqual({ kind: 'commands', commands: [{ op: 'room', widthMm: 4200, depthMm: 3000 }] });
  });

  it('использует явный размер задней стены для повторного запроса без подписей', async () => {
    const measured = { kind: 'rectangle', box: rectangle.box, width: { mm: 4200, quote: 'задняя стена 4200 мм' }, openings: [] };
    const result = await inferPlannerRoomPlan({ ...input, labels: [], instruction: 'Построй помещение, задняя стена 4200 мм.' },
      async () => reply(measured));
    expect(result.kind).toBe('commands');
    if (result.kind !== 'commands') return;
    expect(result.commands).toEqual([{ op: 'room', widthMm: 4200, depthMm: 2996.953 }]);
    await expect(inferPlannerRoomPlan({ ...input, labels: [], instruction: 'Построй помещение, задняя стена 4200.' },
      async () => reply(measured))).resolves.toMatchObject({ kind: 'clarify' });
  });

  it('пересчитывает косой контур по точному отрезку, подтверждённому пользователем', async () => {
    const observation = {
      kind: 'outline', points: [[100, 200], [600, 200], [650, 450], [400, 600], [100, 500]],
      anchors: [{ edge: 0, length: { mm: 4000, quote: '4000 мм' } }], openings: [],
    };
    const result = await inferPlannerRoomPlan({ ...input, labels: [], instruction: 'Длина верхней стены на плане 4000 мм.' },
      async () => ({ role: 'assistant', content: '```json\n' + JSON.stringify(observation) + '\n```' }));
    expect(result.kind).toBe('commands');
    if (result.kind !== 'commands') return;
    const [geometry] = result.commands;
    expect(geometry.op).toBe('contour');
    if (geometry.op !== 'contour') return;
    const [start, end] = geometry.points;
    expect(Math.hypot(end.xMm - start.xMm, end.zMm - start.zMm)).toBeCloseTo(4000, 3);
    expect(start.zMm).toBeCloseTo(4528.302, 3);
    expect(geometry.points).toHaveLength(5);
    expect(geometry.points[2].xMm).not.toBe(end.xMm);
    expect(() => applyPlannerCommands('Косое помещение', snapshot, result.commands)).not.toThrow();
    await expect(inferPlannerRoomPlan({ ...input, labels: [] }, async () => reply(observation))).resolves.toMatchObject({ kind: 'clarify' });
  });

  it('сохраняет положение окна при обращённом порядке вершин косого контура', async () => {
    const observation = {
      kind: 'outline', points: [[600, 200], [100, 200], [100, 500], [400, 600], [650, 450]],
      anchors: [{ edge: 0, length: { mm: 4000, quote: '4000 мм' } }],
      openings: [{ kind: 'window', edge: 0, span: [[437.5, 200], [312.5, 200]],
        height: { mm: 1000, quote: '1000 мм' }, bottom: { mm: 900, quote: '900 мм' } }],
    };
    const result = await inferPlannerRoomPlan({ ...input, labels: [], instruction: 'Верхняя стена 4000 мм, высота окна 1000 мм, низ 900 мм.' },
      async () => reply(observation));
    expect(result.kind).toBe('commands');
    if (result.kind !== 'commands') return;
    expect(result.commands[1]).toEqual({ op: 'opening.add', kind: 'window', wall: 'wall-1', offsetMm: 1700,
      widthMm: 1000, heightMm: 1000, bottomMm: 900 });
    expect(() => applyPlannerCommands('Окно на контуре', snapshot, result.commands)).not.toThrow();
    const [opening] = observation.openings;
    const measured = { ...observation, openings: [{ ...opening, span: undefined, offsetFrom: 'end',
      offset: { mm: 1300, label: 2 }, width: { mm: 1000, quote: 'ширина окна 1000 мм' } }] };
    await expect(inferPlannerRoomPlan({ ...input, labels: [labels[0], label('1300', [.500, .164, .537, .180])],
      instruction: 'Верхняя стена 4000 мм, ширина окна 1000 мм, высота окна 1000 мм, низ 900 мм.' }, async () => reply(measured)))
      .resolves.toMatchObject({ kind: 'commands', commands: [expect.objectContaining({ op: 'contour' }),
        expect.objectContaining({ wall: 'wall-1', offsetMm: 1700, widthMm: 1000 })] });
  });

  it('определяет правый угол окна на почти горизонтальном наклонном отрезке', async () => {
    const observation = {
      kind: 'outline', points: [[100, 200], [600, 202], [650, 450], [400, 600], [100, 500]],
      anchors: [{ edge: 0, length: { mm: 4000, quote: '4000 мм' } }],
      openings: [{ kind: 'window', edge: 0, offset: { mm: 1300, quote: '1300 мм' },
        width: { mm: 1000, quote: 'ширина 1000 мм' }, height: { mm: 1000, quote: 'высота 1000 мм' }, bottom: { mm: 900, quote: 'низ 900 мм' } }],
    };
    const instruction = 'Верхняя стена 4000 мм. У окна сверху отступ от правого угла 1300 мм, ширина 1000 мм, высота 1000 мм, низ 900 мм.';
    const answer = await inferPlannerRoomPlan({ ...input, labels: [], instruction }, async () => reply(observation));
    expect(answer.kind).toBe('commands');
    if (answer.kind !== 'commands') return;
    expect(answer.commands[1]).toMatchObject({ op: 'opening.add', wall: 'wall-1', widthMm: 1000 });
    if (answer.commands[1].op === 'opening.add') expect(answer.commands[1].offsetMm).toBeCloseTo(1700, 3);
  });

  it('привязывает масштаб косого контура к наружной линии стены, исключая соседнюю подпись проёма', async () => {
    const observation = {
      kind: 'outline', points: [[100, 200], [600, 200], [650, 450], [400, 600], [100, 500]],
      anchors: [{ edge: 0, length: { mm: 1100, label: 4 } }], openings: [],
    };
    const nearby = [labels[0], label('4000', [.310, .158, .354, .174]),
      label('ОКНО', [.280, .228, .318, .244]), label('1100', [.324, .228, .368, .244])];
    await expect(inferPlannerRoomPlan({ ...input, labels: nearby }, async () => reply(observation)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/длину верхней стены/u) });
    const grounded = { ...observation, anchors: [{ edge: 0, length: { mm: 4000, label: 2 } }] };
    await expect(inferPlannerRoomPlan({ ...input, labels: nearby }, async () => reply(grounded)))
      .resolves.toMatchObject({ kind: 'commands', commands: [expect.objectContaining({ op: 'contour', closed: true })] });
    const offset = { ...observation, anchors: [{ edge: 0, length: { mm: 800, label: 5 } }] };
    await expect(inferPlannerRoomPlan({ ...input, labels: [...nearby, label('800', [.126, .158, .154, .174])] }, async () => reply(offset)))
      .resolves.toMatchObject({ kind: 'clarify', message: expect.stringMatching(/длину верхней стены/u) });
  });

  it('отвергает посторонний JSON, инструменты и координаты за пределами рисунка', async () => {
    for (const invalid of [reply({ ...rectangle, commands: [{ op: 'block.remove' }] }),
      reply({ ...rectangle, box: [-1, 200, 1500, 800] }),
      { ...reply(rectangle), content: JSON.stringify(rectangle) + '\n{}' },
      { ...reply(rectangle), tool_calls: [{ id: 'tool', type: 'function', function: { name: 'write', arguments: '{}' } }] },
    ]) await expect(inferPlannerRoomPlan(input, async () => invalid)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
  });

  it('валидирует итоговый ответ через штатный транспорт OpenCode Go и учитывает отмену', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-room-plan-wire-fixture');
    const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      expect(body).toMatchObject({ model: 'glm-5.3-flash', tools: [], response_format: { type: 'json_object' } });
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(rectangle) }] });
    });
    vi.stubGlobal('fetch', fetch);
    const receipts: ProviderCallReceipt[] = [];
    await expect(withProviderReceipts(async receipt => { receipts.push(receipt); }, () => inferPlannerRoomPlan(input)))
      .resolves.toMatchObject({ kind: 'commands' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(receipts.at(-1)).toMatchObject({ status: 'completed', operation: 'planner_room_plan', validation: 'command-validated' });
    const signal = AbortSignal.abort();
    await expect(inferPlannerRoomPlan({ ...input, signal })).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
