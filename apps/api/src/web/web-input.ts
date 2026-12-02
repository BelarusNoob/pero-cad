import type { FastifyRequest } from 'fastify';
import { WebError } from './types.js';

export function stringValue(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || value.includes('\u0000') || !value.trim()) {
    throw new WebError(400, `Укажите ${field} (до ${limit} символов).`);
  }
  return value.trim();
}

export function id(value: string, message: string): string {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new WebError(404, message);
  }
  return value.toLowerCase();
}

export function requestKey(request: FastifyRequest): string {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[a-z0-9._:-]{1,128}$/i.test(key)) {
    throw new WebError(400, 'Для сохранения запроса требуется заголовок Idempotency-Key.');
  }
  return key;
}

export function cadUploadSourceName(value: unknown): { sourceName: string; sourceFormat: 'b3d' | 'skp' } {
  const original = typeof value === 'string'
    ? value.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001F]/gu, '').trim()
    : undefined;
  const format = original?.match(/\.(b3d|skp)$/iu)?.[1]?.toLowerCase();
  if (!original || (format !== 'b3d' && format !== 'skp')) {
    throw new WebError(415, 'Выберите файл с расширением .b3d или .skp.');
  }
  const stem = original.slice(0, -4).slice(0, 156).replace(/[\uD800-\uDBFF]$/u, '');
  const name = Buffer.from(stem).toString('utf8');
  return { sourceName: name + '.' + format, sourceFormat: format };
}

export function disposition(name: string, number: number) {
  const extension = name.slice(name.lastIndexOf('.') + 1);
  const ascii = `pero-r${number}.${extension}`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, character =>
    '%' + character.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
