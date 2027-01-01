import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import { afterAll, expect, it, vi } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

const app = Fastify();
registerWebStatic(app, 'unused', undefined, true);
afterAll(() => app.close());

it.each(['/', '/api/web/furniture'])('ведёт с %s в Студию только по согласованной цепочке UUID', async path => {
  const item = randomUUID(), revision = randomUUID(), assembly = randomUUID();
  for (const [query, expected] of [
    ['', ''],
    ['?token=hidden&approval3d=1&redirect=https://example.org/', ''],
    ['?revision=' + revision + '&assembly=' + assembly, ''],
    ['?item=' + item + '&item=hidden', ''],
    ['?item=' + item + '%0d%0aLocation:evil', ''],
    ['?item=' + item + '&revision=hidden&assembly=' + assembly, '?item=' + item],
    ['?item=' + item + '&assembly=' + assembly, '?item=' + item],
    ['?assembly=' + assembly + '&secret=hidden&revision=' + revision + '&item=' + item,
      '?item=' + item + '&revision=' + revision + '&assembly=' + assembly],
  ]) {
    const res = await app.inject({ url: path + query });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/api/web/studio/' + expected);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  }
});

it('передаёт в старый просмотр только фрагмент клиентской ссылки, сохраняя токен вне запроса', async () => {
  const res = await app.inject({ url: '/assets/pero-client-entry.js' });
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toContain('text/javascript');
  expect(res.headers['cache-control']).toContain('no-store');
  for (const key of ['review', 'approval3d', 'confirm-email']) {
    const replace = vi.fn();
    const hash = '#' + key + '=abc%2F123%2B%26&secret=hidden';
    runInNewContext(res.body, { URLSearchParams, location: { hash, replace } });
    expect(replace.mock.calls).toEqual([['/api/web/client#' + key + '=abc%2F123%2B%26']]);
  }
  for (const hash of ['', '#embed=private', '#unknown=hidden']) {
    const replace = vi.fn();
    runInNewContext(res.body, { URLSearchParams, location: { hash, replace } });
    expect(replace).not.toHaveBeenCalled();
  }
});

it('снимает старый worker без перезагрузки вкладок и чистит только кеш оболочки PERO', async () => {
  const res = await app.inject({ url: '/sw.js' });
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toContain('text/javascript');
  expect(res.headers['cache-control']).toContain('no-store');
  const registrations = new Map<string, (event: { waitUntil: (value: Promise<void>) => void }) => void>();
  const remove = vi.fn(), unregister = vi.fn(), skipWaiting = vi.fn(), claim = vi.fn();
  const old = 'pero-cad-shell-' + 'a'.repeat(64);
  runInNewContext(res.body, {
    self: { addEventListener: registrations.set.bind(registrations), skipWaiting, clients: { claim }, registration: { unregister } },
    caches: { keys: async () => [old, 'pero-cad-shell-mine', 'other', 'pero-cad-brand-fonts-' + 'a'.repeat(64)], delete: remove },
  });
  expect(registrations.has('fetch')).toBe(false);
  for (const name of ['install', 'activate']) {
    const waits: Promise<void>[] = [];
    registrations.get(name)!({ waitUntil: value => waits.push(value) });
    await Promise.all(waits);
  }
  expect(skipWaiting).toHaveBeenCalledOnce();
  expect(claim).toHaveBeenCalledOnce();
  expect(unregister).toHaveBeenCalledOnce();
  expect(remove.mock.calls).toEqual([[old]]);
});
