import { describe, expect, it } from 'vitest';
import { goContextRejection } from '../src/go-context.js';

const window = 1_000_000;
const contextMessage = "This model's maximum context length is 1,000,000 tokens. However, you requested 1,051,072 tokens (920,000 in the messages, 131,072 in the completion).";

describe('Подтверждённое исчерпание окна контекста', () => {
  it.each(['context_length_exceeded', 'context_window_exceeded', 'input_too_long'])('распознаёт код %s', code => {
    expect(goContextRejection({ error: { code, prompt_tokens: 920_000 } }, window)).toEqual({ availableOutput: 80_000 });
    expect(goContextRejection({ error: { code, message: 'private payload; 12345' } }, window)).toEqual({});
  });

  it('вычитает достоверный вход из меньшего объявленного окна и возвращает ноль для полного окна', () => {
    expect(goContextRejection({ error: { type: 'context_window_exceeded', details: {
      max_context_length: 800_000, input_tokens: 750_000,
    } } }, window)).toEqual({ availableOutput: 50_000 });
    expect(goContextRejection({ code: 'input_too_long', context_window: 75_000,
      usage: { prompt_tokens: 75_001 } }, window)).toEqual({ availableOutput: 0 });
  });

  it('учитывает явно оставшиеся токены и границы известного окна', () => {
    expect(goContextRejection({ error: { code: 'context_length_exceeded', remaining_tokens: 10_240 } }, window))
      .toEqual({ availableOutput: 10_240 });
    expect(goContextRejection({ error: { code: 'context_window_exceeded', remaining_context_tokens: 70_000,
      context_window: 140_000 } }, 100_000)).toEqual({ availableOutput: 30_000 });
    expect(goContextRejection({ error: { code: 'context_window_exceeded', input_tokens: 95_000,
      remaining_context_tokens: 22_000 } }, 100_000)).toEqual({ availableOutput: 5000 });
  });

  it('разбирает точный формат OpenAI и не возвращает содержимое сообщения', () => {
    const rejection = goContextRejection({ error: { message: contextMessage + ' Internal token: qa-secret' } }, window);
    expect(rejection).toEqual({ availableOutput: 80_000 });
    expect(JSON.stringify(rejection)).not.toContain('qa-secret');
    expect(goContextRejection(contextMessage, 975_000)).toEqual({ availableOutput: 55_000 });
  });

  it('разбирает формат supports at most при фактическом превышении', () => {
    const budget = 'This model supports at most 800000 context tokens, but the request has 750000 input tokens';
    expect(goContextRejection(budget + ' and 131072 requested output tokens.', window)).toEqual({ availableOutput: 50_000 });
    expect(goContextRejection(budget + '.', window)).toBeUndefined();
    expect(goContextRejection({ error: { code: 'input_too_long', message: budget + '.' } }, window))
      .toEqual({ availableOutput: 50_000 });
  });

  it('оставляет противоречивые и произвольные счётчики без выведенного остатка', () => {
    expect(goContextRejection({ error: { code: 'context_length_exceeded', input_tokens: 10_000,
      prompt_tokens: 14_000, max_tokens: 4_000 } }, window)).toEqual({});
    expect(goContextRejection({ error: { code: 'context_window_exceeded', input_tokens: -1,
      prompt_tokens: 750.5, remaining_output_tokens: Number.MAX_SAFE_INTEGER + 1 } }, window)).toEqual({});
    expect(goContextRejection(contextMessage.replace('131,072', '4,000'), window)).toBeUndefined();
    expect(goContextRejection({ error: { message: 'Request too large. Limit 9000, requested 20000.' } }, window)).toBeUndefined();
  });

  it('исключает квоту, ошибки схемы и обычное завершение length', () => {
    expect(goContextRejection({ status: 429, error: { code: 'context_length_exceeded', message: contextMessage } }, window))
      .toBeUndefined();
    expect(goContextRejection({ error: { type: 'insufficient_quota', message: contextMessage } }, window)).toBeUndefined();
    expect(goContextRejection({ error: { code: 'invalid_json_schema', message: contextMessage, remaining_tokens: 9000 } }, window))
      .toBeUndefined();
    expect(goContextRejection({ error: { code: 'invalid_request_error', param: 'tools', prompt_tokens: 1000 } }, window)).toBeUndefined();
    expect(goContextRejection({ choices: [{ finish_reason: 'length', message: { content: contextMessage } }],
      usage: { prompt_tokens: 920_000, completion_tokens: 131_072 } }, window)).toBeUndefined();
    expect(goContextRejection(undefined, window)).toBeUndefined();
  });
});
