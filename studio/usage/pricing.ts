import { Decimal } from 'decimal.js';
import { z } from 'zod';

const count = z.number().int().safe().nonnegative();
const usageSchema = z.object({
  input: count, output: count,
  cached: count.nullable(), cacheWrite: count.nullable(), reasoning: count.nullable(),
}).strict().refine(u => (u.cached ?? 0) + (u.cacheWrite ?? 0) <= u.input && (u.reasoning ?? 0) <= u.output);

const rate = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,12})?$/);
const ratesSchema = z.object({
  input: rate, output: rate, cached: rate.optional(), cacheWrite: rate.optional(),
}).strict();
const tariffSchema = z.object({
  version: z.string().regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u).refine(v => v.trim() !== ''),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rates: ratesSchema,
  long: z.object({ aboveInput: count, rates: ratesSchema }).strict().optional(),
}).strict();

export type Usage = z.infer<typeof usageSchema>;
export type Rates = z.infer<typeof ratesSchema>;
export type Tariff = z.infer<typeof tariffSchema>;

export function validateUsage(value: Usage): void {
  if (!usageSchema.safeParse(value).success) throw new Error('Некорректные счётчики токенов.');
}

export function validateTariff(value: Tariff): void {
  if (!tariffSchema.safeParse(value).success) throw new Error('Некорректный тариф модели.');
}

const inputDetails = z.object({ cached_tokens: count.nullish(), cache_write_tokens: count.nullish() }).nullish();
const outputDetails = z.object({ reasoning_tokens: count.nullish() }).nullish();
const responsesSchema = z.object({
  input_tokens: count, output_tokens: count, total_tokens: count.nullish(),
  input_tokens_details: inputDetails, output_tokens_details: outputDetails,
});
const chatSchema = z.object({
  prompt_tokens: count.nullish(), completion_tokens: count, total_tokens: count.nullish(),
  prompt_tokens_details: inputDetails, completion_tokens_details: outputDetails,
  prompt_cache_hit_tokens: count.nullish(), prompt_cache_miss_tokens: count.nullish(),
}).transform(raw => {
  // DeepSeek может сообщить одновременно общий счётчик чтения и разбиение на попадания и промахи.
  const { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss } = raw;
  const input = raw.prompt_tokens ?? (hit != null && miss != null ? hit + miss : null);
  if (input === null) return null;
  const cached = raw.prompt_tokens_details?.cached_tokens ?? hit ?? (miss == null ? null : input - miss);
  if ((hit != null && hit !== cached) || (miss != null && cached !== input - miss)) return null;
  return {
    input_tokens: input, output_tokens: raw.completion_tokens, total_tokens: raw.total_tokens,
    input_tokens_details: { ...raw.prompt_tokens_details, cached_tokens: cached },
    output_tokens_details: raw.completion_tokens_details,
  };
});

/** В обоих протоколах вход включает кеш, а выход уже включает рассуждение. */
export function readUsage(protocol: 'responses' | 'chat', usage: unknown): Usage | null {
  const parsed = (protocol === 'responses' ? responsesSchema : chatSchema).safeParse(usage);
  if (!parsed.success || !parsed.data) return null;
  const { input_tokens: input, output_tokens: output, total_tokens: total,
    input_tokens_details: incoming, output_tokens_details: outgoing } = parsed.data;
  if (total != null && total !== input + output) return null;

  const result = usageSchema.safeParse({
    input, output, cached: incoming?.cached_tokens ?? null, cacheWrite: incoming?.cache_write_tokens ?? null,
    reasoning: outgoing?.reasoning_tokens ?? null,
  });
  return result.success ? result.data : null;
}

export function price(tariff: Tariff | null, usage: Usage | null): string | null {
  if (!tariff || !usage) return null;
  validateTariff(tariff);
  validateUsage(usage);
  const rates = tariff.long && usage.input > tariff.long.aboveInput ? tariff.long.rates : tariff.rates;
  // До 16 цифр в счётчике, 12 дробных разрядов ставки и один перенос при сложении.
  const width = Math.max(...Object.values(rates).map(r => r?.length ?? 0));
  const Money = Decimal.clone({ precision: width + 16 + 12 + 1 });
  const ordinary = new Money(rates.input);
  const read = new Money(rates.cached ?? rates.input);
  const write = new Money(rates.cacheWrite ?? rates.input);
  const remaining = usage.input - (usage.cached ?? 0) - (usage.cacheWrite ?? 0);
  if (remaining > 0 && ((usage.cached === null && !read.eq(ordinary))
    || (usage.cacheWrite === null && !write.eq(ordinary)))) return null;

  return ordinary.mul(remaining)
    .plus(read.mul(usage.cached ?? 0))
    .plus(write.mul(usage.cacheWrite ?? 0))
    .plus(new Money(rates.output).mul(usage.output))
    .div('1000000').toFixed();
}
