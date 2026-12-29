import { describe, expect, it } from 'vitest';
import {
  price, readUsage, validateTariff, validateUsage, type Tariff, type Usage,
} from '../../studio/usage/pricing.js';

// Условные ставки из расчётного примера в разделе 7 техплана.
const tariff: Tariff = {
  version: 'example-v1', currency: 'USD', rates: { input: '5', cached: '1', output: '20' },
};
const usage: Usage = { input: 10_000, cached: 2_000, cacheWrite: null, output: 1_000, reasoning: 800 };

describe('Счётчики одной попытки', () => {
  it('приводит Responses, Chat Completions и DeepSeek к одинаковому расходу', () => {
    const responses = {
      input_tokens: 10_000, input_tokens_details: { cached_tokens: 2_000 },
      output_tokens: 1_000, output_tokens_details: { reasoning_tokens: 800 }, total_tokens: 11_000,
    };
    const chat = {
      prompt_tokens: 10_000, completion_tokens: 1_000, completion_tokens_details: { reasoning_tokens: 800 },
    };
    expect(readUsage('responses', responses)).toStrictEqual(usage);
    expect(readUsage('chat', { ...chat, prompt_tokens_details: { cached_tokens: 2_000 } })).toStrictEqual(usage);
    expect(readUsage('chat', {
      ...chat, prompt_cache_hit_tokens: 2_000, prompt_cache_miss_tokens: 8_000,
    })).toStrictEqual(usage);
    expect(readUsage('chat', { ...chat, prompt_cache_hit_tokens: 2_000 })).toStrictEqual(usage);
    expect(readUsage('chat', { ...chat, prompt_cache_miss_tokens: 8_000 })).toStrictEqual(usage);
    expect(readUsage('chat', responses)).toBeNull();
  });

  it('отличает пропуск от нуля и сохраняет только счётчики', () => {
    expect(readUsage('chat', {
      prompt_tokens: 10, completion_tokens: 0, prompt_tokens_details: null, extra: 'не сохранять',
    })).toStrictEqual({ input: 10, cached: null, cacheWrite: null, output: 0, reasoning: null });
    expect(readUsage('responses', {
      input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 0 },
    })).toStrictEqual({ input: 10, cached: 0, cacheWrite: 3, output: 0, reasoning: 0 });
  });

  it('восстанавливает вход из двух непересекающихся категорий DeepSeek', () => {
    const raw = { completion_tokens: 1, prompt_cache_hit_tokens: 4 };
    expect(readUsage('chat', raw)).toBeNull();
    expect(readUsage('chat', { ...raw, prompt_cache_miss_tokens: 6 }))
      .toStrictEqual({ input: 10, cached: 4, cacheWrite: null, output: 1, reasoning: null });
    expect(readUsage('chat', { ...raw, prompt_cache_miss_tokens: Number.MAX_SAFE_INTEGER })).toBeNull();
  });

  it('отвергает неполные и противоречивые данные поставщика', () => {
    const chat = { prompt_tokens: 10, completion_tokens: 1 };
    for (const raw of [
      null, undefined, {}, { prompt_tokens: 2 }, { completion_tokens: 1 }, { ...chat, prompt_tokens: '10' },
      { ...chat, prompt_cache_hit_tokens: 9, prompt_cache_miss_tokens: 3 },
      { ...chat, prompt_cache_hit_tokens: 1, prompt_tokens_details: { cached_tokens: 2 } },
      { ...chat, completion_tokens_details: { reasoning_tokens: 2 } },
      { ...chat, total_tokens: 10 }, { ...chat, prompt_cache_miss_tokens: -1 },
    ]) expect(readUsage('chat', raw)).toBeNull();
    expect(readUsage('responses', { input_tokens: 1, output_tokens: 0, input_tokens_details: {
      cached_tokens: 1, cache_write_tokens: 1,
    } })).toBeNull();
  });

  it('проверяет нормализованные счётчики при чтении журнала', () => {
    expect(() => validateUsage(usage)).not.toThrow();
    for (const patch of [
      { input: 1.5 }, { output: -1 }, { cached: -1 }, { cacheWrite: 8_001 }, { reasoning: 1_001 },
      { output: Number.NaN }, { input: Number.MAX_SAFE_INTEGER + 1 }, { input: Infinity },
      { reasoning: undefined }, { extra: 'не сохранять' },
    ]) expect(() => validateUsage({ ...usage, ...patch } as Usage)).toThrow();
  });
});

describe('Денежный эквивалент токенов', () => {
  it('считает пример из техплана без повторной оплаты рассуждения или кеша', () => {
    expect(price(tariff, usage)).toBe('0.062');
    expect(price(tariff, { ...usage, reasoning: null })).toBe('0.062');
    expect(price({ ...tariff, rates: { ...tariff.rates, cacheWrite: '10' } },
      { ...usage, cacheWrite: 500 })).toBe('0.0645');
  });

  it('выбирает ставки по полному входу, строго выше порога', () => {
    const tiered = { ...tariff, long: { aboveInput: 10_000, rates: { input: '10', cached: '2', output: '30' } } };
    expect(price(tiered, usage)).toBe('0.062');
    expect(price(tiered, { ...usage, input: 10_001 })).toBe('0.11401');
  });

  it('оставляет пропуск, только если данных для расчёта недостаточно', () => {
    expect(price(null, usage)).toBeNull();
    expect(price(tariff, null)).toBeNull();
    expect(price(tariff, { ...usage, cached: null })).toBeNull();
    expect(price({ ...tariff, rates: { ...tariff.rates, cacheWrite: '4' } }, usage)).toBeNull();
    expect(price({ ...tariff, rates: { ...tariff.rates, cached: '5.00' } }, { ...usage, cached: null })).toBe('0.07');
    expect(price(tariff, { ...usage, input: 0, output: 0, cached: null, reasoning: null })).toBe('0');
    expect(price({ ...tariff, rates: { input: '0', output: '0' } }, usage)).toBe('0');
  });

  it('не округляет мелкие суммы даже рядом с большими и не выводит экспоненту', () => {
    const tiny = '0.000000000001';
    const one = { input: 0, cached: 0, cacheWrite: null, output: 1, reasoning: null };
    const precise = { ...tariff, rates: { input: '123456789012.345678901234', output: tiny } };
    expect(price(precise, one)).toBe('0.000000000000000001');
    expect(price(precise, { ...one, input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER }))
      .toBe('1111999897984715765336.374468633395023885');
  });

  it('проверяет версию, валюту, десятичные ставки и диапазон контекста до расчёта', () => {
    expect(() => validateTariff({ ...tariff, currency: 'BYN' })).not.toThrow();
    for (const patch of [
      { version: ' ' }, { version: 'v\n1' }, { currency: 'usd' }, { currency: 'US' },
      { long: { aboveInput: -1, rates: tariff.rates } }, { long: { aboveInput: 10, rates: {} } },
      ...['-1', 'Infinity', 'NaN', '1e-2', '1,4', '0.0000000000001', 1, null]
        .map(cached => ({ rates: { ...tariff.rates, cached } })),
    ]) expect(() => validateTariff({ ...tariff, ...patch } as Tariff)).toThrow();
    expect(() => price(tariff, { ...usage, cached: -1 })).toThrow();
    expect(() => price({ ...tariff, rates: { ...tariff.rates, output: '1e9' } }, usage)).toThrow();
  });
});
