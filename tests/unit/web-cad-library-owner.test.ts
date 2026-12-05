import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('показывает библиотеку в импорте и этапы только в действующем обзоре', async () => {
  const [importer, share] = await Promise.all(['CadImport', 'CadShare'].map(name =>
    readFile(new URL(`../../apps/web/src/${name}.tsx`, import.meta.url), 'utf8')));
  expect(importer.includes('<CadLibrary')).toBe(true);
  expect(share).toMatch(/\{active && <Stack\b[^>]*>\s*<Accordion\b[\s\S]*?<\/Accordion>\s*<CadReviewStages\b[^>]*\breviewId=\{active\.id\}[^>]*\/>\s*<\/Stack>\}/u);
});

it('передаёт папку, поиск и точную сумму заказа отдельно от модели', async () => {
  const { cadLibraryApi, cadPriceByn } = await import('../../apps/web/src/cad-library-api.js');
  const { signal } = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async url => Response.json(String(url).includes('?') ? { folders: [], projects: [] }
    : { project: { id: 'm', folderId: null, orderNumber: 'В-012', priceByn: '9999999999.99' } }));
  vi.stubGlobal('fetch', fetch);

  await cadLibraryApi.list({ q: 'стол %', folder: 'unfiled' }, signal);
  await cadLibraryApi.updateProject('m', { folderId: null, orderNumber: 'В-012', priceByn: cadPriceByn('9999999999,99') }, signal);
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.body])).toEqual([
    ['/api/web/cad/library?q=%D1%81%D1%82%D0%BE%D0%BB+%25&folder=unfiled', 'GET', undefined],
    ['/api/web/cad/library/projects/m', 'POST', JSON.stringify({ folderId: null, orderNumber: 'В-012', priceByn: '9999999999.99' })],
  ]);
});

it('публикует этап с фото в существующей публикации и сохраняет ключ повтора', async () => {
  const { cadReviewStagesApi } = await import('../../apps/web/src/cad-review-stages-api.js');
  const { signal } = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ stages: [], version: 1 }));
  vi.stubGlobal('fetch', fetch);
  const photo = new File(['mock jpeg bytes'], 'fixture.jpeg', { type: 'image/jpeg' });

  await cadReviewStagesApi.publish('p', 'active', { label: 'Детали готовы', comment: 'Готовы к выезду', priceByn: '12.30', photo },
    'fixture-idempotency', signal);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('/api/web/cad/projects/p/review/active/stages');
  expect(init?.method).toBe('POST');
  expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('fixture-idempotency');
  const form = init?.body as FormData;
  expect([...form.keys()]).toEqual(['label', 'comment', 'priceByn', 'photo']);
  expect(form.get('priceByn')).toBe('12.30');
  expect((form.get('photo') as File).name).toBe(photo.name);
});

it('сохраняет ошибку входа при чтении библиотеки', async () => {
  const { cadLibraryApi } = await import('../../apps/web/src/cad-library-api.js');
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: 'Войдите в PERO CAD.' }, { status: 401 }));
  vi.stubGlobal('fetch', fetch);

  await expect(cadLibraryApi.list({ q: '' }, new AbortController().signal)).rejects.toMatchObject({ status: 401 });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/cad/library']);
});
