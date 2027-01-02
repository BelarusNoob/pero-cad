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

type ResolvedKey = {apiKey:string; onPaidResponse?:()=>void};
export type Connection = ResolvedKey & {headers: Record<string, string>};
export type SecretResolver = (ref: string) => Promise<ResolvedKey & {provider: string; baseUrl: string}>;
export type AssignedProvider = {
  profile:Profile;
  resolver:SecretResolver;
  fetchImpl:typeof fetch;
  tariffAtCall?:(now:Date)=>NonNullable<Profile['tariff']>;
};
