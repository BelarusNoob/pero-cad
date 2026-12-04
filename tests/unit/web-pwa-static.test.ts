import Fastify from 'fastify';
import { mkdtemp, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

const webPublic = new URL('../../apps/web/public/', import.meta.url);

it('использует тёплый белый и графит в значке вкладки', async () => {
  const svg = await readFile(new URL('assets/pero-pwa-v2-favicon.svg', webPublic), 'utf8');
  expect(svg).toContain('fill="#F3F0EC"');
  expect(svg).toContain('stroke="#0B1012"');
});

it('обновляет адреса значков установленного приложения с сохранением его идентификатора', async () => {
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', webPublic), 'utf8')) as {
    id: string; start_url: string; icons: Array<{ src: string }>;
  };
  expect([manifest.id, manifest.start_url]).toEqual(['/', '/']);
  expect(manifest.icons.map(icon => icon.src)).toEqual([
    '/assets/pero-pwa-v2-192.png', '/assets/pero-pwa-v2-512.png', '/assets/pero-pwa-v2-maskable.png',
  ]);
  const html = await readFile(new URL('../index.html', webPublic), 'utf8');
  expect(html).toContain('href="/assets/pero-pwa-v2-favicon.svg"');
  expect(html).toContain('href="/assets/pero-pwa-v2-apple.png"');
});

it.each([['192', 192], ['512', 512], ['apple', 180], ['maskable', 512]] as const)(
  'сохраняет размеры и палитру значка PWA %s', async (name, size) => {
    const bytes = await readFile(new URL(`assets/pero-pwa-v2-${name}.png`, webPublic));
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([size, size]);

    const pixel = (x: number, y: number) => {
      const start = (y * size + x) * info.channels;
      return [...data.subarray(start, start + info.channels)];
    };
    const graphite = [11, 16, 18, 255];
    const warmWhite = [243, 240, 236, 255];
    const maskable = name === 'maskable';
    expect(pixel(size / 2, Math.floor(size / 8))).toEqual(maskable ? graphite : warmWhite);
    expect(pixel(size / 2, size / 2)).toEqual(maskable ? warmWhite : graphite);
    if (maskable) expect(pixel(0, 0)).toEqual(graphite);
  },
);

it.each(['edge.Caddyfile', 'staging-edge.Caddyfile'])('%s пропускает манифест и service worker через внешний адрес', async file => {
  const config = await readFile(new URL(`../../infra/deploy/${file}`, import.meta.url), 'utf8');
  const routes = config.match(/^ {4}@cad_site path ([^\r\n]+)/mu)?.[1]?.split(/\s+/u);
  expect(routes).toEqual(expect.arrayContaining(['/manifest.webmanifest', '/sw.js']));
});

it('выдаёт манифест, service worker и стабильную иконку с обновляемыми заголовками', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pero-pwa-static-'));
  const assets = join(root, 'assets');
  const files = [join(root, 'manifest.webmanifest'), join(root, 'sw.js'),
    join(assets, 'pero-pwa-v2-favicon.svg'), join(assets, 'pero-pwa-v2-192.png')];
  const app = Fastify();
  try {
    await mkdir(assets);
    await Promise.all(files.map(file => writeFile(file, 'контрольный ресурс')));
    registerWebStatic(app, root);
    for (const [url, type] of [
      ['/manifest.webmanifest', 'application/manifest+json'], ['/sw.js', 'text/javascript'],
      ['/assets/pero-pwa-v2-favicon.svg', 'image/svg+xml'], ['/favicon.svg', 'image/svg+xml'],
      ['/assets/pero-pwa-v2-192.png', 'image/png'], ['/assets/pero-pwa-192.png', 'image/png'],
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('контрольный ресурс');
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
