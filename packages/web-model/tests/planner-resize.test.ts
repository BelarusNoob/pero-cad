import { describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { proposePlannerResize } from '../src/planner-resize.js';
import type { PlannerResizeInput } from '../src/planner-resize.js';
import { modelError } from '../src/spec.js';

const original = { widthMm: 600, heightMm: 900, depthMm: 620 };
const input: PlannerResizeInput = {
  projectName: 'PRIVATE-PROJECT-NAME', blockId: 'target', instruction: 'Сделай выбранный шкаф шире на 10 см.',
  snapshot: {
    schemaVersion: 1,
    room: { widthMm: 4000, depthMm: 3000, heightMm: 2800, wallThicknessMm: 100, openings: [{
      id: 'PRIVATE-ROOM-REFERENCE', kind: 'door', wall: 'front', offsetMm: 0, widthMm: 800, bottomMm: 0, heightMm: 2000,
    }] },
    blocks: [
      { id: 'target', templateId: 'base-door', templateVersion: 1, dimensions: original, wall: 'back', offsetMm: 100, elevationMm: 0 },
      { id: 'PRIVATE-NEIGHBOUR-BLOCK', templateId: 'base-drawers', templateVersion: 1, dimensions: original, wall: 'back', offsetMm: 950, elevationMm: 0 },
    ],
  },
};

const resize = (widthMm: number, mode: 'set' | 'delta' = 'delta') => ({
  kind: 'resize', dimensions: { widthMm: { mode, mm: widthMm } },
});
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });

