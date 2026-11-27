import { z } from 'zod';
import type { ModelCall, ProviderMessage } from './go.js';
import { parseProviderJson } from './provider-json.js';
import { commandMatchesReceiptSchema } from './provider-receipt.js';
import { checkpointKey, hasTurnCheckpoints, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

const observation = z.record(z.unknown());
const requestBindings = new WeakMap<ModelCall, string>();

/** Some compact observations use trusted inputs that do not travel in the provider request. */
export function bindObservationCheckpoint(request: ModelCall, sourceIdentity: string) {
  requestBindings.set(request, sourceIdentity);
}

/** Only the validated domain object survives a process restart. Transport and model reasoning stay ephemeral. */
export function observationCheckpoint(request: ModelCall, stage: string, modelId?: string) {
  const operation = request.outputValidator?.operation ?? request.forceTool;
  if (!hasTurnCheckpoints() || !operation || (stage !== 'reference' && stage !== 'detail')) return;
  const tool = request.tools.find(item => (item as {function?: {name?: string}})?.function?.name === operation);
  const binding = requestBindings.get(request);
  const key = checkpointKey(operation, stage, modelId, request.messages, request.tools, !!request.outputValidator,
    ...(binding !== undefined ? [binding] : []));

  function message(value: unknown): ProviderMessage {
    const encoded = JSON.stringify(value);
    return request.outputValidator ? {role: 'assistant', content: encoded} : {
      role: 'assistant', tool_calls: [{id: 'restored-observation', type: 'function', function: {name: operation!, arguments: encoded}}],
    };
  }
  function valid(answer: ProviderMessage) {
    try {
      if (request.outputValidator) return request.outputValidator.validate(answer);
      if (request.validateToolResult) return request.validateToolResult(answer);
      const command = answer.tool_calls?.[0];
      return answer.tool_calls?.length === 1 && !!command && command.function.name === operation &&
        commandMatchesReceiptSchema(tool, command.function.arguments);
    } catch { return false; }
  }
  return {
    restore() {
      const value = readTurnCheckpoint(key, observation);
      if (!value) return;
      const answer = message(value);
      if (valid(answer)) return answer;
    },
    async save(answer: ProviderMessage) {
      if (!valid(answer)) return;
      const content = request.outputValidator ? answer.content : answer.tool_calls?.[0]?.function.arguments;
      if (!content) return;
      let value: unknown;
      try { value = request.outputValidator ? parseProviderJson(content) : JSON.parse(content); } catch { return; }
      if (observation.safeParse(value).success) await saveTurnCheckpoint(key, value);
    },
  };
}
