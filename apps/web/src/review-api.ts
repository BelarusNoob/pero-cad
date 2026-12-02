import { ApiError } from './api';
import { readCatalogImage, readDecorBlob } from './decor-assets';
import type { ArchivedAppearance, DecorChange, DecorImageKind } from './decor-assets';
import type { ReviewCamera } from './review-camera';
import type { DecorPage } from './types';

export const reviewPath = '/api/web/cad/review';
type ReviewResource = '/scene' | '/glb' | '/events' | '/appearance' | '/comments' | '/base-appearance' | `/base-appearance/images/${string}` | `/decors?${string}` | `/decors/${string}/${DecorImageKind}`;

export type ReviewMetadata = {
  id: string;
  revisionId: string;
  number: number;
  publishedAt: string;
  name: string;
  allowAppearance: boolean;
  allowComments: boolean;
};
export type ReviewPublication = {
  token: string;
  reviewId: string;
  signal: AbortSignal;
  onAccessFailure: (failure: ApiError) => void;
};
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
type CommentChange = Pick<ReviewComment, 'partId' | 'text' | 'view'>;
type ReviewWrite = { body: DecorChange | CommentChange; key?: string };

async function requestReview(token: string, asset: ReviewResource | '', signal: AbortSignal, reviewId?: string, change?: ReviewWrite) {
  signal.throwIfAborted();
  const response = await fetch(reviewPath + asset, {
    signal, credentials: 'omit', mode: 'same-origin', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(reviewId !== undefined && { 'X-PERO-Review-Id': reviewId }),
      ...(asset === '/events' && { Accept: 'text/event-stream' }),
      ...(change && { 'Content-Type': 'application/json' }),
      ...(change?.key && { 'Idempotency-Key': change.key }),
    },
    ...(change && { method: 'POST', body: JSON.stringify(change.body) }),
  });
  signal.throwIfAborted();
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    signal.throwIfAborted();
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

export async function readReviewMetadata(token: string, signal: AbortSignal): Promise<{ review: ReviewMetadata }> {
  return (await requestReview(token, '', signal)).json();
}

export async function readReviewAsset(publication: ReviewPublication, asset: ReviewResource, signal: AbortSignal, change?: ReviewWrite) {
  const requestSignal = publication.signal === signal ? signal : AbortSignal.any([publication.signal, signal]);
  try {
    return await requestReview(publication.token, asset, requestSignal, publication.reviewId, change);
  } catch (failure) {
    requestSignal.throwIfAborted();
    if (failure instanceof ApiError && failure.status === 412) publication.onAccessFailure(failure);
    throw failure;
  }
}

export function reviewDenied(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status);
}

export async function reviewAppearance(publication: ReviewPublication, signal: AbortSignal, change?: DecorChange): Promise<ReviewAppearance> {
  const response = await readReviewAsset(publication, '/appearance', signal, change && { body: change });
  return response.json();
}

export async function reviewComments(publication: ReviewPublication, signal: AbortSignal, comment?: CommentChange, key?: string): Promise<ReviewComments> {
  const response = await readReviewAsset(publication, '/comments', signal, comment && { body: comment, key });
  return response.json();
}

export async function reviewDecors(publication: ReviewPublication, filters: URLSearchParams, signal: AbortSignal): Promise<DecorPage> {
  const response = await readReviewAsset(publication, `/decors?${filters.toString()}`, signal);
  return response.json();
}

export async function reviewDecorImage(publication: ReviewPublication, decorId: string, kind: DecorImageKind, signal: AbortSignal) {
  const response = await readReviewAsset(publication, `/decors/${encodeURIComponent(decorId)}/${kind}`, signal);
  return readCatalogImage(response, kind);
}

export async function reviewBaseAppearance(publication: ReviewPublication, signal: AbortSignal): Promise<ArchivedAppearance> {
  return (await readReviewAsset(publication, '/base-appearance', signal)).json();
}

export async function reviewBaseImage(publication: ReviewPublication, hash: string, signal: AbortSignal) {
  return { image: await readDecorBlob(await readReviewAsset(publication, `/base-appearance/images/${encodeURIComponent(hash)}`, signal)) };
}
