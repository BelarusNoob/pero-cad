import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { CadReviewEvents } from '../../apps/api/src/web/cad-review-events.js';

it('отклоняет новые подключения к обзору после начала остановки', async () => {
  const events = new CadReviewEvents();
  const app = Fastify();
  app.get('/events', async (_request, reply) => events.stream(reply, 'review', async () => ({ reviewId: 'review', appearanceVersion: 0, commentsVersion: 0 })));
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

it('закрывает поток сменившейся публикации без события отзыва', async () => {
  const events = new CadReviewEvents();
  const app = Fastify();
  let reviewId = 'previous';
  app.get('/events', async (_request, reply) => events.stream(reply, 'previous', async () => ({ reviewId, appearanceVersion: 0, commentsVersion: 0 })));
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const response = await fetch(address + '/events', { signal: AbortSignal.timeout(3_000) });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('"reviewId":"previous"');
      reviewId = 'current';
      events.refresh('previous');
      expect((await reader.read()).done).toBe(true);
    } finally {
      await reader.cancel();
    }
  } finally {
    events.shutdown();
    await app.close();
  }
});
