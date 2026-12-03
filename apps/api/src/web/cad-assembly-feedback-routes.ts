import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { feedbackTextLimit, type AssemblyFeedbackOperation } from '../../../../packages/web-model/src/assembly-feedback-contract.js';
import type { CadAssemblyFeedbackStore } from './cad-assembly-feedback-store.js';
import { drawingHeaders } from './cad-drawing-files.js';
import { digest } from './storage.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type AssignmentParams = { assignmentId: string; revisionId: string };
type ProjectParams = { projectId: string; revisionId: string };
type FeedbackRoutes = {
  store: CadAssemblyFeedbackStore;
  requireMaster: (request: FastifyRequest) => Promise<string>;
  requireAssembler: (request: FastifyRequest) => Promise<string>;
};

const operationId = z.string().uuid();
const payload = z.discriminatedUnion('kind', [
  z.object({ operationId, kind: z.literal('comment'), text: z.string().max(2 * feedbackTextLimit + 32) }).strict(),
  z.object({ operationId, kind: z.literal('ready') }).strict(),
]);
const pagination = z.object({
  before: z.string().refine(value => /^[1-9]\d{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n).optional(),
}).strict();
const unavailable = 'Назначение или его редакция недоступны.';
const invalidFeedback = () => new WebError(400, 'Проверьте замечание или отметку готовности.');

function beforeCursor(query: unknown) {
  const parsed = pagination.safeParse(query);
  if (!parsed.success) throw new WebError(400, 'Проверьте номер страницы замечаний.');
  return parsed.data.before ?? null;
}

function feedbackOperation(body: unknown): { operation: AssemblyFeedbackOperation; payloadHash: string } {
  const parsed = payload.safeParse(body);
  if (!parsed.success) throw invalidFeedback();
  const operationId = parsed.data.operationId.toLowerCase();
  if (parsed.data.kind === 'ready') {
    return { operation: { operationId, kind: 'ready' }, payloadHash: digest(JSON.stringify(['ready'])) };
  }
  const raw = parsed.data.text;
  const normalized = raw.replace(/\r\n?/gu, '\n').replaceAll('\t', ' ');
  const text = normalized.trim();
  if (!text || text.length > feedbackTextLimit || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(normalized.replaceAll('\n', '')))
    throw invalidFeedback();
  return { operation: { operationId, kind: 'comment', text }, payloadHash: digest(JSON.stringify(['comment', raw])) };
}

export function registerCadAssemblyFeedbackRoutes(app: FastifyInstance, { store, requireMaster, requireAssembler }: FeedbackRoutes) {
  const assemblerPath = '/assembly/assignments/:assignmentId/revisions/:revisionId/feedback';
  const masterPath = '/cad/projects/:projectId/assignments/:assignmentId/revisions/:revisionId/feedback';
  const indexPath = '/cad/projects/:projectId/revisions/:revisionId/assembly-feedback';

  app.get<{ Params: AssignmentParams }>(assemblerPath, async (request, reply) => {
    const sessionHash = await requireAssembler(request);
    const assignmentId = id(request.params.assignmentId, unavailable);
    const revisionId = id(request.params.revisionId, unavailable);
    const history = await store.forAssembler(sessionHash, assignmentId, revisionId, beforeCursor(request.query));
    drawingHeaders(reply, revisionId);
    return history;
  });

  app.post<{ Params: AssignmentParams }>(assemblerPath, { bodyLimit: 16 * 1024 }, async (request, reply) => {
    const sessionHash = await requireAssembler(request);
    const assignmentId = id(request.params.assignmentId, unavailable);
    const revisionId = id(request.params.revisionId, unavailable);
    const { operation, payloadHash } = feedbackOperation(request.body);
    const receipt = await store.submit(sessionHash, assignmentId, revisionId, operation, payloadHash);
    drawingHeaders(reply, revisionId);
    return receipt;
  });

  app.get<{ Params: ProjectParams & AssignmentParams }>(masterPath, async (request, reply) => {
    const organizationId = await requireMaster(request);
    const projectId = id(request.params.projectId, unavailable);
    const assignmentId = id(request.params.assignmentId, unavailable);
    const revisionId = id(request.params.revisionId, unavailable);
    const history = await store.forMaster(organizationId, projectId, assignmentId, revisionId, beforeCursor(request.query));
    drawingHeaders(reply, revisionId);
    return history;
  });

  app.get<{ Params: ProjectParams }>(indexPath, async (request, reply) => {
    const organizationId = await requireMaster(request);
    const projectId = id(request.params.projectId, unavailable);
    const revisionId = id(request.params.revisionId, unavailable);
    const history = await store.projectHistory(organizationId, projectId, revisionId, beforeCursor(request.query));
    drawingHeaders(reply, revisionId);
    return history;
  });
}
