import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../apps/web/src/api.js';

const endpoint = '/api/web/cad/projects/project/review';
const reviewId = 'published/review';
const review = { id: reviewId, allowOriginal: true, allowDrawings: false };
const embed = { id: 'embed/grant', createdAt: '2026-12-02T08:30:00Z' };
const token = 'A'.repeat(43);

afterEach(() => vi.unstubAllGlobals());

it('показывает настройки доступа к документам и переключатель исходника только при импорте', async () => {
  const [share, importer, planner] = await Promise.all(['CadShare', 'CadImport', 'CadPlanner'].map(name =>
    readFile(new URL(`../../apps/web/src/${name}.tsx`, import.meta.url), 'utf8')));
  expect(share).toMatch(/\{originalDownloadAvailable && <Checkbox\b[^>]*label="Разрешить скачивать исходный файл"/u);
  expect(share).toContain('Разрешить скачивать чертежи');
  expect(share).toContain('Встраивание на сайт');
  expect(importer).toMatch(/<CadShare\b[^>]*\boriginalDownloadAvailable\b/u);
  expect(planner).not.toContain('originalDownloadAvailable');
});

it('сохраняет оба флага текущей публикации и управляет кодом встраивания по отдельному адресу', async () => {
  const { reviewAccessApi } = await import('../../apps/web/src/CadShare.js');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ review }))
    .mockResolvedValueOnce(Response.json({ embed: null }))
    .mockResolvedValueOnce(Response.json({ embed, token }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const path = `${endpoint}/published%2Freview`;

  await expect(reviewAccessApi.setPermissions(endpoint, reviewId, { allowOriginal: true, allowDrawings: false }, signal)).resolves.toEqual(review);
  await expect(reviewAccessApi.readEmbed(endpoint, reviewId, signal)).resolves.toBeNull();
  await expect(reviewAccessApi.createEmbed(endpoint, reviewId, signal)).resolves.toEqual({ embed, token });
  await expect(reviewAccessApi.revokeEmbed(endpoint, reviewId, embed.id, signal)).resolves.toBeUndefined();
  expect(fetch.mock.calls).toEqual([
    [`${path}/permissions`, expect.objectContaining({ method: 'POST', signal,
      body: JSON.stringify({ allowOriginal: true, allowDrawings: false }) })],
    [`${path}/embed`, expect.objectContaining({ cache: 'no-store', signal })],
    [`${path}/embed`, expect.objectContaining({ method: 'POST', signal })],
    [`${path}/embed/embed%2Fgrant`, expect.objectContaining({ method: 'DELETE', signal })],
  ]);
});

it('сохраняет 409 при повторной выдаче кода для обновления метаданных владельца', async () => {
  const { reviewAccessApi } = await import('../../apps/web/src/CadShare.js');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: 'Встраивание уже активно.' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const result = reviewAccessApi.createEmbed(endpoint, reviewId, new AbortController().signal);
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status: 409 });
});

it('собирает iframe только с корректным ключом встраивания во фрагменте доверенного URL', async () => {
  const { reviewEmbedCode } = await import('../../apps/web/src/CadShare.js');
  const code = reviewEmbedCode(token, 'https://cad.example.test/?cad=one#review=guest-key');
  expect(code).toContain(`<iframe src="https://cad.example.test/api/web/embed#embed=${token}"`);
  expect(code).toContain('referrerpolicy="no-referrer"');
  expect(code).not.toContain('guest-key');
  expect(reviewEmbedCode(`${token.slice(1)}"`, 'https://cad.example.test')).toBeUndefined();
  expect(reviewEmbedCode(`${token.slice(1)}_`, 'https://cad.example.test')).toBeUndefined();
  expect(reviewEmbedCode(token, 'javascript:example')).toBeUndefined();
  expect(reviewEmbedCode(token, 'https://a:b@cad.example.test')).toBeUndefined();
});

it('сохраняет локальный iframe после перепубликации только для подтверждённого действующего ключа', async () => {
  const { confirmedEmbedCode } = await import('../../apps/web/src/CadShare.js');
  const issued = { embedId: embed.id, code: '<iframe src="https://cad.example.test/api/web/embed#embed=example"></iframe>' };
  expect(confirmedEmbedCode(issued, embed)).toBe(issued);
  expect(confirmedEmbedCode(issued, { ...embed, id: 'another-grant' })).toBeUndefined();
  expect(confirmedEmbedCode(issued, null)).toBeUndefined();
  expect(confirmedEmbedCode(undefined, embed)).toBeUndefined();
});
