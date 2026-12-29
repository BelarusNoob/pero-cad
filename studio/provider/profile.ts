import { z } from 'zod';
import { validateTariff, type Tariff } from '../usage/pricing.js';
import type { Connection, Profile, SecretResolver } from './types.js';

function endpoint(value: string) {
  // URL сам удаляет сегменты «..» и управляющие символы. Проверяем исходную строку.
  if (!/^https:\/\/[^/@]+(?:\/|$)/i.test(value) || /[\s\p{C}\\?#]/u.test(value)
    || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value) || value.endsWith('//')) {
    throw new Error('Некорректный адрес поставщика.');
  }
  return new URL(value).href.replace(/\/$/, '');
}

// Только метаданные клиента. Адрес, авторизацию и транспортные заголовки задаёт сервер.
const allowedHeaders = new Set([
  'x-title', 'x-client', 'x-client-name', 'x-client-version', 'x-project',
  'http-referer', 'openai-project', 'openai-organization',
]);

function validHeaders(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Object.prototype.toString.call(value) !== '[object Object]') return false;
  const seen = new Set<string>();
  for (const [name, content] of Object.entries(value)) {
    const key = name.toLowerCase();
    if (!allowedHeaders.has(key) || seen.has(key)) return false;
    if (typeof content !== 'string' || !/^[\x20-\x7e]+$/.test(content) || content !== content.trim()) return false;
    if (key === 'http-referer') endpoint(content);
    seen.add(key);
  }
  return true;
}

const id = z.string().min(1).max(255).refine(v => v === v.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v));
const size = z.number().int().safe().positive();
const schema = z.object({
  provider: id, version: id, protocol: z.enum(['responses', 'chat']),
  baseUrl: z.string(), secretRef: id, headers: z.custom<Record<string, string>>(validHeaders).optional(),
  model: id, reasoning: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  maxOutput: size, contextWindow: size, images: z.boolean(),
  tariff: z.custom<Tariff>().nullable(),
  thinkingFormat: z.enum(['openai', 'deepseek']).optional(),
}).strict().refine(p => p.maxOutput <= p.contextWindow
  // Pi увеличивает меньшую длину вывода Responses до 16.
  && (p.protocol !== 'responses' || p.maxOutput >= 16));

function freezeSettings(value: object) {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') freezeSettings(child);
  }
  Object.freeze(value);
}

export function parseProfile(value: unknown): Profile {
  try {
    const parsed = schema.parse(structuredClone(value));
    if (parsed.tariff !== null) validateTariff(parsed.tariff);
    parsed.baseUrl = endpoint(parsed.baseUrl);
    freezeSettings(parsed);
    return parsed;
  } catch {
    throw new Error('Некорректный профиль поставщика.');
  }
}

export async function resolveConnection(profile: Profile, resolver: SecretResolver): Promise<Connection> {
  const active = parseProfile(profile);
  try {
    const { provider, baseUrl, apiKey, onPaidResponse } = await resolver(active.secretRef);
    if (provider === active.provider && typeof baseUrl === 'string' && endpoint(baseUrl) === active.baseUrl
      && typeof apiKey === 'string' && /^[\x21-\x7e]+$/.test(apiKey)) {
      return { apiKey, headers: active.headers ?? {}, ...(onPaidResponse && { onPaidResponse }) };
    }
  } catch {
    // Сообщение хранилища может содержать сам ключ или адрес.
  }
  throw new Error('Ключ для выбранного подключения недоступен.');
}
