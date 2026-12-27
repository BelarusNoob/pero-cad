import { ApiError, json, request } from './api';
import { approvalKey } from './approval3d-api';
import type { PhotoModel } from './approval3d-api';
import { checkedJob } from './approval3d-engineering-files';

export type Measurements = NonNullable<PhotoModel['revision']['actual']>;
export type Details = Partial<Record<'panels' | 'hardware' | 'connections' | 'drilling', string>>;
export type DecisionInput = {
  order: string;
  mode: 'reference' | 'parameters';
  confirmed: boolean;
  measurements?: Measurements;
  referenceSha256?: string;
  material?: { uid: number; expected: string };
  details?: Details;
  comment?: string;
};
export type Decision = DecisionInput & {
  id: string; revisionId: string; number: number; createdAt: string; questions: string[];
};
export type Decisions = { current: Decision | null; history: Decision[]; releaseAllowed: false };

function path(project: PhotoModel) {
  return '/approval3d/projects/' + encodeURIComponent(project.id) + '/revisions/' +
    encodeURIComponent(project.revision.id) + '/engineering';
}

export async function decisions(project: PhotoModel, signal: AbortSignal,
  change?: { input: DecisionInput; expectedDecisionId: string | null; key: string }) {
  const init = change && json({ ...change.input, expectedDecisionId: change.expectedDecisionId }, approvalKey(change.key));
  const result = await request<Decisions>(path(project), { ...init, signal, redirect: 'error' });
  if (result.releaseAllowed !== false || result.history.some(item => item.revisionId !== project.revision.id) ||
      result.current?.id !== result.history[0]?.id || (result.current && result.current.revisionId !== project.revision.id)) {
    throw new Error();
  }
  return result;
}

export async function readJob(project: PhotoModel, current: Decision, signal: AbortSignal) {
  const value = await request<unknown>(path(project) + '/' + encodeURIComponent(current.id) + '/job',
    { signal, redirect: 'error' });
  try {
    return checkedJob(value, current);
  } catch {
    throw new ApiError(409, 'Задание не соответствует решению.');
  }
}
