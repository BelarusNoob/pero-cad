import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

it('добавляет запрет индексации в HTML приложения', async () => {
  const html = await readFile(new URL('../../apps/web/index.html', import.meta.url), 'utf8');
  expect(html).toMatch(/<head>[\s\S]*?<meta name="robots" content="noindex, nofollow"\s*\/>[\s\S]*?<\/head>/u);
});

it('отдаёт robots.txt и разрешает роботам читать директиву noindex', async () => {
  const app = Fastify();
  registerWebStatic(app, fileURLToPath(new URL('../../apps/web/public/', import.meta.url)));
  try {
    const reply = await app.inject('/robots.txt');
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(reply.body.replaceAll('\r\n', '\n').trimEnd()).toBe('User-agent: *\nDisallow:');
  } finally {
    await app.close();
  }
});

it.each(['edge.Caddyfile', 'staging-edge.Caddyfile'])('%s задаёт запрет индексации для ответов и ошибок прокси', async (file) => {
  const config = await readFile(new URL(`../../infra/deploy/${file}`, import.meta.url), 'utf8');
  expect(config).toMatch(/^ {4}header X-Robots-Tag "noindex, nofollow"\r?$/mu);
  expect(config).toMatch(/^ {4}header >X-Robots-Tag "noindex, nofollow"\r?$/mu);
  const appPaths = config.match(/^ {4}@cad_site path ([^\r\n]+)/mu)?.[1]?.split(/\s+/u);
  expect(appPaths).toContain('/robots.txt');
});
