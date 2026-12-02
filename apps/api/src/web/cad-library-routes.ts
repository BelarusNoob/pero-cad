import type { FastifyInstance, FastifyRequest } from 'fastify';
import { cadPriceByn, type CadLibraryStore } from './cad-library-store.js';
import { WebError } from './types.js';
import { id, stringValue } from './web-input.js';

type LibraryRoutes = {
  store: CadLibraryStore;
  requireOwner: (request: FastifyRequest) => Promise<string>;
};
type FolderInput = { name?: unknown; parentId?: unknown };
type ProjectInput = { folderId?: unknown; orderNumber?: unknown; priceByn?: unknown };
type Params = { id: string };

function folderChangeId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  return id(stringValue(value, 'папку', 36), 'Папка не найдена.');
}

function folderFilter(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === 'unfiled') return null;
  return id(stringValue(value, 'папку', 36), 'Папка не найдена.');
}

function searchText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 120 || value.includes('\u0000')) {
    throw new WebError(400, 'Укажите запрос длиной до 120 символов.');
  }
  return value.trim() || undefined;
}

export function registerCadLibraryRoutes(app: FastifyInstance, { store, requireOwner }: LibraryRoutes) {
  app.get<{ Querystring: { q?: unknown; folder?: unknown } }>('/cad/library', async request => {
    const owner = await requireOwner(request);
    return store.list(owner, { q: searchText(request.query.q), folderId: folderFilter(request.query.folder) });
  });

  const folders = '/cad/library/folders';
  app.post<{ Body: FolderInput }>(folders, { bodyLimit: 4096 }, async (request, reply) => {
    const owner = await requireOwner(request);
    const name = stringValue(request.body?.name, 'название папки', 120);
    const folder = await store.createFolder(owner, name, folderChangeId(request.body?.parentId));
    return reply.code(201).send({ folder });
  });

  app.post<{ Params: Params; Body: FolderInput }>(folders + '/:id', { bodyLimit: 4096 }, async request => {
    const owner = await requireOwner(request);
    const folderId = id(request.params.id, 'Папка не найдена.');
    const { name, parentId } = request.body ?? {};
    if (name === undefined && parentId === undefined) throw new WebError(400, 'Укажите название или родительскую папку.');
    return { folder: await store.updateFolder(owner, folderId, {
      name: name === undefined ? undefined : stringValue(name, 'название папки', 120),
      parentId: folderChangeId(parentId),
    }) };
  });

  app.delete<{ Params: Params }>(folders + '/:id', async (request, reply) => {
    await store.deleteFolder(await requireOwner(request), id(request.params.id, 'Папка не найдена.'));
    return reply.code(204).send();
  });

  const projectPath = '/cad/library/projects/:id';
  app.get<{ Params: Params }>(projectPath, async request => ({
    project: await store.project(await requireOwner(request), id(request.params.id, 'Проект не найден.')),
  }));

  app.post<{ Params: Params; Body: ProjectInput }>(projectPath, { bodyLimit: 4096 }, async request => {
    const owner = await requireOwner(request);
    const projectId = id(request.params.id, 'Проект не найден.');
    const { folderId, orderNumber, priceByn } = request.body ?? {};
    if (folderId === undefined && orderNumber === undefined && priceByn === undefined) {
      throw new WebError(400, 'Укажите папку, номер заказа или сумму в BYN.');
    }
    return { project: await store.updateProject(owner, projectId, {
      folderId: folderChangeId(folderId),
      orderNumber: orderNumber === undefined || orderNumber === null ? orderNumber : stringValue(orderNumber, 'номер заказа', 120),
      priceByn: priceByn === undefined ? undefined : cadPriceByn(priceByn),
    }) };
  });
}
