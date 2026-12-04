import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import manifest from '../../apps/web/pwa/brand-fonts.json' with { type: 'json' };
import { webConfig } from '../../apps/api/src/web/config.js';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

const fontBytes = vi.hoisted(() => Buffer.from('wOF2\0Контрольный файл'));
vi.mock('../../apps/web/pwa/brand-fonts.json', async importOriginal => {
  const { default: [sample, ...otherFonts] } = await importOriginal<typeof import('../../apps/web/pwa/brand-fonts.json')>();
  const { createHash } = await import('node:crypto');
  return { default: [{ ...sample, bytes: fontBytes.length, sha256: createHash('sha256').update(fontBytes).digest('hex') }, ...otherFonts] };
});

const font = manifest[0].file;
const url = `/assets/${font}`;
const origin = 'http://127.0.0.1:8787';
let root: string;
let staticRoot: string;
let brandFontsRoot: string;
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pero-brand-fonts-'));
  staticRoot = join(root, 'site');
  brandFontsRoot = join(root, 'fonts');
  app = Fastify();
  await Promise.all([mkdir(join(staticRoot, 'assets'), { recursive: true }), mkdir(brandFontsRoot)]);
});

afterEach(async () => {
  await app.close();
  await rm(root, { force: true, recursive: true });
});

it('выдаёт точные байты внешнего шрифта с заголовками статического ресурса', async () => {
  await writeFile(join(brandFontsRoot, font), fontBytes);
  registerWebStatic(app, staticRoot, brandFontsRoot);

  const response = await app.inject(url);
  expect(response.statusCode).toBe(200);
  expect(response.rawPayload).toEqual(fontBytes);
  expect(response.headers).toMatchObject({
    'content-type': 'font/woff2',
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex, nofollow',
  });
  const head = await app.inject({ method: 'HEAD', url });
  expect(head.statusCode).toBe(200);
  expect(head.headers['content-type']).toBe('font/woff2');
  expect(head.body).toBe('');
  expect((await app.inject(`/assets/${font.toUpperCase()}`)).statusCode).toBe(404);
});

it('отвечает штатным 404 при отсутствии или повреждении файла и продолжает выдавать сайт', async () => {
  const path = join(brandFontsRoot, font);
  await Promise.all([
    writeFile(join(staticRoot, 'index.html'), 'Приложение'),
    writeFile(join(staticRoot, 'assets', 'main.js'), 'Статика'),
    writeFile(join(staticRoot, 'assets', font), fontBytes),
    writeFile(join(brandFontsRoot, 'unlisted.woff2'), fontBytes),
  ]);
  registerWebStatic(app, staticRoot, brandFontsRoot);

  const expectMissing = async (target: string) => {
    const response = await app.inject(target);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Файл сайта не найден.' });
    return response;
  };
  expect((await expectMissing(url)).headers['cache-control']).toBe('no-store');
  await writeFile(path, Buffer.alloc(fontBytes.length + 1));
  await expectMissing(url);
  await writeFile(path, Buffer.alloc(fontBytes.length));
  await expectMissing(url);
  await expectMissing('/assets/unlisted.woff2');
  expect((await app.inject('/')).body).toBe('Приложение');
  expect((await app.inject('/assets/main.js')).body).toBe('Статика');

  await writeFile(path, fontBytes);
  expect((await app.inject(url)).rawPayload).toEqual(fontBytes);
});

it('оставляет каталог шрифтов опциональным и разрешает путь из окружения', async () => {
  const unconfigured = webConfig({ BAZIS_WEB_BRAND_FONTS_ROOT: ' ' }, root, origin);
  expect(unconfigured.brandFontsRoot).toBeUndefined();
  expect(webConfig({ BAZIS_WEB_BRAND_FONTS_ROOT: ' fonts ' }, root, origin).brandFontsRoot).toBe(brandFontsRoot);
  expect(webConfig({ BAZIS_WEB_BRAND_FONTS_ROOT: brandFontsRoot }, root, origin).brandFontsRoot).toBe(brandFontsRoot);
  registerWebStatic(app, staticRoot, unconfigured.brandFontsRoot);
  expect((await app.inject(url)).statusCode).toBe(404);
});
