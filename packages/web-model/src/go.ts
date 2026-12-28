import { readFileSync } from 'node:fs';
import { modelError } from './spec.js';
import { DEFAULT_WEB_MODEL, goModelLimits, cadModelLimits } from './model-catalog.js';
import type { CadProfile } from './cad-profile.js';
import { withEngineeringInstructions } from './furniture-engineering.js';
import { createInferenceWatchdog, inferenceCancelled } from './inference-watchdog.js';
import { goContextRejection } from './go-context.js';
import { callFreeModel } from './free-agent.js';
import {
  progressContracts,
  publicNoteInstruction,
  PublicModelProgress,
  type LiveModelCall,
} from './public-progress.js';
import { checkGoFinish, readGoStream } from './provider-stream.js';
import { parseProviderJson } from './provider-json.js';
import {
  hasRateLimitCode,
  isProviderError,
  modelOutputLimit,
  providerRequestTooLarge,
  readProviderRejection,
  type OutputLimitContext,
} from './model-limit.js';
import type { WebStage } from './activity.js';
import { beginProviderReceipt, commandMatchesReceiptSchema, describeObservationRejection, markObservationRejection,
  readProviderUsage, receiptOperation, type ProviderReceiptAttempt, type ProviderUsage,
  type ReceiptValidation } from './provider-receipt.js';

