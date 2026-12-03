import type { AssemblyFeedbackHistory, AssemblyFeedbackReceipt, AssemblyProjectFeedback } from '../../../packages/web-model/src/assembly-feedback-contract';
import { json, request } from './api';
import type { AssemblyFeedbackTarget, QueuedAssemblyFeedback } from './assembly-feedback-sync';

const policy = { redirect: 'error', mode: 'same-origin' } as const;
const encode = encodeURIComponent;

function assignmentFeedback(target: AssemblyFeedbackTarget, projectId?: string) {
  const prefix = projectId ? `/cad/projects/${encode(projectId)}` : '/assembly';
  return `${prefix}/assignments/${encode(target.assignmentId)}/revisions/${encode(target.revisionId)}/feedback`;
}

function page(path: string, before?: string) { return before ? `${path}?${new URLSearchParams({ before })}` : path; }

export const assemblyFeedbackApi = {
  async send(entry: QueuedAssemblyFeedback, signal: AbortSignal) {
    const body = entry.kind === 'comment' ? { operationId: entry.operationId, kind: entry.kind, text: entry.text }
      : { operationId: entry.operationId, kind: entry.kind };
    const receipt = await request<AssemblyFeedbackReceipt>(assignmentFeedback(entry), { ...policy, ...json(body), signal });
    if (receipt.operationId !== entry.operationId || receipt.assignmentId !== entry.assignmentId ||
      receipt.revisionId !== entry.revisionId || receipt.kind !== entry.kind || !Number.isFinite(Date.parse(receipt.createdAt))) {
      throw new Error('Сервис вернул подтверждение другой операции.');
    }
  },
  async assignment(target: AssemblyFeedbackTarget, signal: AbortSignal, projectId?: string, before?: string) {
    const history = await request<AssemblyFeedbackHistory>(page(assignmentFeedback(target, projectId), before), { ...policy, signal });
    if (history.assignmentId !== target.assignmentId || history.revisionId !== target.revisionId) {
      throw new Error('Сервис вернул замечания другой редакции.');
    }
    return history;
  },
  project(projectId: string, revisionId: string, signal: AbortSignal, before?: string) {
    const path = `/cad/projects/${encode(projectId)}/revisions/${encode(revisionId)}/assembly-feedback`;
    return request<AssemblyProjectFeedback>(page(path, before), { ...policy, signal });
  },
};
