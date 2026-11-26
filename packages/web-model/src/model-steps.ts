import type { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ActivityReporter, WebStage } from './activity.js';
import { callModel, type ModelCall, type ProviderMessage } from './go.js';
import { isProviderError, isProviderOutputLimit } from './model-limit.js';
import { rememberReceiptValidator } from './provider-receipt.js';
import type { ValidatedStepCache } from './validated-step-cache.js';
import { observationCheckpoint } from './observation-checkpoint.js';

export function furnitureTool(name: string, description: string, schema: z.ZodTypeAny) {
  const { $schema: _, ...parameters } = zodToJsonSchema(schema, {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  });
  const tool = { type: 'function', function: { name, description, parameters } };
  rememberReceiptValidator(tool, value => schema.safeParse(value).success);
  return tool;
}

export type StepCall = (
  request: ModelCall,
  stage?: WebStage,
  recovery?: 'retry' | 'split',
) => Promise<ProviderMessage>;
export interface StepContext {
  session: string;
  deadline: number;
  call: StepCall;
  report?: ActivityReporter;
  cache?: ValidatedStepCache;
}

const retryInstructions: Partial<Record<WebStage, string>> = {
  reference:
    'Верни только требуемые факты по изображению и буквальные размеры. Для неизвестного используй пустой список или null по схеме.',
  detail:
    'Верни краткие измеримые наблюдения, которые видны на предоставленном участке. Не повторяй описание всей мебели.',
  review:
    'Верни короткий вердикт проверки. Укажи только существенные расхождения, без повторного построения мебели.',
};
export function createStepContext(
  modelId: string | undefined,
  session: string,
  deadline: number,
  report?: ActivityReporter,
): StepContext {
  let invocation = 0;
  const call: StepCall = async (request, stage = 'planning', recovery = 'retry') => {
    const send = async (req: ModelCall) => {
      const observation = observationCheckpoint(req, stage, modelId);
      const saved = observation?.restore();
      if (saved) {
        report?.({stage, title: 'Восстановил проверенные данные исходного изображения'});
        return saved;
      }
      const message = await callModel({
        ...req,
        modelId,
        stage,
        live: report ? { stage, key: 'model-' + ++invocation, report } : undefined,
      });
      await observation?.save(message);
      return message;
    };
    // No CAD mutation has happened until readStep accepts the complete reply.
    let reconnected = false;
    const invoke = async (req: ModelCall) => {
      try {
        return await send(req);
      } catch (error) {
        if (req.retryConnection === false || reconnected || deadline - Date.now() < 8000 || !isProviderError(error) ||
            (error.code !== 'PROVIDER_TIMEOUT' && error.code !== 'PROVIDER_UNAVAILABLE')) throw error;
        reconnected = true;
        report?.({stage, title:'Восстанавливаю соединение с моделью', detail:'Повторяю текущий шаг с теми же параметрами.'});
        return send(req);
      }
    };
    try {
      return await invoke(request);
    } catch (error) {
      if (!isProviderOutputLimit(error)) throw error;
      console.info('cad-output-limit', {
        session,
        stage,
        requested: error.limit.requestedOutputTokens,
        reported: error.limit.reportedOutputTokens,
        toolCalls: error.limit.toolCalls,
        completeTools: error.limit.completeJsonToolCalls,
      });
      if (recovery === 'split' || deadline - Date.now() < 8000) throw error;
      const names = request.tools.map((t) => (t as { function: { name: string } }).function.name);
      const chosen =
        request.forceTool ??
        (names.length === 1
          ? names[0]
          : error.limit.toolNames.length === 1
            ? error.limit.toolNames[0]
            : undefined);
      report?.({
        stage,
        title: 'Упрощаю текущий шаг после ограничения длины',
        detail: 'Повторяю только незавершённую операцию.',
      });
      const instruction =
        retryInstructions[stage] ??
        'Верни один короткий вызов инструмента. Укажи только данные, которые нужны текущему этапу. Геометрию отдельных деталей рассчитывает CAD.';
      return invoke({
        ...request,
        forceTool: chosen,
        messages: [...request.messages, { role: 'user', content: instruction }],
      });
    }
  };
  return { session, deadline, report, call };
}

/** Only complete answers to the requested single tool can enter a build. */
export function readStep<T extends z.ZodTypeAny>(
  message: ProviderMessage,
  name: string,
  schema: T,
): z.infer<T> {
  const calls = message.tool_calls ?? [];
  if (calls.length !== 1 || calls[0].function.name !== name)
    throw Error('Ожидался один структурированный результат для ' + name + '.');
  return schema.parse(JSON.parse(calls[0].function.arguments));
}
