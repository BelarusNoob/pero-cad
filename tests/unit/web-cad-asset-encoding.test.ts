import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { compressGlbOnSend, compressOfflineZipOnSend } from '../../apps/api/src/web/cad-asset-encoding.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { streamZip } from '../../apps/api/src/web/zip-stream.js';

const glb = Buffer.from('Проверочный двоичный поток GLB\u0000'.repeat(16_384));
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const zstdAvailable = typeof zlib.createZstdCompress === 'function';
const validEtag = '"glb-identity"';

function fixture() {
  const app = Fastify();
  app.register(async web => {
    web.addHook('onSend', compressGlbOnSend);
    web.get('/glb', async (_request, reply) => reply
      .header('Content-Length', glb.length).header('Vary', ['Origin', 'Cookie'])
      .header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex, nofollow')
      .type('model/gltf-binary').send(glb));
    web.get('/small/glb', async (_request, reply) => reply.type('model/gltf-binary').send(glb.subarray(0, 1000)));
    web.get('/cached/glb', async (request, reply) => {
      reply.header('ETag', validEtag).type('model/gltf-binary');
      if (request.headers['if-none-match'] === validEtag) return reply.code(304).send();
      return reply.send(glb);
    });
    web.get('/no-transform/glb', async (_request, reply) => reply.header('Cache-Control', 'private, No-Transform')
      .type('model/gltf-binary').send(glb));
    web.get('/part/glb', async (_request, reply) => reply.code(206)
      .header('Content-Range', `bytes 0-262143/${glb.length}`).type('model/gltf-binary').send(glb.subarray(0, 262144)));
    web.get('/already/glb', async (_request, reply) => reply.header('Content-Encoding', 'gzip')
      .header('Vary', 'Accept-Encoding').type('model/gltf-binary').send(zlib.gzipSync(glb)));
    web.get('/original', async (_request, reply) => reply.type('application/octet-stream').send(glb));
    web.get('/drawing.zip', async (_request, reply) => reply.type('application/zip').send(glb));
    web.get('/forbidden/glb', async (_request, reply) => reply.code(403).type('model/gltf-binary').send(glb));
  }, { prefix: '/api/web' });
  app.get('/assets/file.glb', async (_request, reply) => reply.type('model/gltf-binary').send(glb));
  return app;
}

it('выбирает только явно разрешённое HTTP-кодирование и сохраняет SHA-256 GLB', async () => {
  const app = fixture();
  try {
    const cases = [
      [undefined, undefined], ['*', undefined], ['br, deflate', undefined],
      ['gzip;q=1.001, zstd;q=0.1234', undefined], ['gzip;q=0, zstd;q=0', undefined],
      ['gzip, gzip;q=0', undefined], ['gzip;q=0.5, identity;q=1', undefined],
      ['GZIP; q = 0.6, zstd;q=0.3', 'gzip'], ['zstd, gzip;q=0.5', zstdAvailable ? 'zstd' : 'gzip'],
      ['gzip, zstd', zstdAvailable ? 'zstd' : 'gzip'],
    ] as const;
    for (const [header, expected] of cases) {
      const response = await app.inject({ url: '/api/web/glb', headers: header ? { 'accept-encoding': header } : {} });
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({
        'content-type': 'model/gltf-binary', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow',
      });
      expect(response.headers['content-encoding'], header).toBe(expected);
      expect(String(response.headers.vary).split(',').map(name => name.trim())).toEqual(['Origin', 'Cookie', 'Accept-Encoding']);
      if (expected) {
        expect(response.headers['content-length']).toBeUndefined();
        expect(response.rawPayload.length).toBeLessThan(glb.length);
        const decoded = expected === 'gzip' ? zlib.gunzipSync(response.rawPayload) : zlib.zstdDecompressSync(response.rawPayload);
        expect(digest(decoded)).toBe(digest(glb));
      } else {
        expect(Number(response.headers['content-length'])).toBe(glb.length);
        expect(digest(response.rawPayload)).toBe(digest(glb));
      }
    }
  } finally { await app.close(); }
});

