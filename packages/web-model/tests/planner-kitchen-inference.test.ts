import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { inferPlannerKitchen } from '../src/planner-kitchen-inference.js';
import type { PlannerKitchenIntent } from '../src/planner-kitchen-contract.js';
import type { PlannerRoom } from '../src/planner-room-schema.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';
import { modelError } from '../src/spec.js';

const room: PlannerRoom = {
  widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100,
  openings: [
    { id: 'PRIVATE-DOOR-ID', kind: 'door', wall: 'front', offsetMm: 150, widthMm: 800, bottomMm: 0, heightMm: 2100 },
    { id: 'PRIVATE-WINDOW-ID', kind: 'window', wall: 'right', offsetMm: 1300, widthMm: 1100, bottomMm: 1000, heightMm: 1000 },
  ],
};
const input = { room, instruction: 'Прямая кухня 2,8 м вдоль задней стены, отступ 10 см слева, мойка шириной 80 см, ящики и нижний шкаф.' };
const straight: PlannerKitchenIntent = {
  shape: 'straight', legs: [{
    wall: 'back', lengthMm: 2800, offsetMm: 100,
    roles: [{ templateId: 'sink-base', widthMm: 800 }, { templateId: 'base-drawers' }, { templateId: 'base-door' }],
  }],
};
const corner: PlannerKitchenIntent = {
  shape: 'corner', lowerHeightMm: 910, lowerDepthMm: 600, legs: [
    { wall: 'back', lengthMm: 3200, upperCount: 2, roles: [{ templateId: 'base-door' }, { templateId: 'sink-base' }] },
    { wall: 'left', lengthMm: 2200, roles: [{ templateId: 'base-drawers' }, { templateId: 'appliance-base' }] },
  ],
};
const proposal = (layout: PlannerKitchenIntent) => ({ kind: 'kitchen', layout });
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Разбор предложения кухни через ИИ', () => {
  it('проверяет поддержку контура до запроса к модели', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(proposal(straight)));
    const angled: PlannerRoom = { ...room, openings: [], wallGraph: {
      vertices: [{ id: 'a', xMm: 0, zMm: 0 }, { id: 'b', xMm: 3200, zMm: 2400 }],
      walls: [{ id: 'back', startVertexId: 'a', endVertexId: 'b' }],
    } };
    await expect(inferPlannerKitchen({ ...input, room: angled }, invoke)).rejects.toThrow(/прямоугольное помещение/iu);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('передаёт только геометрию, доступные шаблоны и прямой запрос пользователя', async () => {
    const now = Date.now();
    const invoke = vi.fn(async (_: ModelCall) => reply(proposal(straight)));
    expect(await inferPlannerKitchen(input, invoke)).toEqual(proposal(straight));
    const [request] = invoke.mock.calls[0];
    expect(request).toMatchObject({ stage: 'planning', tools: [], jsonObject: true, retryConnection: false,
      outputValidator: { operation: 'planner_kitchen' } });
    expect(request.deadline).toBeGreaterThanOrEqual(now + 74_000);
    expect(request.deadline).toBeLessThan(now + 76_000);
    expect(request.session).toMatch(/^[a-f0-9-]{36}$/u);
    expect(request.messages).toEqual([
      { role: 'system', content: expect.any(String) }, { role: 'user', content: input.instruction },
    ]);
    const system = (request.messages[0] as { content: string }).content;
    expect(system).toContain('"widthMm":4000');
    expect(system).toContain('"kind":"door","wall":"front","offsetMm":150');
    expect(system).toContain('"kind":"window","wall":"right","offsetMm":1300');
    expect(system).toContain('Тумба под мойку');
    expect(system).toContain('"widthMm":1200');
    expect(JSON.parse(system.split('\nКаталог:\n').at(-1) ?? '[]').map((item: { id: string }) => item.id)).toEqual([
      'base-door', 'base-drawers', 'sink-base', 'appliance-base', 'wall-door', 'tall-pantry', 'corner-filler',
    ]);
    expect(system).toMatch(/front.+справа налево/u);
    expect(system).toMatch(/620/u);
    expect(JSON.stringify(request)).not.toContain('PRIVATE-');
    expect(request.outputValidator?.validate(reply(proposal(straight)))).toBe(true);
    await inferPlannerKitchen(input, invoke);
    expect(invoke.mock.calls[1][0].session).not.toBe(request.session);
  });

  it('сохраняет полные размеры плеч Г-образной кухни и только заданные значения модулей', async () => {
    const instruction = 'Г-образная, задняя стена 3,2 м и левая 2,2 м. Мойка и нижний шкаф к задней, ящики и техника к левой. Два верхних на задней, глубина 60 см, высота 91 см.';
    const invoke = vi.fn(async (_: ModelCall): Promise<ProviderMessage> => ({
      role: 'assistant', content: '```json\n' + JSON.stringify(proposal(corner)) + '\n```',
    }));
    expect(await inferPlannerKitchen({ room, instruction }, invoke)).toEqual(proposal(corner));
    const system = (invoke.mock.calls[0][0].messages[0] as { content: string }).content;
    expect(system).toMatch(/общего угла/u);
    expect(system).toMatch(/не вычитай/u);
    expect(system).toMatch(/только если.+ширин/u);
  });

  it('сводит одинаковые размеры нижних шкафов, записанные моделью в каждом плече', async () => {
    const received = {
      kind: 'kitchen',
      layout: { shape: 'corner', legs: corner.legs.map(leg => ({
        ...leg, lowerDepthMm: 600, lowerHeightMm: 910,
      })) },
    };
    const invoke = vi.fn(async (request: ModelCall) => {
      const message = reply(received);
      expect(request.outputValidator?.validate(message)).toBe(true);
      return message;
    });
    await expect(inferPlannerKitchen(input, invoke)).resolves.toEqual(proposal(corner));
    const [main, side] = received.layout.legs;
    const differentDepths = { ...received, layout: { ...received.layout, legs: [main, { ...side, lowerDepthMm: 700 }] } };
    await expect(inferPlannerKitchen(input, async () => reply(differentDepths)))
      .rejects.toMatchObject({ code: 'MODEL_INVALID' });
    const onlyOneLeg = { ...received, layout: { ...received.layout, legs: [main, corner.legs[1]] } };
    await expect(inferPlannerKitchen(input, async () => reply(onlyOneLeg)))
      .rejects.toMatchObject({ code: 'MODEL_INVALID' });
  });

  it('возвращает короткий уточняющий вопрос при неполном описании', async () => {
    const message = 'У какой стены разместить кухню и какой длины нужен ряд?';
    const invoke = vi.fn(async (_: ModelCall) => reply({ kind: 'clarify', message: ` ${message} ` }));
    await expect(inferPlannerKitchen({ room, instruction: 'Сделай кухню.' }, invoke))
      .resolves.toEqual({ kind: 'clarify', message });
  });

  it('отклоняет посторонние свойства, несуществующие блоки, структуру вне контракта и вызовы инструментов', async () => {
    const [leg] = straight.legs;
    for (const bad of [
      reply({ ...proposal(straight), room }),
      reply({ kind: 'kitchen', layout: { ...straight, recipes: [] } }),
      reply({ kind: 'kitchen', layout: { ...straight, legs: [{ ...leg, lengthMm: '2800' }] } }),
      reply({ kind: 'kitchen', layout: { ...straight, legs: [{ ...leg, upperCount: 7 }] } }),
      reply({ kind: 'kitchen', layout: { ...straight, legs: [{ ...leg, roles: [{ templateId: 'wall-door' }] }] } }),
      reply({ kind: 'kitchen', layout: { ...straight, legs: [{ ...leg, roles: [{ templateId: 'base-door', id: 'forged' }] }] } }),
      reply({ kind: 'kitchen', layout: { shape: 'corner', legs: [leg] } }),
      reply({ kind: 'kitchen', layout: { ...corner, legs: [leg, corner.legs[1]] } }),
      reply({ kind: 'clarify', message: 'Уточните', layout: straight }),
      reply({ kind: 'clarify', message: 'Д'.repeat(301) }),
      { role: 'assistant', content: '{}\n{}' } as const,
      { ...reply(proposal(straight)), tool_calls: [{ id: 'one', type: 'function', function: { name: 'write_room', arguments: '{}' } }] },
    ]) {
      const invoke = vi.fn(async (request: ModelCall) => {
        expect(request.outputValidator?.validate(bad)).toBe(false);
        return bad;
      });
      await expect(inferPlannerKitchen(input, invoke)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    }
  });

  it('не вызывает провайдера для пустого описания или уже отменённого запроса', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(proposal(straight)));
    await expect(inferPlannerKitchen({ ...input, instruction: '  ' }, invoke)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    await expect(inferPlannerKitchen({ ...input, signal: AbortSignal.abort() }, invoke))
      .rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('передаёт сигнал провайдеру и отклоняет запоздалый результат после отмены', async () => {
    const client = new AbortController();
    const invoke = vi.fn(async (request: ModelCall) => {
      expect(request.signal).toBe(client.signal);
      client.abort();
      return reply(proposal(straight));
    });
    await expect(inferPlannerKitchen({ ...input, signal: client.signal }, invoke))
      .rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    const timeout = modelError('PROVIDER_TIMEOUT', 'Истекло время ожидания данных.');
    await expect(inferPlannerKitchen(input, async () => { throw timeout; })).rejects.toBe(timeout);
  });

  it('вызывает штатный OpenCode Go без инструментов и записывает проверенную операцию', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-wire-fixture');
    const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      expect(body).toMatchObject({ model: 'glm-5.3-flash', tools: [], response_format: { type: 'json_object' } });
      expect(body.messages[1]).toEqual({ role: 'user', content: input.instruction });
      expect(String(options?.body)).not.toContain('PRIVATE-');
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(proposal(straight)) }] });
    });
    vi.stubGlobal('fetch', fetch);
    const calls: ProviderCallReceipt[] = [];
    await expect(withProviderReceipts(async receipt => { calls.push(receipt); }, () => inferPlannerKitchen(input)))
      .resolves.toEqual(proposal(straight));
    expect(fetch).toHaveBeenCalledOnce();
    expect(calls.at(-1)).toMatchObject({ providerId: 'opencode-go', stage: 'planning', status: 'completed',
      operation: 'planner_kitchen', validation: 'command-validated' });
  });
});
