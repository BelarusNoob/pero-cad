import { ApiError } from './api';
import { readCatalogImage, readDecorBlob } from './decor-assets';
import type { ArchivedAppearance, DecorChange, DecorImageKind } from './decor-assets';
import type { ReviewCamera } from './review-camera';
import type { Decimal, DecorPage } from './types';

export const reviewPath = '/api/web/cad/review';
export type ReviewDrawingResource = '/drawings' | `/drawings/${string}?${string}`
  | '/assembly-documents' | `/assembly-documents/${'view' | 'package'}?${string}`;
type ReviewResource = '/scene' | '/glb' | '/events' | '/source' | '/appearance' | '/comments' | '/stages'
  | `/stages/${string}/photo` | '/base-appearance' | `/base-appearance/images/${string}`
  | ReviewDrawingResource
  | `/decors?${string}` | `/decors/${string}/${DecorImageKind}`;

export type ReviewMode = 'review' | 'embed';
export type ReviewDocuments = { allowOriginal: boolean; allowDrawings: boolean };
export type ReviewMetadata = {
  id: string;
  revisionId: string;
  number: number;
  publishedAt: string;
  name: string;
  allowAppearance: boolean;
  allowComments: boolean;
} & ReviewDocuments;
export type ReviewPublication = {
  token: string;
  reviewId: string;
  signal: AbortSignal;
  mode?: ReviewMode;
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
export type ReviewStage = {
  id: string;
  sequence: number;
  revisionId: string;
  revisionNumber: number;
  label: string;
  comment: string | null;
  priceByn: Decimal | null;
  photo: { mimeType: 'image/png' | 'image/jpeg'; sha256: string } | null;
  createdAt: string;
};
export type ReviewStages = { version: number; stages: ReviewStage[] };
type CommentChange = Pick<ReviewComment, 'partId' | 'text' | 'view'>;
type ReviewWrite = { body: DecorChange | CommentChange; key?: string };

export function reviewBasePath(mode?: ReviewMode) {
  return mode === 'embed' ? '/api/web/cad/embed' : reviewPath;
}

function embedAsset(asset: ReviewResource) {
  return asset === '/scene' || asset === '/glb' || asset === '/events' || asset === '/base-appearance' ||
    asset.startsWith('/base-appearance/images/');
}

async function requestReview(token: string, mode: ReviewMode | undefined, asset: ReviewResource | '', signal: AbortSignal,
  reviewId?: string, change?: ReviewWrite) {
  signal.throwIfAborted();
  const response = await fetch(reviewBasePath(mode) + asset, {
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

export async function readReviewMetadata(token: string, signal: AbortSignal, mode?: ReviewMode): Promise<{ review: ReviewMetadata }> {
  return (await requestReview(token, mode, '', signal)).json();
}

export async function readReviewAsset(publication: ReviewPublication, asset: ReviewResource, signal: AbortSignal, change?: ReviewWrite) {
  if (publication.mode === 'embed' && (change || !embedAsset(asset))) {
    throw new ApiError(403, 'Во встроенном обзоре доступен просмотр модели.');
  }
  const requestSignal = publication.signal === signal ? signal : AbortSignal.any([publication.signal, signal]);
  try {
    return await requestReview(publication.token, publication.mode, asset, requestSignal, publication.reviewId, change);
  } catch (failure) {
    requestSignal.throwIfAborted();
    if (failure instanceof ApiError && failure.status === 412) publication.onAccessFailure(failure);
    throw failure;
  }
}

export function reviewDenied(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status);
}

function originalFilename(disposition: string | null) {
  const header = disposition ?? '';
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]*)/iu.exec(header)?.[1];
  let extended: string | undefined;
  try { extended = encoded && decodeURIComponent(encoded.trim()); } catch { /* Используем обычное имя. */ }
  const ordinary = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/iu.exec(header);
  for (const candidate of [extended, ordinary?.[1] ?? ordinary?.[2]]) {
    const name = candidate?.trim().split(/[\\/]/u).at(-1);
    const model = /^(.*)\.(b3d|skp)$/iu.exec(name ?? '');
    if (!model) continue;
    const stem = model[1].replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '-')
      .replace(/^[. ]+|[. ]+$/gu, '').slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
    if (stem && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(stem)) return `${stem}.${model[2].toLowerCase()}`;
  }
  return 'Исходная модель';
}

export async function readReviewOriginal(publication: ReviewPublication, signal: AbortSignal) {
  const response = await readReviewAsset(publication, '/source', signal);
  const blob = await response.blob();
  publication.signal.throwIfAborted();
  signal.throwIfAborted();
  if (!blob.size || /^(?:application\/(?:problem\+)?json|text\/html)(?:;|$)/iu.test(blob.type)) {
    throw new ApiError(502, 'Сервер не вернул исходник модели.');
  }
  return { blob, filename: originalFilename(response.headers.get('Content-Disposition')) };
}

export async function reviewAppearance(publication: ReviewPublication, signal: AbortSignal, change?: DecorChange): Promise<ReviewAppearance> {
  const response = await readReviewAsset(publication, '/appearance', signal, change && { body: change });
  return response.json();
}

export async function reviewComments(publication: ReviewPublication, signal: AbortSignal, comment?: CommentChange, key?: string): Promise<ReviewComments> {
  const response = await readReviewAsset(publication, '/comments', signal, comment && { body: comment, key });
  return response.json();
}

export async function readReviewStages(publication: ReviewPublication, signal: AbortSignal): Promise<ReviewStages> {
  const response = await readReviewAsset(publication, '/stages', signal);
  const timeline = await response.json() as ReviewStages;
  return { ...timeline, stages: [...timeline.stages].sort((a, b) => b.sequence - a.sequence) };
}

export async function readReviewStagePhoto(publication: ReviewPublication, stageId: string, signal: AbortSignal): Promise<Blob> {
  const response = await readReviewAsset(publication, `/stages/${encodeURIComponent(stageId)}/photo`, signal);
  const type = response.headers.get('Content-Type')?.split(';', 1)[0].toLowerCase();
  if (type !== 'image/png' && type !== 'image/jpeg') throw new ApiError(502, 'Сервер не вернул фотографию.');
  const blob = await response.blob();
  publication.signal.throwIfAborted();
  signal.throwIfAborted();
  if (!blob.size) throw new ApiError(502, 'Сервер не вернул фотографию.');
  return blob;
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
