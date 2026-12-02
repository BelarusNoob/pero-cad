import { afterEach, describe, expect, it, vi } from 'vitest';
import { readReviewStagePhoto, readReviewStages, type ReviewPublication } from '../../apps/web/src/review-api.js';

const reviewId = 'c65af472-35d1-438a-8217-bd34d0bc7b33';
const stageId = '378d0818-58d0-4510-80a6-18783740fa7d';
const signal = new AbortController().signal;
const publication: ReviewPublication = { token: 't'.repeat(43), reviewId, signal, onAccessFailure: vi.fn() };

afterEach(() => vi.unstubAllGlobals());

describe('этапы гостевого согласования', () => {
  it('передаёт ключ публикации и не прикладывает веб-сессию', async () => {
    const data = { stages: [], version: 0 };
    const fetch = vi.fn(async () => Response.json(data));
    vi.stubGlobal('fetch', fetch);
    await expect(readReviewStages(publication, signal)).resolves.toEqual(data);
    expect(fetch).toHaveBeenCalledWith('/api/web/cad/review/stages', expect.objectContaining({
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { Authorization: `Bearer ${publication.token}`, 'X-PERO-Review-Id': reviewId },
    }));
  });

  it('читает снимок из того же обзора и отклоняет ответ другого типа', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('изображение', { headers: { 'Content-Type': 'image/png' } }))
      .mockResolvedValueOnce(Response.json({ message: 'не изображение' }));
    vi.stubGlobal('fetch', fetch);
    await expect(readReviewStagePhoto(publication, stageId, signal)).resolves.toMatchObject({ type: 'image/png' });
    expect(fetch).toHaveBeenCalledWith(`/api/web/cad/review/stages/${stageId}/photo`, expect.objectContaining({
      headers: expect.objectContaining({ 'X-PERO-Review-Id': reviewId }),
    }));
    await expect(readReviewStagePhoto(publication, stageId, signal)).rejects.toMatchObject({ status: 502 });
  });

  it('ограничивает чтение этапов обычной гостевой ссылкой', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const embed = { ...publication, mode: 'embed' as const };
    await expect(readReviewStages(embed, signal)).rejects.toMatchObject({ status: 403 });
    await expect(readReviewStagePhoto(embed, stageId, signal)).rejects.toMatchObject({ status: 403 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('показывает последним опубликованный этап первым в порядке отображения', async () => {
    const first = { id: stageId, sequence: 1, label: 'Эскиз', priceByn: '1250.40' };
    const latest = { id: reviewId, sequence: 2, label: 'Готово', priceByn: '1500.25' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ version: 2, stages: [first, latest] })));
    await expect(readReviewStages(publication, signal)).resolves.toEqual({ version: 2, stages: [latest, first] });
  });
});
