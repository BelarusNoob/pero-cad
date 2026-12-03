import Fastify from 'fastify';
import { mkdtemp, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

it.each(['edge.Caddyfile', 'staging-edge.Caddyfile'])('%s пропускает манифест и service worker через внешний адрес', async file => {
  const config = await readFile(new URL(`../../infra/deploy/${file}`, import.meta.url), 'utf8');
  const routes = config.match(/^ {4}@cad_site path ([^\r\n]+)/mu)?.[1]?.split(/\s+/u);
  expect(routes).toEqual(expect.arrayContaining(['/manifest.webmanifest', '/sw.js']));
});

it('выдаёт манифест, service worker и стабильную иконку с обновляемыми заголовками', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pero-pwa-static-'));
  const assets = join(root, 'assets');
  const files = [join(root, 'manifest.webmanifest'), join(root, 'sw.js'), join(assets, 'pero-pwa-192.png')];
  const app = Fastify();
  try {
    await mkdir(assets);
    await Promise.all(files.map(file => writeFile(file, 'контрольный ресурс')));
    registerWebStatic(app, root);
    for (const [url, type] of [
      ['/manifest.webmanifest', 'application/manifest+json'], ['/sw.js', 'text/javascript'], ['/assets/pero-pwa-192.png', 'image/png'],
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain(type);
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
  } finally {
    await app.close();
    await Promise.all(files.map(file => unlink(file).catch(() => undefined)));
    await rmdir(assets).catch(() => undefined);
    await rmdir(root);
  }
});
