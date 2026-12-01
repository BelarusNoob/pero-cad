import { ApiError } from './api';
import type { DecorPage } from './types';

export const reviewPath = '/api/web/cad/review';
export type ReviewDecorImage = 'thumb' | 'texture';
type ReviewResource = '' | '/scene' | '/glb' | '/events' | '/appearance' | `/decors?${string}` | `/decors/${string}/${ReviewDecorImage}`;

export type ReviewAppearance = { version: number; overrides: { partId: string; decorId: string }[] };
type DecorChange = { partId: string; decorId: string | null };

export async function readReviewAsset(token: string, asset: ReviewResource, signal: AbortSignal, change?: DecorChange) {
  const response = await fetch(reviewPath + asset, {
    signal, credentials: 'omit', mode: 'same-origin', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(asset === '/events' && { Accept: 'text/event-stream' }),
      ...(change && { 'Content-Type': 'application/json' }),
    },
    ...(change && { method: 'POST', body: JSON.stringify(change) }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

export function reviewDenied(failure: unknown) {
  return failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status);
}

export async function reviewAppearance(token: string, signal: AbortSignal, change?: DecorChange): Promise<ReviewAppearance> {
  const response = await readReviewAsset(token, '/appearance', signal, change);
  return response.json();
}

export async function reviewDecors(token: string, filters: URLSearchParams, signal: AbortSignal): Promise<DecorPage> {
  const response = await readReviewAsset(token, `/decors?${filters.toString()}`, signal);
  return response.json();
}

export async function reviewDecorImage(token: string, decorId: string, kind: ReviewDecorImage, signal: AbortSignal): Promise<Blob> {
  const response = await readReviewAsset(token, `/decors/${encodeURIComponent(decorId)}/${kind}`, signal);
  const image = await response.blob();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) throw new Error('Изображение декора недоступно.');
  return image;
}
