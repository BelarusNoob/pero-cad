import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseCadLabelKey } from '../../../../packages/web-model/src/cad-label-key.js';
import { createCadOffcutLabels, createCadPartLabels } from '../../../../packages/web-model/src/cad-labels.js';
import type { CadLabelIndex, CadLabelLookup } from '../../../../packages/web-model/src/cad-label-types.js';
import { createCuttingSource } from '../../../../packages/web-model/src/cutting-source.js';
import type { CuttingDraft } from '../../../../packages/web-model/src/cutting-types.js';
import type { CadAssemblyStore } from './cad-assembly-store.js';
import type { CadCuttingStore } from './cad-cutting-store.js';
import { drawingHeaders } from './cad-drawing-files.js';
import { staleCuttingLabelVersion, type CadLabelStore } from './cad-label-store.js';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type Params = { projectId: string; revisionId: string };
type LabelParams = Params & { prefix: string; hash: string };
type Reader = { kind: 'owner'; ownerKey: string } | { kind: 'assembler'; sessionHash: string };
type CadLabelRoutes = {
  cad: CadStore;
  cutting: CadCuttingStore;
  labels: CadLabelStore;
  assembly: CadAssemblyStore;
  requireOwner: (request: FastifyRequest) => Promise<string>;
  requireReader: (request: FastifyRequest) => Promise<Reader>;
};

const issueInput = z.object({ cuttingVersion: z.number().int().min(1).max(2_147_483_647) }).strict();
const privateRoute = { onRequest: async (_request: FastifyRequest, reply: FastifyReply) => {
  reply.header('X-Robots-Tag', 'noindex, nofollow');
} };

function labelNotFound() {
  return new WebError(404, 'Бирка не найдена или её редакция недоступна.');
}

export function registerCadLabelRoutes(app: FastifyInstance, { cad, cutting, labels, assembly, requireOwner, requireReader }: CadLabelRoutes) {
  const projectPath = '/cad/projects/:projectId/revisions/:revisionId/labels';

  async function loadOwner(request: FastifyRequest<{ Params: Params }>) {
    const ownerKey = await requireOwner(request);
    const projectId = id(request.params.projectId, 'Проект не найден.');
    const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
    const { scene, number } = await cad.ownedDrawingScene(ownerKey, projectId, revisionId);
    return { key: { ownerKey, projectId, revisionId }, number, scene, source: createCuttingSource(scene) };
  }

  function offcutsFor({ key, source }: Awaited<ReturnType<typeof loadOwner>>, draft: CuttingDraft) {
    return createCadOffcutLabels(source, draft, key.projectId, key.revisionId);
  }

  async function index(owner: Awaited<ReturnType<typeof loadOwner>>): Promise<CadLabelIndex> {
    const { key, number, scene } = owner;
    const [draft, offcuts] = await Promise.all([cutting.read(key), labels.offcuts(key)]);
    return { revisionId: key.revisionId, revisionNumber: number, parts: createCadPartLabels(scene, key.projectId, key.revisionId),
      offcuts, currentOffcuts: draft && { cuttingVersion: draft.version, count: offcutsFor(owner, draft).length } };
  }

  app.get<{ Params: Params }>(projectPath, privateRoute, async (request, reply) => {
    const owner = await loadOwner(request);
    drawingHeaders(reply, owner.key.revisionId);
    return index(owner);
  });

  app.post<{ Params: Params }>(`${projectPath}/offcuts`, { ...privateRoute, bodyLimit: 1024 }, async (request, reply) => {
    const owner = await loadOwner(request);
    drawingHeaders(reply, owner.key.revisionId);
    const body = issueInput.safeParse(request.body);
    if (!body.success) throw new WebError(400, 'Укажите версию сохранённого раскроя.');
    const draft = await cutting.read(owner.key);
    if (!draft || draft.version !== body.data.cuttingVersion) throw staleCuttingLabelVersion();
    await labels.issueOffcuts(owner.key, draft.version, offcutsFor(owner, draft));
    return index(owner);
  });

  // Части 108-символьного ключа проверяются отдельно в пределах лимита параметра Fastify.
  app.get<{ Params: LabelParams }>('/cad/labels/:prefix.:projectId.:revisionId.:hash', privateRoute, async (request, reply): Promise<CadLabelLookup> => {
    const key = [request.params.prefix, request.params.projectId, request.params.revisionId, request.params.hash].join('.');
    const scope = parseCadLabelKey(key);
    if (!scope) throw labelNotFound();
    const { projectId, revisionId, kind } = scope;
    const reader = await requireReader(request);
    const revision = reader.kind === 'owner'
      ? await cad.ownedDrawingScene(reader.ownerKey, projectId, revisionId)
      : await assembly.assignedRevisionScene(reader.sessionHash, projectId, revisionId);
    const label = kind === 'part'
      ? createCadPartLabels(revision.scene, projectId, revisionId).find(candidate => candidate.key === key)
      : await labels.offcut(scope, key);
    if (!label) throw labelNotFound();
    drawingHeaders(reply, revisionId);
    return { projectId, revisionId, revisionNumber: revision.number,
      ...('assignmentId' in revision && { assignmentId: revision.assignmentId }), label };
  });
}
