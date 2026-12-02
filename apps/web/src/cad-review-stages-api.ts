import { request } from './api';

export const maxStagePhotoSize = 8 * 1024 * 1024;
export const stagePhotoTypes = ['image/png', 'image/jpeg'] as const;
export type CadReviewStage = {
  id: string;
  sequence: number;
  revisionId: string;
  revisionNumber: number;
  label: string;
  comment: string | null;
  priceByn: string | null;
  photo: { mimeType: string; sha256: string } | null;
  createdAt: string;
};
export type CadReviewStagesSnapshot = { stages: CadReviewStage[]; version: number };
export type CadStageDraft = { label: string; comment?: string; priceByn?: string; photo?: File };

function stagesPath(projectId: string, reviewId: string) {
  return `/cad/projects/${encodeURIComponent(projectId)}/review/${encodeURIComponent(reviewId)}/stages`;
}

export const cadReviewStagesApi = {
  list(projectId: string, reviewId: string, signal: AbortSignal) {
    return request<CadReviewStagesSnapshot>(stagesPath(projectId, reviewId), { signal, redirect: 'error' });
  },
  publish(projectId: string, reviewId: string, draft: CadStageDraft, key: string, signal: AbortSignal) {
    const body = new FormData();
    body.append('label', draft.label);
    if (draft.comment) body.append('comment', draft.comment);
    if (draft.priceByn !== undefined) body.append('priceByn', draft.priceByn);
    if (draft.photo) body.append('photo', draft.photo);
    return request<CadReviewStagesSnapshot>(stagesPath(projectId, reviewId), {
      method: 'POST', headers: { 'Idempotency-Key': key }, body, signal, redirect: 'error',
    });
  },
  photoUrl(projectId: string, reviewId: string, stageId: string) {
    return `/api/web${stagesPath(projectId, reviewId)}/${encodeURIComponent(stageId)}/photo`;
  },
};
