/* Тесты OpenAIChatAdapter (живой LLM через OpenAI-совместимый /v1/chat/completions,
 * например tokenrouter): tool-цикл furniture_*, 401, чужие инструменты, фолбэк-JSON. */

import { describe, it, expect, afterAll } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { OpenAIChatAdapter, FurnitureToolBridge, type ToolContext } from '@bazis/opencode';
import type { PlannerInput } from '../../apps/worker/src/orchestrator.js';
import type { TurnPlan } from '@bazis/domain';
import { builtinCatalog } from '@bazis/catalogs';

function makeCtx(): ToolContext {
  const catalog = builtinCatalog();
  return {
    turnId: 't-1', generation: 0,
    spec: {
      schemaVersion: 1, projectId: 'p1' as never, revision: 0, units: 'mm',
      workshopProfileId: 'default', catalogRevision: catalog.revision, modules: [], decisions: [],
    } as never,
    catalog, idPool: { moduleIds: ['m-1'] }, submitted: null, closed: false,
  };
}

/** Fake OpenAI-сервер: сценарий ответов по кругу. */
function fakeOpenAI(responses: {
  body: unknown;
  status?: number;
  checkAuth?: (auth: string | undefined) => boolean;
  capture?: (body: Record<string, unknown>) => void;
}[]): { url: string; close: () => Promise<void> } {
  let i = 0;
  const server = http.createServer((req, res) => {
    let chunks = '';
    req.on('data', (c) => { chunks += c; });
    req.on('end', () => {
      const r = responses[Math.min(i, responses.length - 1)];
      i++;
      try { r.capture?.(JSON.parse(chunks)); } catch { /* пустое тело */ }
      if (r.checkAuth && !r.checkAuth(req.headers.authorization)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad key' }));
        return;
      }
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        close: () => new Promise((done) => server.close(() => done(null as never))),
      });
    });
  });
}

const inp: PlannerInput = {
  turnId: 't-1', projectId: 'p1', workspaceId: 'ws', userText: 'собери шкаф',
  spec: null, catalog: null, idPool: { moduleIds: ['m-1'] }, attempt: 0,
};

function msgChoice(m: Record<string, unknown>) {
  return { choices: [{ message: m }], usage: { total_tokens: 1 } };
}

describe('OpenAIChatAdapter (OpenAI-совместимый провайдер, например tokenrouter)', () => {
  let handles: { close: () => Promise<void> }[] = [];
  afterAll(async () => { for (const h of handles) await h.close(); });
  const keep = (h: { close: () => Promise<void> }) => { handles.push(h); return h; };

  it('полный tool-цикл: context → validate → submit_plan; auth Bearer; только furniture_*', async () => {
    const ctx = makeCtx();
    const seenAuth: string[] = [];
    const seenTools: string[] = [];
    const toolNames: string[] = [];

    const h = keep(await fakeOpenAI([
      {
        checkAuth: (a) => { seenAuth.push(a ?? ''); return a === 'Bearer sk-live-pass'; },
        capture: (b) => { toolNames.push(...(b.tools as { function: { name: string } }[]).map((t) => t.function.name)); },
        body: msgChoice({
          role: 'assistant',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'furniture_context', arguments: '{}' } }],
        }),
      },
      {
        checkAuth: (a) => a === 'Bearer sk-live-pass',
        body: msgChoice({
          role: 'assistant',
          tool_calls: [{ id: 'c2', type: 'function', function: { name: 'furniture_submit_plan', arguments: JSON.stringify({ plan: { kind: 'answer', text: 'готово' } }) } }],
        }),
      },
    ]));

    const inner = new FurnitureToolBridge(null as never, () => ctx);
    const bridge = {
      listTools: () => inner.listTools(),
      call: (t: string, g: number, n: string, a: Record<string, unknown>) => {
        seenTools.push(n);
        return inner.call(t, g, n, a);
      },
    };
    const adapter = new OpenAIChatAdapter({
      baseUrl: h.url, apiKey: 'sk-live-pass', modelId: 'z-ai/glm-5.3-free',
      toolBridge: bridge, deadlineMs: 5_000,
    });
    const plan = await adapter.plan(inp);
    expect(plan.kind).toBe('answer');
    expect(seenTools).toContain('furniture_context');
    expect(seenTools).toContain('furniture_submit_plan');
    // Схема инструментов — только доменные furniture_*, никаких bash/webfetch.
    expect(toolNames.length).toBeGreaterThan(0);
    for (const n of toolNames) expect(n.startsWith('furniture_')).toBe(true);
    // План взят из submit, а не из текста.
    expect(ctx.submitted?.kind).toBe('answer');
    // Bearer на каждом запросе (после успешного submit цикл не ходит ещё раз).
    expect(seenAuth.length).toBe(1);
    expect(seenAuth.every((a) => a === 'Bearer sk-live-pass')).toBe(true);
  });

  it('401 от провайдера → AUTH_FAILED, а не фиктивный план', async () => {
    const ctx = makeCtx();
    const h = keep(await fakeOpenAI([{
      checkAuth: () => false,
      body: { error: 'unauthorized' },
      status: 401,
    }]));
    const adapter = new OpenAIChatAdapter({
      baseUrl: h.url, apiKey: 'wrong', modelId: 'm',
      toolBridge: new FurnitureToolBridge(null as never, () => ctx), deadlineMs: 5_000,
    });
    await expect(adapter.plan(inp)).rejects.toThrow(/AUTH_FAILED/);
  });

  it('вызов неразрешённого инструмента (webfetch) → CAPABILITY_UNSUPPORTED', async () => {
    const ctx = makeCtx();
    const h = keep(await fakeOpenAI([{
      body: msgChoice({
        role: 'assistant',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'webfetch', arguments: '{}' } }],
      }),
    }]));
    const adapter = new OpenAIChatAdapter({
      baseUrl: h.url, apiKey: 'k', modelId: 'm',
      toolBridge: new FurnitureToolBridge(null as never, () => ctx), deadlineMs: 5_000,
    });
    await expect(adapter.plan(inp)).rejects.toThrow(/CAPABILITY_UNSUPPORTED|не разрешён/);
  });

  it('текстовый ответ без инструментов: JSON-план как фолбэк', async () => {
    const ctx = makeCtx();
    const plan: TurnPlan = { kind: 'answer', text: 'из текста' };
    const h = keep(await fakeOpenAI([{
      body: msgChoice({ role: 'assistant', content: '```json\n' + JSON.stringify(plan) + '\n```' }),
    }]));
    const adapter = new OpenAIChatAdapter({
      baseUrl: h.url, apiKey: 'k', modelId: 'm',
      toolBridge: new FurnitureToolBridge(null as never, () => ctx), deadlineMs: 5_000,
    });
    const out = await adapter.plan(inp);
    expect(out.kind).toBe('answer');
    expect(out).toMatchObject({ text: 'из текста' });
  });

  it('текст без плана и без инструментов → PROVIDER_BAD_OUTPUT', async () => {
    const ctx = makeCtx();
    const h = keep(await fakeOpenAI([{
      body: msgChoice({ role: 'assistant', content: 'просто поговорим' }),
    }]));
    const adapter = new OpenAIChatAdapter({
      baseUrl: h.url, apiKey: 'k', modelId: 'm',
      toolBridge: new FurnitureToolBridge(null as never, () => ctx), deadlineMs: 5_000,
    });
    await expect(adapter.plan(inp)).rejects.toThrow(/PROVIDER_BAD_OUTPUT|не вызвала/);
  });
});