it('сохраняет неизменными HEAD, Range, ETag, no-transform, обычные архивы и исходники', async () => {
  const app = fixture();
  const headers = { 'accept-encoding': 'zstd, gzip' };
  try {
    for (const [url, original] of [
      ['/api/web/small/glb', glb.subarray(0, 1000)], ['/api/web/cached/glb', glb],
      ['/api/web/no-transform/glb', glb], ['/api/web/part/glb', glb.subarray(0, 262144)],
      ['/api/web/original', glb], ['/api/web/drawing.zip', glb],
      ['/api/web/forbidden/glb', glb], ['/assets/file.glb', glb],
    ] as const) {
      const response = await app.inject({ url, headers });
      expect(response.headers['content-encoding'], url).toBeUndefined();
      expect(digest(response.rawPayload)).toBe(digest(original));
    }
    const partialRequest = await app.inject({ url: '/api/web/glb', headers: { ...headers, range: 'bytes=0-63' } });
    expect(partialRequest.headers['content-encoding']).toBeUndefined();
    expect(partialRequest.headers.vary).toEqual(['Origin', 'Cookie']);
    expect(digest(partialRequest.rawPayload)).toBe(digest(glb));
    const head = await app.inject({ url: '/api/web/glb', method: 'HEAD', headers });
    expect(head.headers['content-encoding']).toBeUndefined();
    expect(Number(head.headers['content-length'])).toBe(glb.length);
    expect(head.rawPayload.length).toBe(0);
    const saved = await app.inject({ url: '/api/web/cached/glb', headers: { ...headers, 'if-none-match': validEtag } });
    expect(saved.statusCode).toBe(304);
    expect(saved.headers.etag).toBe(validEtag);
    expect(saved.headers['content-encoding']).toBeUndefined();
    const existing = await app.inject({ url: '/api/web/already/glb', headers });
    expect(existing.headers['content-encoding']).toBe('gzip');
    expect(existing.headers.vary).toBe('Accept-Encoding');
    expect(digest(zlib.gunzipSync(existing.rawPayload))).toBe(digest(glb));
  } finally { await app.close(); }
});

it('оставляет JSON-отказ без сжатия, если назначение отозвано до первого байта', async () => {
  const app = Fastify();
  app.get('/offline', { onSend: compressOfflineZipOnSend }, async (_request, reply) => {
    async function* revoked() {
      await setImmediate();
      throw new WebError(404, 'Назначение недоступно.');
    }
    return reply.type('application/zip').send(Readable.from(revoked(), { objectMode: false }));
  });
  try {
    const response = await app.inject({ url: '/offline', headers: { 'accept-encoding': 'gzip' } });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-encoding']).toBeUndefined();
    expect(response.json().message).toBe('Назначение недоступно.');
  } finally { await app.close(); }
});

it('закрывает источник архива при отключении клиента по HTTP', async () => {
  const app = Fastify();
  const chunk = randomBytes(64 * 1024);
  const limit = 1024;
  let produced = 0;
  let closeSource: () => void = () => {};
  const sourceClosed = new Promise<void>(resolve => { closeSource = resolve; });
  app.get('/offline', { onSend: compressOfflineZipOnSend }, async (_request, reply) => {
    async function* archive() {
      try {
        do {
          produced += 1;
          yield chunk;
          await setImmediate();
        } while (produced < limit);
      } finally { closeSource(); }
    }
    return reply.type('application/zip').send(Readable.from(archive(), { objectMode: false }));
  });
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve, reject) => {
      const request = get(address + '/offline', { headers: { 'accept-encoding': 'gzip' } }, response => {
        if (response.statusCode !== 200 || response.headers['content-encoding'] !== 'gzip') {
          response.resume();
          reject(Error('Тестовый архив не был сжат.'));
          return;
        }
        response.once('data', () => {
          response.destroy();
          resolve();
        });
        response.on('error', reject);
      });
      request.on('error', reject);
    });
    await sourceClosed;
    expect(produced).toBeGreaterThan(0);
    expect(produced).toBeLessThan(limit);
  } finally { await app.close(); }
});

it('прерывает закодированный ZIP, когда назначение отозвано во время передачи', async () => {
  const app = Fastify();
  const entry = randomBytes(512 * 1024);
  let allowed = true, releaseMembers = () => {};
  const observed = new Promise<void>(resolve => { releaseMembers = resolve; });
  app.get('/offline', { onSend: compressOfflineZipOnSend }, async (_request, reply) => {
    async function* members() {
      yield { path: 'model.glb', data: entry };
      await observed;
    }
    return reply.type('application/zip').send(streamZip(members(), {
      maxBytes: 2 * 1024 * 1024, maxEntries: 1,
      assertCurrent: async () => { if (!allowed) throw new WebError(404, 'Назначение недоступно.'); },
    }));
  });
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const result = await new Promise<{ data: Buffer; complete: boolean }>((resolve, reject) => {
      const request = get(address + '/offline', { headers: { 'accept-encoding': 'gzip' } }, response => {
        const chunks: Buffer[] = [];
        response.once('data', () => { allowed = false; releaseMembers(); });
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', () => {}); // В HTTP/1.1 ожидается преждевременное закрытие тела.
        response.on('close', () => resolve({ data: Buffer.concat(chunks), complete: response.complete }));
      });
      request.on('error', reject);
    });
    expect(allowed).toBe(false);
    expect(result.data.length).toBeGreaterThan(0);
    expect(result.complete).toBe(false);
    expect(() => zlib.gunzipSync(result.data)).toThrow();
  } finally { releaseMembers(); await app.close(); }
});
