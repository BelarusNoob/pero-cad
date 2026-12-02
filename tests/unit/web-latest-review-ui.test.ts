import { afterEach, expect, it, vi } from 'vitest';
import {
  readReviewAsset, readReviewMetadata, reviewAppearance, reviewBaseAppearance, reviewBaseImage, reviewComments,
  reviewDecorImage, reviewDecors,
} from '../../apps/web/src/review-api.js';

const reviewId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const token = 'a'.repeat(43);

afterEach(() => vi.unstubAllGlobals());

it('передаёт ID публикации во всех связанных запросах и получает метаданные по токену', async () => {
  const { signal } = new AbortController();
  const publication = { token, reviewId, signal, onAccessFailure: vi.fn() };
  const fetch = vi.fn<typeof globalThis.fetch>(async path => /\/(images\/|fixture\/thumb$)/u.test(String(path))
    ? new Response(new Blob(['fixture-image'], { type: 'image/png' })) : Response.json({ version: 0 }));
  vi.stubGlobal('fetch', fetch);

  await readReviewMetadata(token, signal);
  await readReviewAsset(publication, '/scene', signal);
  await readReviewAsset(publication, '/glb', signal);
  await readReviewAsset(publication, '/events', signal);
  await reviewBaseAppearance(publication, signal);
  await reviewBaseImage(publication, 'fixture-hash', signal);
  await reviewDecors(publication, new URLSearchParams({ q: 'sample' }), signal);
  await reviewDecorImage(publication, 'fixture', 'thumb', signal);
  await reviewAppearance(publication, signal);
  await reviewAppearance(publication, signal, { partId: 'side', decorId: 'fixture' });
  await reviewComments(publication, signal);
  await reviewComments(publication, signal, {
    partId: 'side', text: 'Проверочный комментарий', view: { position: [1, 1, 1], target: [0, 0, 0], up: [0, 1, 0], zoom: 1 },
  }, 'fixture-retry');

  expect(fetch.mock.calls.map(([url, init]) => [
    url, init?.method ?? 'GET', new Headers(init?.headers).get('X-PERO-Review-Id'),
    new Headers(init?.headers).get('Idempotency-Key'),
  ])).toEqual([
    ['/api/web/cad/review', 'GET', null, null],
    ['/api/web/cad/review/scene', 'GET', reviewId, null],
    ['/api/web/cad/review/glb', 'GET', reviewId, null],
    ['/api/web/cad/review/events', 'GET', reviewId, null],
    ['/api/web/cad/review/base-appearance', 'GET', reviewId, null],
    ['/api/web/cad/review/base-appearance/images/fixture-hash', 'GET', reviewId, null],
    ['/api/web/cad/review/decors?q=sample', 'GET', reviewId, null],
    ['/api/web/cad/review/decors/fixture/thumb', 'GET', reviewId, null],
    ['/api/web/cad/review/appearance', 'GET', reviewId, null],
    ['/api/web/cad/review/appearance', 'POST', reviewId, null],
    ['/api/web/cad/review/comments', 'GET', reviewId, null],
    ['/api/web/cad/review/comments', 'POST', reviewId, 'fixture-retry'],
  ]);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`);
    expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  }
});

it('412 сообщает активному просмотру о необходимости переподключиться', async () => {
  const { signal } = new AbortController();
  const onAccessFailure = vi.fn();
  const publication = { token, reviewId, signal, onAccessFailure };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Доступна новая публикация.' }, { status: 412 })));

  await expect(readReviewAsset(publication, '/glb', signal)).rejects.toMatchObject({ status: 412 });
  expect(onAccessFailure).toHaveBeenCalledOnce();
  expect(onAccessFailure).toHaveBeenCalledWith(expect.objectContaining({ status: 412 }));
});

it('игнорирует запоздавший отказ после отмены старой публикации', async () => {
  const { signal } = new AbortController();
  const old = new AbortController();
  const onAccessFailure = vi.fn();
  const response = Promise.withResolvers<Response>();
  const publication = { token, reviewId, signal: old.signal, onAccessFailure };
  vi.stubGlobal('fetch', vi.fn(() => response.promise));

  const requested = readReviewAsset(publication, '/glb', signal);
  old.abort();
  response.resolve(Response.json({ error: 'Доступна новая публикация.' }, { status: 412 }));
  await expect(requested).rejects.toMatchObject({ name: 'AbortError' });
  expect(onAccessFailure).not.toHaveBeenCalled();
});
