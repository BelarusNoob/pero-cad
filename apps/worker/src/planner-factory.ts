/* Production-фабрика планировщика (ТЗ REQ-003).
 * Два живых режима, оба без фиктивных ответов:
 * - LLM_PROVIDER=openai (например, tokenrouter): OpenAIChatAdapter —
 *   POST /v1/chat/completions с доменными инструментами furniture_*;
 * - LLM_PROVIDER=opencode: OpenCodeRuntimeAdapter — контракт opencode serve.
 * Без настройки — честный CONFIG_MISSING на старте.
 * ScriptedPlanner остаётся для тестов/оффлайн-прогонов (план задаётся сценарием
 * и проходит через НАСТОЯЩИЙ конвейер валидации/компиляции).
 */

import type { Pool } from 'pg';
import { OpenCodeRuntimeAdapter, OpenAIChatAdapter, FurnitureToolBridge } from '@bazis/opencode';
import type { Planner, PlannerInput } from './orchestrator.js';
import type { TurnPlan } from '@bazis/domain';

export interface PlannerFactoryEnv {
  LLM_PROVIDER?: string;
  /** openai-режим. */
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL_ID?: string;
  /** opencode-режим. */
  OPENCODE_BASE_URL?: string;
  OPENCODE_USERNAME?: string;
  OPENCODE_PASSWORD?: string;
  OPENCODE_PROVIDER_ID?: string;
  OPENCODE_MODEL_ID?: string;
}

/** Контекст хода для tool bridge: открывается в plan(), закрывается после. */
interface TurnCtx {
  turnId: string;
  generation: number;
  spec: PlannerInput['spec'];
  catalog: PlannerInput['catalog'];
  idPool: { moduleIds: string[] };
  submitted: TurnPlan | null;
  closed: boolean;
}

/** Обёртка: контексты ходов для tool bridge + приём плана через submit/clarify
 * + ретрай транзиентных сбоев провайдера (перегруз шлюза). AUTH_FAILED и
 * CAPABILITY_UNSUPPORTED не ретраятся — это не транзиентные ошибки. */
function withToolContext(
  contexts: Map<string, TurnCtx>,
  plan: (input: PlannerInput) => Promise<TurnPlan>,
): Planner {
  const transient = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT']);
  const codeOf = (e: unknown) => (e as { code?: string }).code;
  return {
    async plan(input) {
      contexts.set(input.turnId, {
        turnId: input.turnId,
        generation: input.attempt,
        spec: input.spec,
        catalog: input.catalog,
        idPool: input.idPool,
        submitted: null,
        closed: false,
      });
      try {
        for (let retry = 0; ; retry++) {
          try {
            const parsed = await plan(input);
            const ctx = contexts.get(input.turnId)!;
            return ctx.submitted ?? parsed;
          } catch (e) {
            if (retry >= 2 || !transient.has(codeOf(e) ?? '')) throw e;
            await new Promise((r) => setTimeout(r, 15_000 * (retry + 1)));
          }
        }
      } finally {
        const ctx = contexts.get(input.turnId);
        if (ctx) ctx.closed = true;
      }
    },
  };
}

function makeBridge(pool: Pool, contexts: Map<string, TurnCtx>) {
  return new FurnitureToolBridge(pool as never, (turnId) => {
    const ctx = contexts.get(turnId);
    if (!ctx) throw new Error('ход неизвестен tool bridge: контекст не открыт');
    return ctx as never;
  });
}

export function createPlanner(
  pool: Pool,
  env: PlannerFactoryEnv,
): { planner: Planner; mode: 'openai' | 'opencode'; describe: string } {
  const provider = env.LLM_PROVIDER ?? 'openai';
  const val = (k: string) => (env as Record<string, string | undefined>)[k];

  if (provider === 'openai') {
    const missing = ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL_ID'].filter((k) => !val(k));
    if (missing.length) {
      throw new Error('CONFIG_MISSING: LLM_PROVIDER=openai, но не заданы ' + missing.join(', ') +
        '. Фиктивных ответов ИИ система не выдаёт.');
    }
    const contexts = new Map<string, TurnCtx>();
    const adapter = new OpenAIChatAdapter({
      baseUrl: val('LLM_BASE_URL')!,
      apiKey: val('LLM_API_KEY')!,
      modelId: val('LLM_MODEL_ID')!,
      toolBridge: makeBridge(pool, contexts),
    });
    return {
      planner: withToolContext(contexts, (input) => adapter.plan(input)),
      mode: 'openai',
      describe: `openai ${val('LLM_MODEL_ID')} @ ${val('LLM_BASE_URL')}`,
    };
  }

  if (provider === 'opencode') {
    const missing = ['OPENCODE_BASE_URL', 'OPENCODE_USERNAME', 'OPENCODE_PASSWORD',
      'OPENCODE_PROVIDER_ID', 'OPENCODE_MODEL_ID'].filter((k) => !val(k));
    if (missing.length) {
      throw new Error('CONFIG_MISSING: LLM_PROVIDER=opencode, но не заданы ' + missing.join(', ') +
        '. Живой OpenCode runtime обязателен; фиктивных ответов ИИ система не выдаёт.');
    }
    const contexts = new Map<string, TurnCtx>();
    const adapter = new OpenCodeRuntimeAdapter({
      baseUrl: val('OPENCODE_BASE_URL')!,
      username: val('OPENCODE_USERNAME')!,
      password: val('OPENCODE_PASSWORD')!,
      providerId: val('OPENCODE_PROVIDER_ID')!,
      modelId: val('OPENCODE_MODEL_ID')!,
      toolBridge: makeBridge(pool, contexts),
    });
    return {
      planner: withToolContext(contexts, (input) => adapter.plan(input)),
      mode: 'opencode',
      describe: `opencode ${val('OPENCODE_PROVIDER_ID')}/${val('OPENCODE_MODEL_ID')} @ ${val('OPENCODE_BASE_URL')}`,
    };
  }

  throw new Error(
    'CONFIG_MISSING: неизвестный LLM_PROVIDER=' + JSON.stringify(provider) +
    ' (ожидается openai или opencode). Фиктивных ответов ИИ система не выдаёт.');
}
