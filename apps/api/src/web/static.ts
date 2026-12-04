import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.glb': 'model/gltf-binary',
};

export function registerWebStatic(app: FastifyInstance, staticRoot: string) {
  async function sendFile(reply: FastifyReply, file: string, cache: string) {
    const type = MIME_TYPES[extname(file).toLowerCase()];
    const info = type ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) return reply.code(404).send({ error: 'Файл сайта не найден.' });
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', cache);
    return reply.type(type).send(createReadStream(file));
  }

  const config = { webEndpoint: true };
  app.get('/', { config }, async (_request, reply) => {
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
    reply.header('X-Frame-Options', 'DENY');
    return sendFile(reply, join(staticRoot, 'index.html'), 'no-cache');
  });
  app.get('/api/web/embed', { config }, async (_request, reply) => {
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('Content-Security-Policy', "frame-ancestors 'self' https:");
    return sendFile(reply, join(staticRoot, 'index.html'), 'no-cache');
  });
  app.get('/robots.txt', { config }, async (_request, reply) => sendFile(reply, join(staticRoot, 'robots.txt'), 'no-cache'));
  const favicon = 'assets/pero-pwa-v2-favicon.svg';
  const publicFiles = {
    '/favicon.svg': favicon,
    [`/${favicon}`]: favicon,
    '/manifest.webmanifest': 'manifest.webmanifest',
    '/sw.js': 'sw.js',
  };
  for (const [url, file] of Object.entries(publicFiles)) {
    app.get(url, { config }, async (_request, reply) => {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
      return sendFile(reply, join(staticRoot, file), 'no-cache');
    });
  }
  app.get<{ Params: { '*': string } }>('/assets/*', { config }, async (request, reply) => {
    const file = request.params['*'];
    if (!/^[a-z0-9_-][a-z0-9_.-]*$/i.test(file)) return reply.code(404).send({ error: 'Файл сайта не найден.' });
    const icon = /^pero-pwa-(?:v2-)?(192|512|maskable|apple)\.png$/u.exec(file)?.[1];
    if (icon) {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
      return sendFile(reply, join(staticRoot, 'assets', `pero-pwa-v2-${icon}.png`), 'no-cache');
    }
    return sendFile(reply, join(staticRoot, 'assets', file), 'public, max-age=31536000, immutable');
  });
}
