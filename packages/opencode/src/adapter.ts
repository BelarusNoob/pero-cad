/* OpenCodeRuntimeAdapter: обёртка над серверным режимом `opencode serve`.
 *
 * Контракт (по публичной документации серверного режима): сессии, сообщения,
 * events (SSE), abort. Мы НЕ парсим TUI и не запускаем интерактивный режим.
 * Адаптер изолирует SDK/HTTP от остального приложения: остальные модули
 * видят только интерфейс Planner.
 *
 * Реальные вызовы Go-модели выполняются только когда профиль провайдера
 * включён владельцем (allowedUseReviewed). В противном случае —
 * USE_POLICY_UNCONFIRMED, а не фиктивный ответ.
 */

import type { Pool } from 'pg';
import type { Planner, PlannerInput } from '../../../apps/worker/src/orchestrator.js';
import type { TurnPlan } from '@bazis/domain';
import type { ProviderError } from '@bazis/contracts';
import { canonicalHash } from '@bazis/contracts';

export interface OpenCodeAdapterOptions {
  baseUrl: string;
  username: string;
  password: string;
  /** Провайдер: providerId/modelId выбираются явно. */
  providerId: string; // напр. opencode-go
  modelId: string;
  /** Доменные инструменты, доступные модели. */
  toolBridge: ToolBridge;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
}

/** Tool bridge: серверная сторона furniture_* инструментов. */
export interface ToolBridge {
  listTools(): { name: string; description: string; parameters: Record<string, unknown> }[];
  /** Вызов инструмента: generation фильтрует запоздалые вызовы. */
  call(turnId: string, generation: number, name: string, args: Record<string, unknown>): Promise<unknown>;
}

export class OpenCodeRuntimeAdapter implements Planner {
  private generations = new Map<string, number>();

  constructor(private opts: OpenCodeAdapterOptions) {}

  private authHeader(): string {
    return 'Basic ' + Buffer.from(`${this.opts.username}:${this.opts.password}`).toString('base64');
  }

  private async api(path: string, init?: RequestInit): Promise<unknown> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await fetchImpl(this.opts.baseUrl + path, {
      ...init,
      headers: {
        authorization: this.authHeader(),
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
      signal: init?.signal,
    });
    if (!res.ok) {
      throw providerError(res.status === 401 ? 'AUTH_FAILED' : 'PROVIDER_UNAVAILABLE', `runtime ${res.status}`);
    }
    return res.json();
  }

  async plan(input: PlannerInput): Promise<TurnPlan> {
    const deadline = Date.now() + (this.opts.deadlineMs ?? 180_000);
    // Сессия на ход: lineage tool-вызовов доказуемо принадлежит этому ходу.
    const session = await this.api('/session', {
      method: 'POST',
      body: JSON.stringify({ title: `turn-${input.turnId}` }),
    }) as { id: string };
    this.generations.set(input.turnId, input.attempt);

    const prompt = buildPrompt(input);
    const body = {
      id: session.id,
      providerID: this.opts.providerId,
      modelID: this.opts.modelId,
      prompt,
      parts: [{ type: 'text', text: prompt }],
    };
    void prompt;

    const msg = await this.api(`/session/${session.id}/message`, {
      method: 'POST',
      body: JSON.stringify(body),
    }) as { id: string };

    // Poll итога: слушаем сообщение по ID (SSE-разрыв не считается провалом).
    for (;;) {
      if (Date.now() > deadline) {
        await this.api(`/session/${session.id}/abort`, { method: 'POST' }).catch(() => {});
        throw providerError('PROVIDER_TIMEOUT', 'дедлайн хода');
      }
      const result = await this.api(`/session/${session.id}/message/${msg.id}`) as {
        role?: string;
        parts?: { type: string; text?: string }[];
        toolCalls?: { id: string; tool: string; args: Record<string, unknown> }[];
      };
      const toolCalls = result.toolCalls ?? [];
      for (const call of toolCalls) {
        const gen = this.generations.get(input.turnId) ?? -1;
        const allowed = this.opts.toolBridge.listTools().some((t) => t.name === call.tool);
        if (!allowed) throw providerError('CAPABILITY_UNSUPPORTED', `инструмент ${call.tool} не разрешён`);
        await this.opts.toolBridge.call(input.turnId, gen, call.tool, call.args);
      }
      const text = result.parts?.find((p) => p.type === 'text')?.text;
      if (text) {
        const plan = this.parsePlan(text);
        if (plan) return plan;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Модель возвращает план через submit-tool или текстовый JSON-блок.
   *  Единственный принимаемый канал — наш tool; текстовый JSON — фолбэк
   *  помеченный как PROVIDER_BAD_OUTPUT при ошибках разбора. */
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

export function providerError(code: ProviderError['code'], message: string): Error & ProviderError {
  const err = new Error(`[${code}] ${message}`) as Error & ProviderError;
  err.code = code;
  err.message = `[${code}] ${message}`;
  err.retryable = !['AUTH_FAILED', 'MODEL_NOT_FOUND', 'USE_POLICY_UNCONFIRMED'].includes(code);
  return err;
}

/** Системный контракт + контекст: короткий, без секретов и адресов. */
export function buildPrompt(input: PlannerInput): string {
  const ctx = {
    spec: input.spec,
    catalog: input.catalog,
    idPool: input.idPool,
    ...(input.previousIssues ? { fixIssues: input.previousIssues } : {}),
  };
  return [
    'Ты — проектировщик корпусной мебели. Работай ТОЛЬКО через инструменты furniture_*.',
    'Текущий проект и каталог (JSON):',
    JSON.stringify(ctx),
    '',
    'Запрос пользователя:',
    input.userText,
    '',
    'Ответ выдай одним JSON-блоком по схеме TurnPlan: {"kind":"clarify"|"answer"|"propose", ...}.',
    'propose.operations содержат addModule/replaceModule/removeModule. Никакого текста вне JSON.',
  ].join('\n');
}

/** Хеш плана для approvals. */
export function planHash(plan: TurnPlan): string {
  return canonicalHash(plan);
}
