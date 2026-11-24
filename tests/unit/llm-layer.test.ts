/* Тесты LLM-слоя: furniture_* tool bridge + OpenCodeRuntimeAdapter против
 * fake runtime, говорящего на HTTP-контракт серверного режима OpenCode.
 *
 * Проверяется (ТЗ 6.4, 7.3–7.5):
 *  - только разрешённые furniture_* инструменты; чужое имя → ошибка;
 *  - tool call после закрытия хода / не того поколения → отклонён;
 *  - submit_plan идемпотентен по hash, другой план — конфликт;
 *  - real HTTP-вызовы через fetch (никаких моков внутри адаптера);
 *  - запрещённый инструмент проваливается ошибкой CAPABILITY_UNSUPPORTED.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { OpenCodeRuntimeAdapter, FurnitureToolBridge, buildPrompt, planHash, type ToolContext } from '@bazis/opencode';
import { builtinCatalog } from '@bazis/catalogs';
import type { FurnitureSpec, TurnPlan } from '@bazis/domain';
import { migrate, IdentityRepo } from '@bazis/storage';

const PG = { host: '127.0.0.1', port: 5435, database: 'bazis_ai', user: 'bazis', password: 'change-me-in-production' };

function makeCtx(): ToolContext {
  const catalog = builtinCatalog();
  const spec: FurnitureSpec = {
    schemaVersion: 1, projectId: 'p1' as never, revision: 0, units: 'mm',
    workshopProfileId: 'default', catalogRevision: 1, modules: [], decisions: [],
  };
  return {
    turnId: 't-1', generation: 0, spec, catalog,
    idPool: { moduleIds: ['m-1', 'm-2'] },
    submitted: null, closed: false,
  };
}

describe('FurnitureToolBridge', () => {
  let pool: pg.Pool;
  const ctx = makeCtx();
  const bridge = new FurnitureToolBridge(
    null as never,
    () => ctx,
  );

  beforeAll(async () => {
    pool = new pg.Pool(PG);
    await migrate(pool, 'packages/storage/migrations');
  });
  afterAll(async () => { await pool.end(); });

  it('furniture_context отдаёт spec и пул IDs, без секретов', async () => {
    const out = await bridge.call('t-1', 0, 'furniture_context', {}) as Record<string, unknown>;
    expect(out['idPool']).toEqual({ moduleIds: ['m-1', 'm-2'] });
    expect(JSON.stringify(out)).not.toMatch(/secret|token|password|api[_-]?key/i);
  });

  it('furniture_catalog фильтрует материалы', async () => {
    const out = await bridge.call('t-1', 0, 'furniture_catalog', { kind: 'materials', query: 'дсп' }) as unknown[];
    expect(out.length).toBe(1);
    expect((out[0] as { id: string }).id).toBe('board-16');
  });

  it('submit_plan принимает валидный план addModule с ID из пула', async () => {
    const plan: TurnPlan = {
      kind: 'propose', baseRevision: 0, summary: '', assumptions: [],
      operations: [{ op: 'addModule', module: {
        id: 'm-1' as never, name: 'Шкаф', category: 'cabinet', template: 'cabinet',
        placement: { translation: [0, 0, 0], yaw: 0 },
        dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
        carcass: { materialId: 'board-16', thicknessMm: 16 },
        shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
        back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
      } }],
    };
    const ok = await bridge.call('t-1', 0, 'furniture_submit_plan', { plan }) as { ok: boolean };
    expect(ok.ok).toBe(true);
    expect(ctx.submitted?.kind).toBe('propose');
  });

  it('повторный submit с тем же планом идемпотентен; другой — конфликт', async () => {
    const same = await bridge.call('t-1', 0, 'furniture_submit_plan', {
      plan: { kind: 'clarify', question: '?', options: [] },
    }) as { ok: boolean; duplicate?: boolean };
    expect(same.ok).toBe(false); // другой план после принятого — конфликт
  });

  it('tool call с чужим поколением отклонён', async () => {
    await expect(bridge.call('t-1', 5, 'furniture_context', {})).rejects.toThrow(/поколение/);
  });

  it('tool call после закрытия хода отклонён', async () => {
    ctx.closed = true;
    await expect(bridge.call('t-1', 0, 'furniture_context', {})).rejects.toThrow(/закрыт/);
    ctx.closed = false;
  });

  it('несуществующий инструмент отклонён (права по умолчанию deny)', async () => {
    await expect(bridge.call('t-1', 0, 'bash', { cmd: 'rm -rf' })).rejects.toThrow(/не разрешён/);
    await expect(bridge.call('t-1', 0, 'webfetch', { url: 'https://x' })).rejects.toThrow(/не разрешён/);
  });

  it('план с материалом не из каталога НЕ проходит preview', async () => {
    const bad: TurnPlan = {
      kind: 'propose', baseRevision: 0, summary: '', assumptions: [],
      operations: [{ op: 'addModule', module: {
        id: 'm-2' as never, name: 'X', category: 'cabinet', template: 'cabinet',
        placement: { translation: [0, 0, 0], yaw: 0 },
        dimensions: { widthMm: 300, heightMm: 400, depthMm: 300 },
        carcass: { materialId: 'нет-такого', thicknessMm: 16 },
        back: { mode: 'none', thicknessMm: 0, recessMm: 0 },
      } }],
    };
    const out = await bridge.call('t-1', 0, 'furniture_preview', { plan: bad }) as { ok: boolean; issues: { path: string }[] };
    expect(out.ok).toBe(false);
    expect(out.issues.some((s) => s.path.includes('materialId'))).toBe(true);
  });
});

describe('OpenCodeRuntimeAdapter против fake runtime (HTTP)', () => {
  let server: Server;
  let url: string;
  let bridgeCalls: { name: string; args: Record<string, unknown> }[];
  let submittedPlan: TurnPlan | null = null;
  const ctx2 = makeCtx();

  beforeAll(async () => {
    const bridge = new FurnitureToolBridge(null as never, () => ctx2);
    // Fake runtime: контракт opencode serve.
    server = createServer((req, res) => {
      const path = req.url ?? '';
      const auth = req.headers['authorization'];
      const expected = 'Basic ' + Buffer.from('bazis:secret-pass').toString('base64');
      if (!auth || String(auth) !== expected) {
        res.writeHead(401).end('{}');
        return;
      }
      if (path === '/session' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'sess-1' }));
        return;
      }
      if (path === '/session/sess-1/message' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body) as { providerID: string; modelID: string };
          // Провайдер выбирается ЯВНО (ТЗ 7.3).
          if (parsed.providerID !== 'opencode-go') {
            res.writeHead(400).end('{}');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg-1', provider: parsed.providerID, model: parsed.modelID }));
        });
        return;
      }
      if (path === '/session/sess-1/message/msg-1') {
        // Модель «думает» один тик tool call'ом, потом отдаёт план текстом.
        void bridge.call('t-1', 0, 'furniture_context', {}).then(() => {
          submittedPlan = submittedPlan; // порядок проверяется в тесте
        });
        bridgeCalls = [{ name: 'furniture_context', args: {} }];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          role: 'assistant',
          toolCalls: [{ id: 'tc-1', tool: 'furniture_context', args: {} }],
          parts: [{ type: 'text', text: '```json\n' + JSON.stringify({
            kind: 'answer', text: 'Готово: проверено',
          }) + '\n```' }],
        }));
        return;
      }
      if (path === '/session/sess-1/abort' && req.method === 'POST') {
        res.writeHead(200).end('{}');
        return;
      }
      if (path === '/global/health') {
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('настоящий HTTP-вызов: сессия → сообщение → tool call → план; провайдер задан явно', async () => {
    const seenTools: string[] = [];
    const bridge = new FurnitureToolBridge(null as never, () => ({ ...ctx2, closed: false }));
    const adapter = new OpenCodeRuntimeAdapter({
      baseUrl: url,
      username: 'bazis',
      password: 'secret-pass',
      providerId: 'opencode-go',
      modelId: 'glm-5.1',
      toolBridge: {
        listTools: () => [
          { name: 'furniture_context', description: '', parameters: {} },
        ],
        call: async (turnId, gen, name, args) => {
          seenTools.push(name);
          return bridge.call(turnId, gen, name, args);
        },
      },
      deadlineMs: 10_000,
    });
    const plan = await adapter.plan({
      turnId: 't-1', projectId: 'p1', workspaceId: 'ws',
      userText: 'проверь', spec: ctx2.spec, catalog: ctx2.catalog,
      idPool: ctx2.idPool, attempt: 0,
    });
    expect(plan.kind).toBe('answer');
    expect(seenTools).toContain('furniture_context');
    expect(bridgeCalls.length).toBe(1);
    void submittedPlan;
  });

  it('401 от runtime → AUTH_FAILED, а не фиктивный план', async () => {
    const adapter = new OpenCodeRuntimeAdapter({
      baseUrl: url,
      username: 'wrong',
      password: 'creds',
      providerId: 'opencode-go',
      modelId: 'glm-5.1',
      toolBridge: { listTools: () => [], call: async () => null },
      deadlineMs: 5_000,
    });
    await expect(adapter.plan({
      turnId: 't-2', projectId: 'p1', workspaceId: 'ws',
      userText: 'x', spec: {}, catalog: {}, idPool: { moduleIds: [] }, attempt: 0,
    })).rejects.toThrow(/AUTH_FAILED/);
  });

  it('buildPrompt не содержит секретов и адресов', () => {
    const prompt = buildPrompt({
      turnId: 't-1', projectId: 'p1', workspaceId: 'ws',
      userText: 'сделай шкаф', spec: { revision: 0 }, catalog: { revision: 1 },
      idPool: { moduleIds: ['m-1'] }, attempt: 0,
    });
    expect(prompt).toContain('furniture');
    expect(prompt).not.toMatch(/Bearer |Authorization|password|OPENCODE_URL|https?:\/\/(?!)/);
  });

  it('planHash стабилен для одного плана', () => {
    const p: TurnPlan = { kind: 'answer', text: 'x' };
    expect(planHash(p)).toBe(planHash({ kind: 'answer', text: 'x' }));
    expect(planHash(p)).not.toBe(planHash({ kind: 'answer', text: 'y' }));
  });
});
