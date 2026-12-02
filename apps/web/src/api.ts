import type { AssemblerSummary, DecorPage, FailedTurn, ModelCatalog, Project, ProjectSummary, ReviewSubmission, Session } from './types';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/web${path}`, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw new ApiError(response.status, typeof data?.error === 'string' ? data.error : 'Сервис временно недоступен.');
  }
  return data as T;
}

export function json(body: unknown, idempotencyKey?: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
    },
    body: JSON.stringify(body),
  };
}

export const api = {
  session: (signal?: AbortSignal) => request<Session>('/session', { signal }),
  signIn: (token: string) => request<Session>('/session', json({ token })),
  signInWithPassword: (email: string, password: string) => request<Session>('/session', json({ email, password })),
  signOut: () => request<Session>('/session', { method: 'DELETE' }),
  requestRegistration: (email: string, organizationName: string) =>
    request<{ accepted: true }>('/registration', json({ email, organizationName })),
  confirmRegistration: (token: string, password: string) =>
    request<{ confirmed: true }>('/registration/confirm', json({ token, password })),
  assemblers: (signal?: AbortSignal) => request<{ assemblers: AssemblerSummary[] }>('/assemblers', { signal }),
  createAssembler: (email: string, temporaryPassword: string, signal?: AbortSignal) =>
    request<{ assembler: AssemblerSummary }>('/assemblers', { ...json({ email, temporaryPassword }), signal }),
  setAssemblerTemporaryPassword: (id: string, temporaryPassword: string, signal?: AbortSignal) =>
    request<{ assembler: AssemblerSummary }>(`/assemblers/${encodeURIComponent(id)}/temporary-password`, {
      ...json({ temporaryPassword }), signal,
    }),
  changeAccountPassword: (currentPassword: string, newPassword: string, signal?: AbortSignal) =>
    request<Session>('/account/password', { ...json({ currentPassword, newPassword }), signal }),
  list: (signal?: AbortSignal) => request<{ projects: ProjectSummary[] }>('/projects', { signal }),
  project: (id: string, signal?: AbortSignal) => request<{ project: Project }>(`/projects/${encodeURIComponent(id)}`, { signal }),
  create: (name: string) => request<{ project: Project }>('/projects', json({ name })),
  demo: () => request<{ project: Project }>('/demo', { method: 'POST' }),
  models: (signal?: AbortSignal) => request<ModelCatalog>('/models', { signal }),
  send: (id: string, message: string, files: File[], key: string, modelId?: string, review?: ReviewSubmission) => {
    const path = `/projects/${encodeURIComponent(id)}/messages`;
    if (modelId && !files.length && !review) return request<{ project: Project }>(path, json({ text: message, modelId }, key));
    const form = new FormData();
    form.append('text', message);
    if (modelId) form.append('modelId', modelId);
    if (review) {
      form.append('reviewId', review.reviewId);
      form.append('reviewVersion', String(review.reviewVersion));
      form.append('reviewAction', review.reviewAction);
    }
    for (const file of files) form.append('images', file);
    return request<{ project: Project }>(path, {
      method: 'POST',
      body: form,
      headers: { 'Idempotency-Key': key },
    });
  },
  retryTurn: (id: string, { turnId, generation }: FailedTurn) =>
    request<{ project: Project }>(`/projects/${encodeURIComponent(id)}/turns/${encodeURIComponent(turnId)}/retry`, json({ generation })),
  changeMaterial: (id: string, baseRevisionId: string, fromId: string, toId: string, key: string) =>
    request<{ project: Project }>(`/projects/${encodeURIComponent(id)}/materials`, json({ baseRevisionId, fromId, toId }, key)),
  listDecors: (query: { category?: string; brand?: string; q?: string; offset?: number; limit?: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(name, String(value));
    }
    const suffix = params.size ? `?${params.toString()}` : '';
    return request<DecorPage>(`/decors${suffix}`, { signal });
  },
  applyAppearance: (id: string, baseRevisionId: string, partIds: string[], decorId: string | null, key: string) =>
    request<{ project: Project }>(`/projects/${encodeURIComponent(id)}/appearance`, json({ baseRevisionId, partIds, decorId }, key)),
};

export function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Нет связи с сервисом. Повторите попытку.';
}

export function unconfirmedResponse(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status < 300 || error.status === 408 || error.status >= 500;
}

// The workspace also runs on private HTTP origins, where randomUUID is unavailable.
export function actionKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}
