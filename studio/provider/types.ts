import type { Tariff } from '../usage/pricing.js';

// Конфигурация задаётся администратором и хранится отдельно от ключей.
export type Profile = {
  provider: string;
  version: string;
  protocol: 'responses' | 'chat';
  baseUrl: string;
  secretRef: string;
  headers?: Record<string, string>;
  model: string;
  reasoning?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxOutput: number;
  contextWindow: number;
  images: boolean;
  tariff: Tariff | null;
  thinkingFormat?: 'openai' | 'deepseek';
};

export type Connection = {apiKey: string; headers: Record<string, string>};
export type SecretResolver = (ref: string) => Promise<{provider: string; baseUrl: string; apiKey: string}>;
