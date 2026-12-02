import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import * as review from '../../apps/web/src/review-api.js';

const reviewId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const token = 'a'.repeat(43);

afterEach(() => vi.unstubAllGlobals());

it('выбирает встроенный просмотр по пути независимо от наличия токена', async () => {
  const main = await readFile(new URL('../../apps/web/src/main.tsx', import.meta.url), 'utf8');
  expect(main.includes("window.location.pathname === '/api/web/embed'")).toBe(true);
  expect(main).toMatch(/values\.get\('embed'\) \?\? ''/u);
  expect(main).toMatch(/<CadReview[^>]*mode="embed"/u);
});

it('использует отдельный bearer API для встроенного просмотра и запрещает гостевые операции записи и скачивания', async () => {
  const { signal } = new AbortController();
  const publication = { token, reviewId, signal, mode: 'embed' as const, onAccessFailure: vi.fn() };
  const fetch = vi.fn<typeof globalThis.fetch>(async path => String(path).includes('/images/')
    ? new Response(new Blob(['fixture-image'], { type: 'image/png' })) : Response.json({ review: { id: reviewId } }));
  vi.stubGlobal('fetch', fetch);

  await review.readReviewMetadata(token, signal, 'embed');
  await review.readReviewAsset(publication, '/scene', signal);
  await review.readReviewAsset(publication, '/glb', signal);
  await review.readReviewAsset(publication, '/events', signal);
  await review.reviewBaseAppearance(publication, signal);
  await review.reviewBaseImage(publication, 'fixture-hash', signal);
  expect(fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('X-PERO-Review-Id')])).toEqual([
    ['/api/web/cad/embed', null],
    ['/api/web/cad/embed/scene', reviewId],
    ['/api/web/cad/embed/glb', reviewId],
    ['/api/web/cad/embed/events', reviewId],
    ['/api/web/cad/embed/base-appearance', reviewId],
    ['/api/web/cad/embed/base-appearance/images/fixture-hash', reviewId],
  ]);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`);
    expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  }
  await expect(review.reviewAppearance(publication, signal, { partId: 'side', decorId: 'fixture' })).rejects.toMatchObject({ status: 403 });
  await expect(review.readReviewAsset(publication, '/comments', signal)).rejects.toMatchObject({ status: 403 });
  await expect(review.readReviewOriginal(publication, signal)).rejects.toMatchObject({ status: 403 });
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('скачивает исходник только по ID активного обзора и очищает имя из Content-Disposition', async () => {
  const { signal } = new AbortController();
  const publication = { token, reviewId, signal, onAccessFailure: vi.fn() };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new Blob(['fixture-original'], { type: 'application/octet-stream' }), {
    headers: { 'Content-Disposition': "attachment; filename=backup.b3d; filename*=UTF-8''%2E%2E%2F%D0%9A%D1%83%D1%85%D0%BD%D1%8F%3A.skp" },
  }));
  vi.stubGlobal('fetch', fetch);

  const original = await review.readReviewOriginal(publication, signal);
  expect(original.filename).toBe('Кухня-.skp');
  expect(await original.blob.text()).toBe('fixture-original');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('/api/web/cad/review/source');
  expect(new Headers(init?.headers).get('X-PERO-Review-Id')).toBe(reviewId);
  expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`);
});