export type ProviderMessage = {
  role: 'assistant';
  content?: string | null;
  tool_calls?: {
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }[];
};
export type ReceiveProviderMessage = (message: ProviderMessage, validate: boolean) => {
  message: ProviderMessage;
  validation: ReceiptValidation;
  operation?: string;
};
export interface ModelCall {
  messages: unknown[];
  tools: unknown[];
  session: string;
  deadline: number;
  signal?: AbortSignal;
  modelId?: string;
  goProfile?: CadProfile;
  onModelActivity?: () => void;
  stage?: WebStage;
  forceTool?: string;
  /** Validate a plain assistant JSON result as an identified operation before writing its receipt. */
  outputValidator?: { operation: string; validate: (message: ProviderMessage) => boolean };
  /** Optional provider-side structure for a locally validated JSON observation. Geometric validation still runs on every answer. */
  responseFormat?: { type: 'json_schema'; json_schema: { name: string; strict: true; schema: Record<string, unknown> } };
  /** Validate a forced tool using the same normalized domain schema consumed by the CAD step. */
  validateToolResult?: (message:ProviderMessage)=>boolean;
  jsonObject?: boolean;
  /** A caller that can retry with a smaller representation handles this disconnect itself. */
  retryConnection?: boolean;
  /** Повторный вызов для свободных моделей. В конструкторе действует выбранный профиль. */
  recovery?: { reasoningEffort: 'high' | 'low' };
  /** Observation stage metadata for measured evidence and targeted re-reads. */
  visualRead?: 'measured' | 'review';
  live?: LiveModelCall;
}
function apiKey() {
  if (process.env.OPENCODE_GO_API_KEY?.trim()) return process.env.OPENCODE_GO_API_KEY.trim();
  try {
    const file = readFileSync(new URL('../../../.env.local', import.meta.url), 'utf8');
    const key = file.match(/^OPENCODE_GO_API_KEY=([^\r\n]+)$/m)?.[1]?.trim();
    if (key) return key;
  } catch {
    /* Compose supplies the secret directly. */
  }
  throw modelError('NEEDS_CONFIGURATION', 'Для проектирования нужен серверный ключ OpenCode Go.');
}
export async function callModel(input: ModelCall): Promise<ProviderMessage> {
  if (input.signal?.aborted) throw inferenceCancelled();
  const id = input.modelId ?? DEFAULT_WEB_MODEL;
  const toolName = (tool: unknown) =>
    (tool as { function?: { name?: string } } | null)?.function?.name;
  const tools =
    input.forceTool === undefined
      ? input.tools
      : input.tools.filter((tool) => toolName(tool) === input.forceTool);
  if (input.forceTool !== undefined && (!input.forceTool || tools.length !== 1))
    throw modelError('MODEL_INVALID', 'Выбранный для вызова инструмент отсутствует в запросе.');
  if (input.outputValidator && (tools.length || !receiptOperation(input.outputValidator.operation)))
    throw modelError('MODEL_INVALID', 'Проверка JSON-результата должна иметь собственное имя операции без инструментов.');
  if (input.validateToolResult && !input.forceTool)
    throw modelError('MODEL_INVALID','Для проверки ответа инструмента требуется его однозначное назначение.');
  if (
    id !== DEFAULT_WEB_MODEL && input.recovery &&
    input.recovery.reasoningEffort !== 'high' &&
    input.recovery.reasoningEffort !== 'low'
  )
    throw modelError('MODEL_INVALID', 'Некорректная глубина для повторного вызова.');
  const names = tools.map(toolName).filter((name): name is string => typeof name === 'string');
  const progress = input.live ? new PublicModelProgress(input.live, new Set(names)) : undefined;
  const direct = !!input.goProfile || id === DEFAULT_WEB_MODEL;
  const messages = direct ? withEngineeringInstructions(input) : input.messages;
  const call: ModelCall = {
    ...input,
    stage: input.stage ?? input.live?.stage,
    tools: progress ? progressContracts(tools) : tools,
    messages: progress && tools.length
      ? messages.map((m, i) =>
          i === 0 && (m as { role?: string }).role === 'system'
            ? {
                ...(m as object),
                content: (m as { content: string }).content + '\n' + publicNoteInstruction,
              }
            : m,
        )
      : messages,
  };
  const receive: ReceiveProviderMessage = (raw, validate) => {
    if (raw.tool_calls != null && (!Array.isArray(raw.tool_calls) || raw.tool_calls.some(c =>
      !c || typeof c.function?.name !== 'string' || typeof c.function.arguments !== 'string')))
      throw modelError('PROVIDER_ERROR', 'Провайдер вернул некорректный формат команды.');
    if (input.forceTool && (raw.tool_calls?.length !== 1 || raw.tool_calls[0].function.name !== input.forceTool)) {
      const error = modelError('MODEL_INVALID', 'Модель не вернула единственный вызов выбранного инструмента.');
      throw input.validateToolResult ? markObservationRejection(error, { rejectionKind: 'invalid-observation' }, input.forceTool) : error;
    }
    const content = typeof raw.content === 'string' ? raw.content : null;
    if (!content?.trim() && !raw.tool_calls?.length)
      throw modelError('PROVIDER_ERROR', 'Провайдер вернул пустой ответ.');
    // Keep only the fields the CAD planner actually consumes, including on repair turns.
    const message: ProviderMessage = {
      role: 'assistant', content,
      tool_calls: raw.tool_calls?.map(c => ({ id: c.id, type: c.type, function: {
        name: c.function.name,
        arguments: progress ? progress.cleanArguments(c.function.name, c.function.arguments) : c.function.arguments,
      } })),
    };
    const commands = message.tool_calls ?? [];
    const rejectedObservation=(operation:string,cause?:unknown)=>{
      const subject=/drawer_bank/u.test(operation)?'границы и ход ящиков':/profiled_front/u.test(operation)?'профиль и расположение фасадов':
        /open_shel|shelving/u.test(operation)?'расположение полок и стоек':/kitchen/u.test(operation)?'расположение кухонных секций':
        /dimension/u.test(operation)?'размеры и ориентир масштаба':'принадлежность или положение деталей';
      return markObservationRejection(modelError('MODEL_INVALID','Не удалось подтвердить '+subject+' по приложенным изображениям.'),
        describeObservationRejection(cause), operation);
    };
    if(input.validateToolResult && input.forceTool){
      let accepted=false;
      try{accepted=input.validateToolResult(message);}catch(cause){throw rejectedObservation(input.forceTool,cause);}
      if(!accepted)throw rejectedObservation(input.forceTool);
      return {message,validation:'command-validated',operation:input.forceTool};
    }
    if (input.outputValidator) {
      let valid = false;
      try { valid = !commands.length && input.outputValidator.validate(message) === true; }
      catch(cause){throw rejectedObservation(input.outputValidator.operation,cause);}
      if (!valid) {
        if (input.jsonObject && !commands.length) {
          try { parseProviderJson(message.content); }
          catch (cause) { throw rejectedObservation(input.outputValidator.operation, cause); }
        }
        throw rejectedObservation(input.outputValidator.operation);
      }
      return { message, validation: 'command-validated', operation: input.outputValidator.operation };
    }
    const validated = validate && commands.length > 0 && commands.every(c =>
      commandMatchesReceiptSchema(tools.find(tool => toolName(tool) === c.function.name), c.function.arguments));
    return { message, validation: validated ? 'command-validated' : 'response-completed',
      ...(validated && commands.length === 1 && { operation: commands[0].function.name }) };
  };
  return direct ? callGo(call, names, receive, progress) : callFreeModel(call, id, progress, receive);
}
function explicitlyUnsupportedFormat(rejection: unknown): boolean {
  if (!rejection || typeof rejection !== 'object' && typeof rejection !== 'string') return false;
  const record: Record<string, unknown> = typeof rejection === 'string' ? { message: rejection } : rejection as Record<string, unknown>;
  const details = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : record;
  const message = typeof details.message === 'string' ? details.message : '';
  const format = typeof details.param === 'string' && /^(?:response_format|json_schema)(?:\.|\[|$)/u.test(details.param) ||
    /\b(?:response_format|json_schema|json schema)\b/iu.test(message);
  const code = typeof details.code === 'string' ? details.code.toLowerCase() : '';
  return format && (['unsupported_parameter','unsupported_value','unsupported_response_format','unknown_parameter'].includes(code) ||
    /not supported|unsupported|does not support|unrecognized (?:field|parameter)|unknown (?:field|parameter)|not permitted|not allowed/iu.test(message));
}

/** Общий запрос Go. Получение ключа, квоты и разрешение повторов остаются у вызывающего кода. */
export function prepareGoRequest(
  { messages, tools, session, forceTool }: Pick<ModelCall, 'messages' | 'tools' | 'session' | 'forceTool'>,
  profile: CadProfile,
  outputTokens: number,
  replyFormat?: ModelCall['responseFormat'] | { type: 'json_object' },
) {
  const body = JSON.stringify({
    model: profile.model, reasoning_effort: profile.effort, max_tokens: outputTokens, messages, tools,
    ...(replyFormat && { response_format: replyFormat }),
    tool_choice: forceTool ? { type: 'function', function: { name: forceTool } } : 'auto', stream: true,
    stream_options: { include_usage: true },
  });
  return {
    body,
    send: (key: string, signal: AbortSignal) =>
      fetch('https://opencode.ai/inference/go/openai/v1/chat/completions', {
        method: 'POST', redirect: 'error', body, signal,
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json',
          'user-agent': 'pero-cad-local/0.2',
          'x-opencode-session': session,
        },
      }),
  };
}

