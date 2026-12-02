import { ApiError, json, request } from './api';

export type CadProjectSummary = { id: string; kind: 'import'; name: string; updatedAt: string; status: 'queued' | 'running' | 'ready' | 'failed' };
export type CadLibraryFolder = { id: string; name: string; parentId: string | null };
export type CadLibraryProjectFields = { folderId: string | null; orderNumber: string | null; priceByn: string | null };
export type CadLibraryProject = CadProjectSummary & CadLibraryProjectFields;
export type CadLibrary = { folders: CadLibraryFolder[]; projects: CadLibraryProject[]; available: boolean };
type FolderFields = { name: string; parentId: string | null };
const library = '/cad/library';

export function cadPriceByn(value: string) {
  if (!value.trim()) return null;
  const parsed = /^(\d{1,10})(?:[.,](\d{1,2}))?$/u.exec(value.trim());
  if (!parsed) throw new ApiError(400, 'Укажите сумму в BYN с точностью до двух знаков после запятой.');
  return `${parsed[1].replace(/^0+(?=\d)/u, '')}.${(parsed[2] ?? '').padEnd(2, '0')}`;
}

export function missingCadRoute(failure: unknown) {
  return failure instanceof ApiError && failure.status === 404 &&
    (/^not found$/iu.test(failure.message) || failure.message === 'Сервис временно недоступен.');
}

export const cadLibraryApi = {
  async list({ q, folder }: { q: string; folder?: string }, signal: AbortSignal): Promise<CadLibrary> {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (folder) params.set('folder', folder);
    try {
      const result = await request<Omit<CadLibrary, 'available'>>(library + (params.size ? '?' + params : ''), { signal, redirect: 'error' });
      return { ...result, available: true };
    } catch (failure) {
      signal.throwIfAborted();
      if (!missingCadRoute(failure)) throw failure;
      const { projects } = await request<{ projects: CadProjectSummary[] }>('/cad/projects', { signal, redirect: 'error' });
      const query = q.toLocaleLowerCase('ru');
      return { folders: [], available: false, projects: projects
        .filter(project => project.name.toLocaleLowerCase('ru').includes(query))
        .map(project => ({ ...project, folderId: null, orderNumber: null, priceByn: null })) };
    }
  },
  async createFolder(values: FolderFields, signal: AbortSignal) {
    return (await request<{ folder: CadLibraryFolder }>(library + '/folders', { ...json(values), signal, redirect: 'error' })).folder;
  },
  async updateFolder(id: string, values: Partial<FolderFields>, signal: AbortSignal) {
    return (await request<{ folder: CadLibraryFolder }>(library + '/folders/' + encodeURIComponent(id),
      { ...json(values), signal, redirect: 'error' })).folder;
  },
  async project(id: string, signal: AbortSignal) {
    return (await request<{ project: CadLibraryProject }>(library + '/projects/' + encodeURIComponent(id),
      { signal, redirect: 'error' })).project;
  },
  async updateProject(id: string, values: Partial<CadLibraryProjectFields>, signal: AbortSignal) {
    return (await request<{ project: CadLibraryProject }>(library + '/projects/' + encodeURIComponent(id),
      { ...json(values), signal, redirect: 'error' })).project;
  },
};
