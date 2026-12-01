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