async function callGo(
  request: ModelCall,
  allowedTools: string[],
  receive: ReceiveProviderMessage,
  progress?: PublicModelProgress,
): Promise<ProviderMessage> {
  const { tools, deadline, stage, jsonObject }=request;
  const key = apiKey();
  const effort = request.goProfile?.effort ?? 'max';
  const capacity = request.goProfile ? await cadModelLimits(request.goProfile.model) : goModelLimits();
  if (!capacity) throw modelError('PROVIDER_UNAVAILABLE','Для этой модели нет подтверждённых лимитов в каталоге OpenCode Go.');
  if (request.signal?.aborted) throw inferenceCancelled();
  const watch = createInferenceWatchdog(deadline, request.signal);
  let outputTokens = capacity.output;
  let replyFormat = jsonObject && !tools.length ? request.responseFormat ?? { type: 'json_object' as const } : undefined;
  let attempt: ProviderReceiptAttempt | undefined;
  let usage: ProviderUsage | undefined;
  const saveUsage = (next: ProviderUsage) => { usage = { ...usage, ...next }; };
  const modelId = request.goProfile?.model ?? 'glm-5.3-flash';
  const checkModel = (reported: unknown) => {
    if (reported != null && reported !== modelId && reported !== 'opencode-go/' + modelId)
      throw modelError('PROVIDER_MODEL_MISMATCH', 'OpenCode Go указал другую модель в ответе.');
  };
  const takeAttempt = () => {
    const selected = attempt;
    attempt = undefined;
    return selected;
  };
  async function accept(raw: ProviderMessage) {
    watch.throwIfCancelled();
    const result = receive(raw, !!attempt);
    await takeAttempt()?.complete(result.validation, { operation: result.operation, usage });
    watch.throwIfCancelled();
    return result.message;
  }
  try {
    for (;;) {
      const prepared = prepareGoRequest(request, { model: modelId, effort }, outputTokens, replyFormat);
      watch.signal.throwIfAborted();
      usage = undefined;
      attempt = await beginProviderReceipt('opencode-go', modelId, stage, effort);
      watch.throwIfCancelled();
      const res = await prepared.send(key, watch.signal);
      watch.throwIfCancelled();
      if (!res.ok) {
        const readRejection = [400, 413, 422].includes(res.status);
        if (!readRejection) attempt?.transportEnded();
        if ([401, 403].includes(res.status))
          throw modelError(
            'PROVIDER_AUTH',
            'OpenCode Go отклонил серверный ключ или доступ к модели.',
          );
        if (res.status === 429)
          throw modelError('PROVIDER_RATE_LIMIT', 'Достигнут лимит OpenCode Go.');
        if ([408, 504].includes(res.status))
          throw modelError('PROVIDER_TIMEOUT', 'Время ответа OpenCode Go истекло.');
        if (res.status === 502 || res.status === 503)
          throw modelError('PROVIDER_UNAVAILABLE', 'OpenCode Go временно недоступен.');
        if (readRejection) {
          const rejection = await readProviderRejection(res, attempt?.transportEnded);
          watch.throwIfCancelled();
          const error = rejection && typeof rejection === 'object' && 'error' in rejection ? rejection.error : undefined;
          if (hasRateLimitCode(error) || hasRateLimitCode(rejection))
            throw modelError('PROVIDER_RATE_LIMIT', 'Достигнут лимит OpenCode Go.');
          if (providerRequestTooLarge(res.status, rejection))
            throw modelError('PROVIDER_CONTEXT_LIMIT', 'OpenCode Go отклонил размер запроса или число изображений.');
          const context = goContextRejection(rejection, capacity.context);
          if (context) {
            const reachedLimit = modelError('PROVIDER_CONTEXT_LIMIT', 'Достигнут предел контекста OpenCode Go для этого запроса.');
            const available = context.availableOutput;
            // Retry once when the provider's exact input count leaves less than the model's maximum output.
            if (
              outputTokens === capacity.output &&
              available !== undefined &&
              available > 0 &&
              available < outputTokens
            ) {
              await takeAttempt()?.fail(reachedLimit);
              outputTokens = available;
              continue;
            }
            throw reachedLimit;
          }
          if (replyFormat?.type === 'json_schema' && [400,422].includes(res.status) && explicitlyUnsupportedFormat(rejection)) {
            await takeAttempt()?.fail(modelError('PROVIDER_ERROR', 'OpenCode Go отклонил выбранный формат структурированного ответа.'));
            replyFormat = { type: 'json_object' };
            continue;
          }
        }
        throw modelError('PROVIDER_ERROR', 'OpenCode Go вернул HTTP ' + res.status + '.');
      }
      const limit: OutputLimitContext = {
        stage,
        requestedOutputTokens: outputTokens,
        allowedTools,
      };
      if (res.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
        if (!res.body) throw modelError('PROVIDER_ERROR', 'OpenCode Go вернул пустой поток.');
        return await accept(await readGoStream(res.body, progress, limit, () => {
          watch.touch();
          request.onModelActivity?.();
        }, checkModel, saveUsage, attempt?.transportEnded));
      }
      const json = await res.text();
      attempt?.transportEnded();
      const payload: {
        model?: unknown;
        error?: unknown;
        choices?: { message?: ProviderMessage; finish_reason?: string }[];
        usage?: unknown;
      } = JSON.parse(json);
      usage = readProviderUsage(payload?.usage);
      if (hasRateLimitCode(payload?.error))
        throw modelError('PROVIDER_RATE_LIMIT', 'Достигнут лимит OpenCode Go.');
      checkModel(payload?.model);
      const choice = payload?.choices?.[0];
      if (choice?.finish_reason === 'length')
        throw modelOutputLimit(limit, choice.message, usage?.completionTokens);
      checkGoFinish(choice?.finish_reason);
      if (!choice?.message) throw modelError('PROVIDER_ERROR', 'OpenCode Go не вернул сообщение.');
      return await accept(choice.message);
    }
  } catch (error) {
    attempt?.transportEnded();
    const failure = watch.abortedByCaller ? inferenceCancelled()
      : error instanceof Error && 'code' in error && error.code === 'RECEIPT_UNAVAILABLE' ? error
      : watch.signal.aborted ? modelError('PROVIDER_TIMEOUT', 'Истекло время ожидания данных от OpenCode Go.')
      : isProviderError(error) ? error
      : error instanceof SyntaxError ? modelError('PROVIDER_ERROR', 'Не удалось прочитать ответ OpenCode Go.')
      : modelError('PROVIDER_UNAVAILABLE', 'Соединение с OpenCode Go прервалось до получения результата.');
    await takeAttempt()?.fail(failure, usage);
    throw failure;
  } finally {
    watch.close();
  }
}
