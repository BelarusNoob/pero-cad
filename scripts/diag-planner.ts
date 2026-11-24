/* Диагностика живого планировщика: один ход против tokenrouter с журналом
 * всех tool-вызовов и результата. Не печает ключ. */

import pg from 'pg';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenAIChatAdapter, FurnitureToolBridge, type ToolContext } from '@bazis/opencode';
import { builtinCatalog } from '@bazis/catalogs';
import { loadEnv } from '../apps/api/src/config.js';

const ROOT = join(fileURLToPath(import.meta.url), '..');

const catalog = builtinCatalog();
const ctx: ToolContext = {
  turnId: 't-diag', generation: 0,
  spec: {
    schemaVersion: 1, projectId: 'p-diag' as never, revision: 0, units: 'mm',
    workshopProfileId: 'default', catalogRevision: catalog.revision, modules: [], decisions: [],
  } as never,
  catalog, idPool: { moduleIds: ['m-1', 'm-2'] }, submitted: null, closed: false,
};

const inner = new FurnitureToolBridge(null as never, () => ctx);
const bridge = {
  listTools: () => {
    const tools = inner.listTools();
    console.log('[diag] инструменты модели:', tools.map((t) => t.name).join(', '));
    return tools;
  },
  call: (t: string, g: number, n: string, a: Record<string, unknown>) => {
    console.log('[diag] tool call:', n, JSON.stringify(a).slice(0, 800));
    const r = inner.call(t, g, n, a);
    return r.then((v) => {
      console.log('[diag] tool result:', n, JSON.stringify(v).slice(0, 400));
      return v;
    });
  },
};

async function main() {
  const env = loadEnv();
  const pool = new pg.Pool({ host: '127.0.0.1', port: 5435, database: 'bazis_ai', user: 'bazis', password: 'change-me-in-production' });
  await pool.end();

  const adapter = new OpenAIChatAdapter({
    baseUrl: env.LLM_BASE_URL!,
    apiKey: env.LLM_API_KEY!,
    modelId: env.LLM_MODEL_ID!,
    toolBridge: bridge as never,
    deadlineMs: 180_000,
  });
  const plan = await adapter.plan({
    turnId: 't-diag', projectId: 'p-diag', workspaceId: 'ws-diag',
    userText: 'Создай открытый шкаф 600×720×400 мм: корпус ДСП 16 мм, одна полка посередине равномерно, задняя стенка накладная 3 мм',
    spec: ctx.spec, catalog: ctx.catalog, idPool: ctx.idPool, attempt: 0,
  } as never);
  console.log('\n[diag] итоговый план (adapter):', JSON.stringify(plan, null, 2).slice(0, 1500));
  console.log('[diag] submitted в мосту:', JSON.stringify(ctx.submitted, null, 2)?.slice(0, 1500));
}

main().catch((e) => { console.error('[diag] ошибка:', e); process.exit(1); });
