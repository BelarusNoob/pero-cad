import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { CadReviewEvents } from '../../apps/api/src/web/cad-review-events.js';

it('отклоняет новые подключения к обзору после начала остановки', async () => {
  const events = new CadReviewEvents();
  const app = Fastify();
  app.get('/events', async (_request, reply) => events.stream(reply, 'review', async () => ({ appearanceVersion: 0, commentsVersion: 0 })));
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  events.shutdown();
  try {
    const response = await fetch(address + '/events', { signal: AbortSignal.timeout(3_000) });
    try {
      expect(response.status).toBe(503);
    } finally {
      await response.body?.cancel();
    }
  } finally {
    events.shutdown();
    await app.close();
  }
});
