import { open } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';

const snapshotPath = '/run/pero-verification/production-release-pins.json';
const maxAgeMs = 15 * 60_000;
const maxBytes = 384;

async function readSnapshot(path: string) {
  try {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      const age = Date.now() - info.mtimeMs;
      if (!info.isFile() || info.size > maxBytes || age < -60_000 || age > maxAgeMs) return;
      const value: { version?: unknown; fingerprints?: unknown } = JSON.parse(await file.readFile('utf8'));
      if (!value || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.fingerprints) ||
        value.fingerprints.length < 1 || value.fingerprints.length > 3 ||
        !value.fingerprints.every((fingerprint: unknown) => typeof fingerprint === 'string' && /^[0-9a-f]{64}$/u.test(fingerprint)) ||
        new Set(value.fingerprints).size !== value.fingerprints.length) return;
      return { modified: info.mtime.toUTCString(), payload: { version: 1, fingerprints: value.fingerprints } };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export function registerReleaseRetentionRoute(app: FastifyInstance, path = snapshotPath) {
  app.get('/release-retention.json', { exposeHeadRoute: false }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const snapshot = await readSnapshot(path);
    if (!snapshot) return reply.code(503).send();
    return reply.header('Last-Modified', snapshot.modified).send(snapshot.payload);
  });
}
