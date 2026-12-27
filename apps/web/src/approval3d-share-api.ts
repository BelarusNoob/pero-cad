import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { ApiError, json, request } from './api';
import { approvalKey } from './approval3d-api';

export type PhotoComment = { id: string; author: string; text: string; createdAt: string };
export type PhotoComments = { comments: PhotoComment[] };
export type Publication = PhotoComments & { revisionId: string; active: boolean; shareId: string | null };
export type IssuedLink = { revisionId: string; shareId: string; token: string };
export type GuestModel = PhotoComments & { name: string; number: number; scene: ApprovalScene };

function sharePath(projectId: string) {
  return '/approval3d/projects/' + encodeURIComponent(projectId) + '/share';
}

export function readPublication(projectId: string, revisionId: string, signal: AbortSignal) {
  return request<Publication>(sharePath(projectId) + '?' + new URLSearchParams({ revisionId }), { signal });
}

export function issueLink(projectId: string, revisionId: string, shareId: string | null, signal: AbortSignal) {
  return request<IssuedLink>(sharePath(projectId), { ...json({ revisionId, shareId }), signal });
}

export function revokeLink(projectId: string, revisionId: string, shareId: string, signal: AbortSignal) {
  const query = new URLSearchParams({ revisionId, shareId });
  return request<Publication>(sharePath(projectId) + '?' + query, { method: 'DELETE', signal });
}

async function guestRequest<T>(path: '' | '/comments', token: string, signal: AbortSignal, init?: RequestInit) {
  try {
    return await request<T>('/approval3d/guest' + path, {
      ...init, signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { ...init?.headers, 'X-Pero-Approval-Token': token },
    });
  } catch (error) {
    // Для общих хуков чтения и записи 401 означает окончание доступа.
    if (error instanceof ApiError && [403, 404, 410].includes(error.status)) throw new ApiError(401, 'Ссылка недоступна.');
    throw error;
  }
}

export function guestModel(token: string, signal: AbortSignal) {
  return guestRequest<GuestModel>('', token, signal);
}

export function guestComments(token: string, signal: AbortSignal) {
  return guestRequest<PhotoComments>('/comments', token, signal);
}

export function addGuestComment(token: string, comment: { author: string; text: string }, key: string, signal: AbortSignal) {
  return guestRequest<PhotoComments>('/comments', token, signal, json(comment, approvalKey(key)));
}
