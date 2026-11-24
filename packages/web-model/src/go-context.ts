import { hasRateLimitCode, tokenCount } from './model-limit.js';

type Wire = Record<string, unknown>;
type Diagnostic = { window: number; input: number; exceeds: boolean };

const contextCode = /^(?:context_length_exceeded|context_window_exceeded|input_too_long)$/i;
const schemaCode = /(?:^|[_-])(?:schema|response[_-]format)(?:[_-]|$)/i;
const count = '(\\d{1,3}(?:,\\d{3})+|\\d+)';
const maximumMessage = new RegExp(
  `^(?:(?:this|the) model['’]s )?maximum context length is ${count} tokens[.,]?\\s+however,?\\s+you requested ${count} tokens\\s*\\(${count} in (?:the )?messages,\\s*${count} in (?:the )?completion\\)`,
  'i',
);
const supportsMessage = new RegExp(
  `^(?:(?:this|the) model )?supports at most ${count} context tokens[.,;:]?\\s+(?:(?:however,?|but)\\s+)?(?:(?:your|the|this) )?request has ${count} input tokens(?: and ${count} (?:requested )?(?:output|completion) tokens)?\\b`,
  'i',
);

function record(value: unknown): Wire | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Wire;
}

function parseDiagnostic(text: unknown): Diagnostic | undefined {
  if (typeof text !== 'string') return;
  const parse = (value: string | undefined) => value === undefined ? undefined : tokenCount(Number(value.replaceAll(',', '')));
  const maximum = maximumMessage.exec(text.trim());
  if (maximum) {
    const [window, total, input, output] = maximum.slice(1).map(parse);
    if (window && total !== undefined && input !== undefined && output !== undefined && total - input === output)
      return { window, input, exceeds: total > window };
  }
  const supports = supportsMessage.exec(text.trim());
  if (supports) {
    const [window, input, output] = supports.slice(1).map(parse);
    if (window && input !== undefined && (supports[3] === undefined || output !== undefined))
      return { window, input, exceeds: input > window - (output ?? 0) };
  }
}

function counters(records: readonly Wire[], fields: readonly string[]): number[] {
  return records.flatMap(wire => fields.flatMap(field => {
    const value = tokenCount(wire[field]);
    return value === undefined ? [] : [value];
  }));
}

/** Distinguishes a context rejection from any request or completion output limit. */
export function goContextRejection(payload: unknown, contextWindow: number): { availableOutput?: number } | undefined {
  const outer = record(payload);
  const error = record(outer?.error);
  const envelope = [outer, error].filter((wire): wire is Wire => wire !== undefined);
  if (envelope.some(wire => hasRateLimitCode(wire) || wire.finish_reason === 'length')) return undefined;
  const codes = envelope.flatMap(wire => [wire.code, wire.type]);
  if (codes.some(code => typeof code === 'string' && schemaCode.test(code))) return undefined;
  const explicitCode = [payload, outer?.error, ...codes]
    .some(code => typeof code === 'string' && contextCode.test(code));
  const diagnostics = [payload, outer?.error, outer?.message, error?.message]
    .map(parseDiagnostic).filter((value): value is Diagnostic => value !== undefined);
  if (!explicitCode && !diagnostics.some(value => value.exceeds)) return undefined;

  const configuredWindow = tokenCount(contextWindow);
  if (!configuredWindow) return {};
  const records = envelope.flatMap(wire => [wire, record(wire.details), record(wire.usage)])
    .filter((wire): wire is Wire => wire !== undefined);
  const serverWindow = Math.min(...diagnostics.map(value => value.window), ...counters(records, [
    'context_window', 'contextWindow', 'context_window_size', 'max_context_length', 'maxContextLength',
    'max_context_tokens', 'maxContextTokens',
  ]).filter(value => value > 0));
  const window = Math.min(configuredWindow, serverWindow);
  const inputs = new Set([...diagnostics.map(value => value.input), ...counters(records, [
    'input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens',
  ])]);
  const [input] = inputs;
  const byInput = inputs.size === 1 ? Math.max(0, window - input) : undefined;
  const remaining = counters(records, [
    'available_output_tokens', 'remaining_context_tokens', 'remaining_output_tokens', 'remaining_tokens', 'remainingTokens',
  ]);
  const tighterWindow = Number.isFinite(serverWindow) ? serverWindow - window : 0;
  const byRemaining = remaining.length ? Math.max(0, Math.min(...remaining) - tighterWindow) : undefined;
  if (byInput === undefined && byRemaining === undefined) return {};
  return { availableOutput: Math.min(window, byInput ?? window, byRemaining ?? window) };
}
