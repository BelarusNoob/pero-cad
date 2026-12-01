import { ApiError } from './api';
import type { ReviewCamera } from './review-camera';
import type { ReviewSurfaceTexture } from './review-materials';
import type { DecorPage } from './types';

export const reviewPath = '/api/web/cad/review';
export type ReviewDecorImage = 'thumb' | 'texture';
type ReviewResource = '' | '/scene' | '/glb' | '/events' | '/appearance' | '/comments' | `/decors?${string}` | `/decors/${string}/${ReviewDecorImage}`;

export type ReviewAppearance = { version: number; overrides: { partId: string; decorId: string }[] };
export type ReviewComment = {
  id: string;
  partId: string;
  partName: string;
  text: string;
  view: ReviewCamera;
  createdAt: string;
};
export type ReviewComments = { version: number; comments: ReviewComment[] };
type DecorChange = { partId: string; decorId: string | null };
type CommentChange = Pick<ReviewComment, 'partId' | 'text' | 'view'>;
type ReviewWrite = { body: DecorChange | CommentChange; key?: string };

export async function readReviewAsset(token: string, asset: ReviewResource, signal: AbortSignal, change?: ReviewWrite) {
  const response = await fetch(reviewPath + asset, {
    signal, credentials: 'omit', mode: 'same-origin', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(asset === '/events' && { Accept: 'text/event-stream' }),
      ...(change && { 'Content-Type': 'application/json' }),
      ...(change?.key && { 'Idempotency-Key': change.key }),
    },
    ...(change && { method: 'POST', body: JSON.stringify(change.body) }),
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
  const response = await readReviewAsset(token, '/appearance', signal, change && { body: change });
  return response.json();
}

export async function reviewComments(token: string, signal: AbortSignal, comment?: CommentChange, key?: string): Promise<ReviewComments> {
  const response = await readReviewAsset(token, '/comments', signal, comment && { body: comment, key });
  return response.json();
}

export async function reviewDecors(token: string, filters: URLSearchParams, signal: AbortSignal): Promise<DecorPage> {
  const response = await readReviewAsset(token, `/decors?${filters.toString()}`, signal);
  return response.json();
}

function readTextureTransform(headers: Headers): Omit<ReviewSurfaceTexture, 'url'> {
  const number = (header: string) => {
    const value = headers.get(header)?.trim();
    return value ? Number(value) : NaN;
  };
  const scaleMm = number('X-Pero-Repeat-X-Mm');
  const scaleMmY = number('X-Pero-Repeat-Y-Mm');
  const rotationDeg = number('X-Pero-Rotation-Deg');
  if (!Number.isFinite(scaleMm) || scaleMm <= 0 ||
      !Number.isFinite(scaleMmY) || scaleMmY <= 0 || !Number.isFinite(rotationDeg)) {
    throw new Error('Неверные параметры рисунка декора.');
  }
  return { scaleMm, scaleMmY, rotationDeg };
}

export async function reviewDecorImage(token: string, decorId: string, kind: ReviewDecorImage, signal: AbortSignal) {
  const response = await readReviewAsset(token, `/decors/${encodeURIComponent(decorId)}/${kind}`, signal);
  const image = await response.blob();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) throw new Error('Изображение декора недоступно.');
  const transform = kind === 'texture' ? readTextureTransform(response.headers) : undefined;
  return { image, transform };
}