describe('Изменение размеров одного выбранного блока через ИИ', () => {
  it('передаёт только прямую просьбу и ограничения выбранного блока, применяет миллиметры к сохранённому размеру', async () => {
    const time = Date.now();
    const invoke = vi.fn(async (_: ModelCall) => reply(resize(100)));
    const result = await proposePlannerResize(input, invoke);
    expect(result).toEqual({ kind: 'resize', blockId: 'target', before: original, after: { ...original, widthMm: 700 },
      blocks: [{ ...input.snapshot.blocks![0], dimensions: { ...original, widthMm: 700 } }, input.snapshot.blocks![1]],
    });
    expect(input.snapshot.blocks![0].dimensions).toEqual(original);
    expect(invoke).toHaveBeenCalledOnce();
    const [request] = invoke.mock.calls[0];
    expect(request).toMatchObject({ stage: 'planning', tools: [], jsonObject: true, retryConnection: false,
      outputValidator: { operation: 'planner_resize' } });
    expect(request.deadline).toBeGreaterThanOrEqual(time + 44_000);
    expect(request.deadline).toBeLessThan(time + 46_000);
    expect(request.session).toMatch(/^[a-f0-9-]{36}$/);
    expect(request.messages).toEqual([
      { role: 'system', content: expect.stringContaining('"widthMm":600') },
      { role: 'user', content: input.instruction },
    ]);
    expect(request.messages[0]).toMatchObject({ content: expect.stringContaining('"widthMm":1200') });
    expect(JSON.stringify(request)).not.toContain('PRIVATE-');
    expect(request.outputValidator?.validate(reply(resize(100)))).toBe(true);
    await proposePlannerResize(input, invoke);
    expect(invoke.mock.calls[1][0].session).not.toBe(request.session);
  });

  it('устанавливает абсолютную величину и оставляет незапрошенные поля прежними', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply({
      kind: 'resize', dimensions: { depthMm: { mode: 'set', mm: 600 }, heightMm: { mode: 'delta', mm: -50 } },
    }));
    const answer = await proposePlannerResize({ ...input, instruction: 'Глубина 60 см, высоту уменьши на 50 мм.' }, invoke);
    expect(answer).toMatchObject({ kind: 'resize', after: { widthMm: 600, heightMm: 850, depthMm: 600 } });
  });

  it('возвращает уточнение на двусмысленную просьбу или отсутствие фактического изменения', async () => {
    const clarify = { kind: 'clarify', message: 'На сколько миллиметров изменить ширину?' };
    const ask = vi.fn(async (_: ModelCall) => reply(clarify));
    expect(await proposePlannerResize({ ...input, instruction: 'Сделай шкаф чуть шире.' }, ask)).toEqual(clarify);
    const same = vi.fn(async (_: ModelCall) => reply(resize(600, 'set')));
    expect(await proposePlannerResize({ ...input, instruction: 'Сделай ширину 600 мм.' }, same))
      .toMatchObject({ kind: 'clarify', message: expect.stringMatching(/размеры не изменились/i) });
  });

  it('отклоняет чужую область правки, пустые размеры и любые инструменты', async () => {
    for (const bad of [
      reply({ ...resize(100), blockId: 'другой' }),
      reply({ ...resize(100), wall: 'right' }),
      reply({ kind: 'resize', dimensions: {} }),
      reply({ kind: 'resize', dimensions: { widthMm: { mode: 'delta', mm: '100' } } }),
      reply({ kind: 'resize', dimensions: { elevationMm: { mode: 'delta', mm: 100 } } }),
      reply({ kind: 'clarify', message: 'Уточните', dimensions: { widthMm: 100 } }),
      { ...reply(resize(100)), tool_calls: [{ id: 'one', type: 'function', function: { name: 'write_room', arguments: '{}' } }] },
    ]) {
      const invoke = vi.fn(async (request: ModelCall) => {
        expect(request.outputValidator?.validate(bad)).toBe(false);
        return bad;
      });
      await expect(proposePlannerResize(input, invoke)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    }
  });

  it('проверяет диапазон каталога, комнату и пересечения до выдачи предложенной расстановки', async () => {
    const outsideStock = vi.fn(async (_: ModelCall) => reply(resize(1400, 'set')));
    await expect(proposePlannerResize(input, outsideStock)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    const collision = vi.fn(async (_: ModelCall) => reply(resize(320)));
    await expect(proposePlannerResize(input, collision)).rejects.toThrow(/пересекаются/i);
    const outsideRoom = vi.fn(async (_: ModelCall) => reply(resize(1000, 'set')));
    const shortRoom = { ...input, snapshot: { ...input.snapshot, room: { ...input.snapshot.room, widthMm: 800 },
      blocks: [input.snapshot.blocks![0]] } };
    await expect(proposePlannerResize(shortRoom, outsideRoom)).rejects.toThrow(/границы помещения/i);
  });

  it('никогда не вызывает провайдера для исчезнувшего блока и сохраняет код транспортной ошибки', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(resize(100)));
    await expect(proposePlannerResize({ ...input, blockId: 'missing' }, invoke)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(invoke).not.toHaveBeenCalled();
    const timeout = modelError('PROVIDER_TIMEOUT', 'Срок ответа истёк.');
    const unavailable = vi.fn(async (_: ModelCall) => { throw timeout; });
    await expect(proposePlannerResize(input, unavailable)).rejects.toBe(timeout);
  });

  it('использует штатный HTTP-контракт OpenCode Go с локальным помощником без инструментов', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-wire-fixture');
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.headers).toHaveProperty('x-opencode-session', expect.stringMatching(/^[a-f0-9-]{36}$/));
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model: 'glm-5.3-flash', tools: [], response_format: { type: 'json_object' } });
      expect(body.messages[1]).toEqual({ role: 'user', content: input.instruction });
      expect(String(init?.body)).not.toContain('PRIVATE-');
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(resize(100)) }] });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(proposePlannerResize(input)).resolves.toMatchObject({ kind: 'resize', after: { widthMm: 700 } });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('прерывает ожидающий fetch по сигналу клиента и не начинает повтор', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-wire-fixture');
    let received!: (signal: AbortSignal) => void, finish!: (response: Response) => void;
    const started = new Promise<AbortSignal>(resolve => { received = resolve; });
    const fetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const signal = init?.signal!;
      finish = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      received(signal);
    }));
    vi.stubGlobal('fetch', fetch);
    try {
      const client = new AbortController();
      const pending = proposePlannerResize({ ...input, signal: client.signal }).catch((error: unknown) => error);
      const signal = await started;
      client.abort();
      // Завершаем заглушку и на красном тесте, если транспорт не был прерван.
      if (!signal.aborted)
        finish(Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(resize(100)) }] }));
      expect(signal.aborted).toBe(true);
      expect(await pending).toMatchObject({ code: 'PROVIDER_CANCELLED' });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('отклоняет уже отменённый запрос до обращения к провайдеру', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(resize(100)));
    await expect(proposePlannerResize({ ...input, signal: AbortSignal.abort() }, invoke))
      .rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('прерывает чтение уже открытого потока OpenCode Go', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-wire-fixture');
    let reading!: (close: () => void) => void;
    const started = new Promise<() => void>(resolve => { reading = resolve; });
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const signal = init?.signal!;
      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
          reading(() => { if (!signal.aborted) stream.close(); });
        },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    try {
      const client = new AbortController();
      const pending = proposePlannerResize({ ...input, signal: client.signal }).catch((error: unknown) => error);
      const close = await started;
      client.abort();
      close();
      expect(await pending).toMatchObject({ code: 'PROVIDER_CANCELLED' });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
