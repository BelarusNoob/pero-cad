import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerWebStatic } from '../../apps/api/src/web/static.js';

it('разрешает встраивание только выделенной оболочки без индексации', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pero-embed-'));
  const index = join(folder, 'index.html');
  await writeFile(index, '<!doctype html><meta name="robots" content="noindex, nofollow"><div id="root"></div>');
  const app = Fastify();
  registerWebStatic(app, folder);
  try {
    const root = await app.inject({ url: '/' });
    const embed = await app.inject({ url: '/api/web/embed' });
    expect(embed.statusCode).toBe(200);
    expect(embed.headers['content-security-policy']).toContain("frame-ancestors 'self' https:");
    expect(embed.headers['x-frame-options']).toBeUndefined();
    expect(embed.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(embed.headers['referrer-policy']).toBe('no-referrer');
    expect(embed.body).toContain('name="robots" content="noindex, nofollow"');
    expect(root.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(root.headers['x-frame-options']).toBe('DENY');
  } finally {
    await app.close();
    await unlink(index);
    await rmdir(folder);
  }
});
