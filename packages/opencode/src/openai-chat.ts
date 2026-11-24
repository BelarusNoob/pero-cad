/* OpenAIChatAdapter: живой LLM через OpenAI-совместимый /v1/chat/completions
 * (например, tokenrouter). Формат tools/function_call, доменные инструменты
 * furniture_* — единственный разрешённый канал действий (deny-by-default),
 * план принимается только через furniture_submit_plan / furniture_clarify.
 */

import type { Planner, PlannerInput } from '../../../apps/worker/src/orchestrator.js';
import type { TurnPlan } from '@bazis/domain';
import type { ToolBridge } from './adapter.js';
import { providerError } from './adapter.js';
import { buildPrompt } from './adapter.js';

export interface OpenAIChatOptions {
  baseUrl: string;
  apiKey: string;
  /** Провайдер: model задаётся явно. */
  modelId: string;
  toolBridge: ToolBridge;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
  maxTurns?: number;
}

interface OpenAIChoiceMessage {
  role?: string;
  content?: string | null;
  tool_calls?: { id: string; type?: string; function: { name: string; arguments: string } }[];
  finish_reason?: string;
}

export class OpenAIChatAdapter implements Planner {
  constructor(private opts: OpenAIChatOptions) {}

  private toolsSchema() {
    return this.opts.toolBridge.listTools().map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  async plan(input: PlannerInput): Promise<TurnPlan> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const deadline = Date.now() + (this.opts.deadlineMs ?? 180_000);
    const maxTurns = this.opts.maxTurns ?? 24;

    // Контекст проекта кладём в промпт СРАЗУ: на медленном шлюзе каждый
    // tool-запрос модели -- десятки секунд хода. furniture_context остаётся
    // в схеме на случай сбоя инъекции.
    let contextBlock = '';
    let cachedContext: unknown;
    try {
      const ctx = await this.opts.toolBridge.call(input.turnId, input.attempt, 'furniture_context', {});
      contextBlock =
        '\n\nТекущее состояние проекта (инструмент furniture_context вызывать НЕ нужно, данные уже здесь):\n' +
        JSON.stringify(ctx);
      cachedContext = ctx;
    } catch { /* контекст недоступен -- модель вызовет инструмент сама */ }

    // Диалог хода: system-инструкция, пользовательский запрос, затем
    // tool-вызовы/результаты. Сессия — на ход (как у OpenCode-адаптера).
    const messages: Record<string, unknown>[] = [
      {
        role: 'system',
        content:
          'Ты — проектировщик корпусной мебели в системе BAZIS AI. ' +
          'Тебе доступны ТОЛЬКО доменные инструменты furniture_*: ' +
          'furniture_context (текущий проект), furniture_catalog (материалы/кромки/направляющие/фасады), ' +
          'furniture_preview / furniture_validate (проверка плана до отправки), ' +
          'furniture_submit_plan (отправить план на сборку), furniture_clarify (уточнить вопрос). ' +
          'Других инструментов нет и вызывать их нельзя. ' +
          'Сначала узнай контекст (furniture_context), при необходимости каталог, ' +
          'проверь план через furniture_validate и отправь его через furniture_submit_plan. ' +
          'Если данных не хватает для однозначного решения — задай один короткий вопрос через furniture_clarify. ' +
          'Никаких текстовых ответов вне инструментов: итог хода — вызов submit_plan или clarify.' +
          contextBlock,
      },
      // История диалога предыдущих ходов: без неё модель переспрашивает
      // данные, которые пользователь уже сообщил.
      ...(input.history ?? []).map((h) => ({
        role: h.role === 'bot' ? 'assistant' : 'user',
        content: h.text,
      })),
      { role: 'user', content: input.userText },
    ];
    if (input.previousIssues?.length) {
      messages.push({
        role: 'user',
        content: 'Замечания к предыдущей версии плана, исправь их: ' + input.previousIssues.join('; '),
      });
    }

    const allowed = new Set(this.opts.toolBridge.listTools().map((t) => t.name));

    for (let turn = 0; turn < maxTurns; turn++) {
      if (Date.now() > deadline) {
        throw providerError('PROVIDER_TIMEOUT', 'дедлайн хода');
      }
      let res: Response;
      // Ретраи только на перегруз провайдера (5xx/429): живой шлюз
      // периодически отвечает «gateway overloaded». Остальные ошибки — сразу.
      let attempt = 0;
      const maxAttempts = 4;
      for (;;) {
        attempt++;
        try {
          res = await fetchImpl(this.opts.baseUrl + '/chat/completions', {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + this.opts.apiKey,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: this.opts.modelId,
              messages,
              tools: this.toolsSchema(),
            }),
            signal: AbortSignal.timeout(Math.max(5_000, deadline - Date.now())),
          });
        } catch (e) {
          if (attempt < maxAttempts && Date.now() < deadline - 2_000) {
            await new Promise((r) => setTimeout(r, 1000 * attempt));
            continue;
          }
          throw providerError('PROVIDER_UNAVAILABLE', (e as Error).message);
        }
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts && Date.now() < deadline - 2_000) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        break;
      }
      if (res.status === 401 || res.status === 403) {
        throw providerError('AUTH_FAILED', 'runtime ' + res.status);
      }
      if (!res.ok) {
        throw providerError('PROVIDER_UNAVAILABLE', 'runtime ' + res.status);
      }
      const body = await res.json() as {
        choices?: { message?: OpenAIChoiceMessage }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const msg = body.choices?.[0]?.message;
      if (!msg) throw providerError('PROVIDER_BAD_OUTPUT', 'нет choices[0].message');

      const calls = msg.tool_calls ?? [];
      // Доступны только наши доменные инструменты: чужие — отказ.
      for (const c of calls) {
        if (!allowed.has(c.function.name)) {
          throw providerError('CAPABILITY_UNSUPPORTED', 'инструмент ' + c.function.name + ' не разрешён');
        }
      }
      if (calls.length === 0) {
        // Модель ответила текстом без инструментов: это не план.
        const text = msg.content ?? '';
        const plan = this.parsePlan(text);
        if (plan) return plan;
        throw providerError('PROVIDER_BAD_OUTPUT', 'модель не вызвала мебельные инструменты');
      }
      messages.push(msg as never);
      let final = false;
      for (const c of calls) {
        let args: Record<string, unknown>;
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {
          throw providerError('PROVIDER_BAD_OUTPUT', 'аргументы инструмента не JSON: ' + c.function.name);
        }
        // Генерация — номер попытки: запоздалые tool-вызовы от предыдущей
        // генерации того же хода фильтруются мостом.
        const result = c.function.name === 'furniture_context' && cachedContext !== undefined
          ? cachedContext
          : await this.opts.toolBridge.call(input.turnId, input.attempt, c.function.name, args);
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result ?? {}) });
        // План принят инструментом — ход завершён: не тратим ещё один запрос
        // на «вежливое закрытие», остальное сделает оркестратор (обёртка
        // возьмёт настоящий план из контекста моста).
        if ((c.function.name === 'furniture_submit_plan' || c.function.name === 'furniture_clarify')
            && result && (result as { ok?: boolean }).ok) {
          final = true;
        }
      }
      if (final) {
        return { kind: 'answer', text: 'план принят инструментом ' + (calls[0]?.function.name ?? '') } as TurnPlan;
      }
      void body.usage;
    }
    throw providerError('PROVIDER_TIMEOUT', 'превышен лимит tool-циклов');
  }

  /** Фолбэк: план может прийти текстовым JSON-блоком (тот же контракт, что у OpenCode-адаптера). */
  private parsePlan(text: string): TurnPlan | null {
    const m = text.match(/```json\s*([\s\S]*?)```/) ?? text.match(/(\{[\s\S]*\})/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]) as TurnPlan;
    } catch {
      return null;
    }
  }
}

export { buildPrompt };
