import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';
import { WebError } from './types.js';

const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number, options: typeof scryptOptions) => Promise<Buffer>;
const saltLength = 16;
const hashLength = 32;
const emptySalt = Buffer.alloc(saltLength);
const emptyHash = Buffer.alloc(hashLength);

export function canonicalEmail(value: unknown): string | undefined {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email || email.length > 254) return;
  const [local, domain, extra] = email.split('@');
  if (!local || !domain || extra !== undefined || local.length > 64 || local.startsWith('.') || local.endsWith('.') ||
    local.includes('..') || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/u.test(local) || /[\s\/:?#%\[\]\\]/u.test(domain)) return;
  const ascii = domainToASCII(domain);
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(ascii) ||
    local.length + 1 + ascii.length > 254) return;
  return local + '@' + ascii;
}

export function accountPassword(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128 ? value : undefined;
}

export async function hashAccountPassword(password: string): Promise<string> {
  const salt = randomBytes(saltLength);
  const key = await derive(password, salt, hashLength, scryptOptions);
  return `scrypt:1:${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function verifyAccountPassword(password: string, stored?: string): Promise<boolean> {
  const fields = stored?.match(/^scrypt:1:([0-9a-f]{32}):([0-9a-f]{64})$/u);
  const actual = await derive(password, fields ? Buffer.from(fields[1]!, 'hex') : emptySalt, hashLength, scryptOptions);
  const matches = timingSafeEqual(actual, fields ? Buffer.from(fields[2]!, 'hex') : emptyHash);
  return !!fields && matches;
}

export function createAuthThrottle() {
  const attempts = new Map<string, { count: number; until: number }>();
  let pruneAt = 0;
  return (key: string, maximum: number, windowMs: number) => {
    const now = Date.now();
    if (now >= pruneAt) {
      for (const [saved, attempt] of attempts) if (attempt.until <= now) attempts.delete(saved);
      pruneAt = now + 60_000;
    }
    const current = attempts.get(key);
    if (!current || current.until <= now) {
      if (!current && attempts.size >= 8_192) throw new WebError(429, 'Слишком много попыток. Повторите позже.');
      attempts.set(key, { count: 1, until: now + windowMs });
    } else {
      if (current.count >= maximum) throw new WebError(429, 'Слишком много попыток. Повторите позже.');
      current.count++;
    }
  };
}
