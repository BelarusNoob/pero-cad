import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../apps/web/src/api.js';

const endpoint = '/api/web/cad/projects/project/review';
const review = { id: 'next-review', revisionId: 'chosen-revision', number: 7, publishedAt: '2026-12-02T08:30:00Z',
  allowAppearance: true, allowComments: false };

afterEach(() => vi.unstubAllGlobals());

it('предлагает выпуск только для другой доступной редакции, сохраняя действие отключения', async () => {
  const source = await readFile(new URL('../../apps/web/src/CadShare.tsx', import.meta.url), 'utf8');
  expect(source).toMatch(/const canRepublish = canPublish && active(?: !== null)?[^\n]*active\.revisionId !== revisionId/u);
  expect(source).toMatch(/\{canRepublish && <Button\b[\s\S]*?Опубликовать редакцию \{revisionNumber\(selectedRevisionNumber\)\}/u);
  expect(source).toContain('Отключить обзор');
});

it('публикует только выбранную редакцию с ID ожидаемой публикации и принимает ответ без токена', async () => {
  const { republishReview } = await import('../../apps/web/src/CadShare.js');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ review }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();

  await expect(republishReview(endpoint, 'current/review', review.revisionId, signal)).resolves.toEqual(review);
  expect(fetch.mock.calls).toEqual([[`${endpoint}/current%2Freview/publish`, expect.objectContaining({
    method: 'POST', signal, body: JSON.stringify({ revisionId: review.revisionId }),
    headers: { 'Content-Type': 'application/json' },
  })]]);
});

it('сохраняет конфликт публикации для повторной проверки состояния', async () => {
  const { republishReview } = await import('../../apps/web/src/CadShare.js');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: 'Обзор уже изменился.' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);

  const result = republishReview(endpoint, 'obsolete-review', review.revisionId, new AbortController().signal);
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status: 409 });
});

it('привязывает выданный ранее адрес только при подтверждённой смене его активной публикации', async () => {
  const { rebindReviewLink } = await import('../../apps/web/src/CadShare.js');
  const issued = { reviewId: 'current-review', url: 'https://cad.example.test/#review=example' };
  expect(rebindReviewLink(issued, 'current-review', review.id)).toEqual({ reviewId: review.id, url: issued.url });
  expect(rebindReviewLink(issued, 'unrelated-review', review.id)).toBeUndefined();
  expect(rebindReviewLink(undefined, 'current-review', review.id)).toBeUndefined();
});
