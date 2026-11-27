import Fastify from 'fastify';
import { mkdtemp, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { registerReleaseRetentionRoute } from '../../apps/api/src/web/release-retention.js';

const snapshot = { version: 1, fingerprints: ['8'.repeat(64), 'a'.repeat(64), 'f'.repeat(64)] };
const url = '/api/web/release-retention.json';
let folder: string;
let path: string;
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pero-release-window-'));
  path = join(folder, 'production-release-pins.json');
  app = Fastify();
  await app.register(async scope => { registerReleaseRetentionRoute(scope, path); }, { prefix: '/api/web' });
});

afterEach(async () => {
  await app.close();
  await rm(path, { force: true });
  await rmdir(folder);
});

it('serves only the fresh fingerprint window at the fixed read-only route', async () => {
  await writeFile(path, JSON.stringify(snapshot));
  const reply = await app.inject({ method: 'GET', url, headers: { cookie: 'session=fixture', authorization: 'Fixture unused' } });
  expect(reply.statusCode).toBe(200);
  expect(reply.json()).toEqual(snapshot);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(Date.parse(String(reply.headers['last-modified']))).toBeGreaterThan(Date.now() - 5000);
  expect(reply.headers['set-cookie']).toBeUndefined();
  expect((await app.inject({ method: 'POST', url, payload: snapshot })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url })).json()).toEqual(snapshot);
});

it('does not serve missing, expired or forward-dated snapshots', async () => {
  expect((await app.inject({ method: 'GET', url })).statusCode).toBe(503);
  await writeFile(path, JSON.stringify(snapshot));
  for (const offset of [-16 * 60_000, 2 * 60_000]) {
    const time = new Date(Date.now() + offset);
    await utimes(path, time, time);
    const reply = await app.inject({ method: 'GET', url });
    expect(reply.statusCode).toBe(503);
    expect(reply.body).toBe('');
    expect(reply.headers['cache-control']).toBe('no-store');
  }
});

it.each([
  '', 'x'.repeat(385), '{"version":1,"fingerprints":[]}', '{"version":2,"fingerprints":["unsupported"]}',
  JSON.stringify({ ...snapshot, revision: 'private-revision' }),
  JSON.stringify({ ...snapshot, fingerprints: ['sha256:' + snapshot.fingerprints[0]] }),
  JSON.stringify({ ...snapshot, fingerprints: [...snapshot.fingerprints, ...snapshot.fingerprints] }),
  JSON.stringify({ ...snapshot, fingerprints: [snapshot.fingerprints[0], snapshot.fingerprints[0]] }),
])('rejects malformed or over-broad publication data', async value => {
  await writeFile(path, value);
  const reply = await app.inject({ method: 'GET', url });
  expect(reply.statusCode).toBe(503);
  expect(reply.body).toBe('');
});
