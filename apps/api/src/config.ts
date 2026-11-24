/* Environment: единая загрузка .env + конфиг для API/worker. */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

export interface AppConfig {
  postgres: { host: string; port: number; database: string; user: string; password: string };
  apiPort: number;
  apiHost: string;
  masterKey: string;
  opencodeUrl: string;
  publicApiUrl: string;
}

export function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const f = join(ROOT, '.env');
  if (existsSync(f)) {
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  }
  return { ...out, ...process.env } as Record<string, string>;
}

export function config(): AppConfig {
  const e = loadEnv();
  return {
    postgres: {
      host: e.POSTGRES_HOST || '127.0.0.1',
      port: Number(e.POSTGRES_PORT || 5435),
      database: e.POSTGRES_DB || 'bazis_ai',
      user: e.POSTGRES_USER || 'bazis',
      password: e.POSTGRES_PASSWORD || 'change-me-in-production',
    },
    apiPort: Number(e.API_PORT || 8787),
    apiHost: e.API_HOST || '127.0.0.1',
    masterKey: e.MASTER_KEY || 'dev-master-key-not-for-production',
    opencodeUrl: e.OPENCODE_URL || 'http://127.0.0.1:4096',
    publicApiUrl: e.PUBLIC_API_URL || 'http://127.0.0.1:8787',
  };
}

export const ROOT_DIR = ROOT;
