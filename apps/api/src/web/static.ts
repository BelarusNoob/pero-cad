import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import brandFonts from '../../../web/pwa/brand-fonts.json' with { type: 'json' };
import { clientEntry, retireShell, studioLocation } from './studio-entry.js';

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

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const BRAND_FONTS = new Map(brandFonts.map(font => [font.file, font]));

function missingFile(reply: FastifyReply) {
  return reply.code(404).send({ error: 'Файл сайта не найден.' });
}

function staticResponse(reply: FastifyReply, type: string, cache: string) {
  return reply.header('X-Content-Type-Options', 'nosniff').header('Cache-Control', cache).type(type);
}

async function readBrandFont(file: string, font: (typeof brandFonts)[number]) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size !== font.bytes) return;
  const data = await readFile(file).catch(() => null);
  if (data?.length !== font.bytes || createHash('sha256').update(data).digest('hex') !== font.sha256) return;
  return data;
}

export function registerWebStatic(app: FastifyInstance, staticRoot: string, brandFontsRoot?: string, studioEnabled = false) {
  async function sendFile(reply: FastifyReply, file: string, cache: string) {
    const type = MIME_TYPES[extname(file).toLowerCase()];
    const info = type ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) return missingFile(reply);
    return staticResponse(reply, type, cache).send(createReadStream(file));
  }

  const config = { webEndpoint: true };
  const pages = ['/', '/api/web/furniture'];
  if (studioEnabled) {
    pages.push('/api/web/client');
    app.get('/assets/pero-client-entry.js', { config }, async (_, reply) =>
      staticResponse(reply, MIME_TYPES['.js'], 'no-store').send(clientEntry));
  }
  for (const url of pages) {
    app.get(url, { config }, async (request, reply) => {
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('Content-Security-Policy', "frame-ancestors 'none'");
      reply.header('X-Frame-Options', 'DENY');
      if (studioEnabled && url !== '/api/web/client') {
        return reply.header('Cache-Control', 'no-store').redirect(studioLocation(request.url), 302);
      }
      return sendFile(reply, join(staticRoot, 'index.html'), 'no-cache');
    });
  }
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
      if (studioEnabled && url === '/sw.js') return staticResponse(reply, MIME_TYPES['.js'], 'no-store').send(retireShell);
      return sendFile(reply, join(staticRoot, file), 'no-cache');
    });
  }
  app.get<{ Params: { '*': string } }>('/assets/*', { config }, async (request, reply) => {
    const file = request.params['*'];
    if (!/^[a-z0-9_-][a-z0-9_.-]*$/i.test(file)) return missingFile(reply);
    const font = BRAND_FONTS.get(file);
    if (font) {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
      const data = brandFontsRoot ? await readBrandFont(join(brandFontsRoot, file), font) : undefined;
      if (!data) return missingFile(reply.header('Cache-Control', 'no-store'));
      return staticResponse(reply, MIME_TYPES['.woff2'], IMMUTABLE_CACHE).send(data);
    }
    const icon = /^pero-pwa-(?:v2-)?(192|512|maskable|apple)\.png$/u.exec(file)?.[1];
    if (icon) {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
      return sendFile(reply, join(staticRoot, 'assets', `pero-pwa-v2-${icon}.png`), 'no-cache');
    }
    return sendFile(reply, join(staticRoot, 'assets', file), IMMUTABLE_CACHE);
  });
}
