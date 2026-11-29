import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDecorCatalog } from '@bazis/web-model';
import { registerDecorsRoutes } from '../../apps/api/src/web/decors-route.js';
import { WebError } from '../../apps/api/src/web/types.js';

const decorBytes = (tag: string) => Buffer.from(`decor-image-${tag}`, 'utf8');
const look = { stepX: 1000, stepY: 582.3, angleDeg: 90, bright: 0, color: '#9E825D', mirror: 0,
  shininess: 24, transparency: 0, stretch: false, offsetX: 0, offsetY: 0, useColor: false };
const decors = [
  { brand: 'Egger', code: 'H1113', name: 'Дуб Канзас коричневый', category: 'wood', light: false,
    textureFile: 'Egger/H1113.jpg', thumbFile: 'Egger/thumbs/H1113.jpg', look },
  { brand: 'Egger', code: 'H3157', name: 'Дуб Виченца', category: 'plain', light: true,
    textureFile: 'Egger/H3157.jpg', thumbFile: 'Egger/thumbs/H3157.jpg', look },
  { brand: 'Kronospan', code: 'U072', name: 'Ёлка серая', category: 'stone', light: true,
    textureFile: 'Kronospan/U072.jpg', thumbFile: 'Kronospan/thumbs/U072.jpg', look },
];

let folder: string;
let catalog: ReturnType<typeof createDecorCatalog>;
let app: ReturnType<typeof Fastify>;
let sessionRequired: boolean;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pero-decors-route-'));
  for (const decor of decors) {
    for (const file of [decor.textureFile, decor.thumbFile]) {
      const path = join(folder, ...file.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, decorBytes(file));
    }
  }
  await writeFile(join(folder, 'manifest.json'), JSON.stringify({ version: 1, decors }));
  catalog = createDecorCatalog(folder);
  sessionRequired = true;
  app = Fastify();
  await app.register(async scope => {
    registerDecorsRoutes(scope, {
      catalog,
      requireSession: async request => {
        if (!sessionRequired) return 'owner';
        if (!request.headers.cookie) throw new WebError(401, 'Войдите по ключу приглашения.');
        return 'owner';
      },
    });
  }, { prefix: '/api/web' });
});

afterEach(async () => {
  await app.close();
  await rm(folder, { recursive: true, force: true });
});

it('отдаёт страницу каталога с брендами, фильтрами и ссылками на изображения', async () => {
  const reply = await app.inject({ method: 'GET', url: '/api/web/decors?limit=2', headers: { cookie: 'session=fixture' } });
  expect(reply.statusCode).toBe(200);
  const body = reply.json();
  expect(body.brands).toEqual(['Egger', 'Kronospan']);
  expect(body.total).toBe(3);
  expect(body.items).toHaveLength(2);
  expect(body.items[0]).toEqual({
    id: 'facade-egger-h1113', brand: 'Egger', code: 'H1113', name: 'Дуб Канзас коричневый',
    category: 'wood', light: false,
    thumbUrl: '/api/web/decors/facade-egger-h1113/thumb',
    textureUrl: '/api/web/decors/facade-egger-h1113/texture',
  });
  const filtered = await app.inject({ method: 'GET', url: '/api/web/decors?category=stone&q=%D1%91', headers: { cookie: 'session=fixture' } });
  expect(filtered.json().items.map(({ code }) => code)).toEqual(['U072']);
  expect(filtered.json().total).toBe(1);
});

it('требует сессию для списка каталога', async () => {
  const reply = await app.inject({ method: 'GET', url: '/api/web/decors' });
  expect(reply.statusCode).toBe(401);
  sessionRequired = false;
  expect((await app.inject({ method: 'GET', url: '/api/web/decors' })).statusCode).toBe(200);
});

it('отдаёт превью и текстуру с ETag, 304 и неизменяемым кешем', async () => {
  const thumb = await app.inject({ method: 'GET', url: '/api/web/decors/facade-egger-h1113/thumb', headers: { cookie: 'session=fixture' } });
  expect(thumb.statusCode).toBe(200);
  expect(thumb.rawPayload).toEqual(decorBytes('Egger/thumbs/H1113.jpg'));
  expect(thumb.headers['content-type']).toBe('image/jpeg');
  expect(thumb.headers['cache-control']).toContain('immutable');
  const etag = thumb.headers.etag;
  expect(etag).toMatch(/^"[a-f0-9]{20}"$/);
  const fresh = await app.inject({ method: 'GET', url: '/api/web/decors/facade-egger-h1113/thumb', headers: { 'if-none-match': etag, cookie: 'session=fixture' } });
  expect(fresh.statusCode).toBe(304);
  const texture = await app.inject({ method: 'GET', url: '/api/web/decors/facade-egger-h1113/texture', headers: { cookie: 'session=fixture' } });
  expect(texture.statusCode).toBe(200);
  expect(texture.rawPayload).toEqual(decorBytes('Egger/H1113.jpg'));
  expect((await app.inject({ method: 'GET', url: '/api/web/decors/facade-unknown-000/thumb', headers: { cookie: 'session=fixture' } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url: '/api/web/decors/facade-egger-h1113/thumb' })).statusCode).toBe(401);
});
