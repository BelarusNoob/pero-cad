import { json, request } from './api';
import type { DecorChange } from './decor-assets';
import type { PlannerAiReply, PlannerAiSelection } from '../../../packages/web-model/src/planner-ai-types';
import type { PlannerAiRendition, PlannerAiSource, PlannerAiSourceKind } from '../../../packages/web-model/src/planner-ai-source-types';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerRoom, PlannerSnapshot } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerInteriorItem } from '../../../packages/web-model/src/interior-catalog-types';
import type { Scene } from './types';

export type PlannerProjectSummary = { id: string; kind: 'planner'; name: string; updatedAt: string;
  productInfo?:{status:'empty'|'review'|'checked';panels?:number} };
export type PlannerRevisionInfo = { id: string; number: number; createdAt: string };
export type PlannerRevision = PlannerRevisionInfo & { snapshot: PlannerSnapshot };
export type PlannerProject = PlannerProjectSummary & { revision: PlannerRevision };

export type PlannerReviewSelection = {
  reviewId: string;
  revisionId: string;
  appearanceVersion: number;
  overrides: { partId: string; decorId: string; decorName?: string; decorCode?: string }[];
};
type ReviewAppearanceChange = { baseRevisionId: string; reviewId: string; appearanceVersion: number };
type PlannerInstruction = { baseRevisionId: string; instruction: string;
  profile?: import('../../../packages/web-model/src/cad-profile').CadProfile };
export type PlannerDraft = { room: PlannerRoom; blocks?: PlannerBlockInstance[]; catalogItems?: PlannerInteriorItem[] };
type CommandInstruction = PlannerInstruction & { draft?: PlannerDraft; selection?: PlannerAiSelection; renditions?: string[];
  reuse?: {card:string;width:number;height:number;depth:number};useExamples?:boolean;continuePreview?:string };

const projects = '/cad/planner/projects';
const projectPath = (id: string) => `${projects}/${encodeURIComponent(id)}`;
const revisionPath = (id: string, revision: string, asset: 'scene' | 'glb' | 'b3d' | 'review-appearance') =>
  `${projectPath(id)}/revisions/${encodeURIComponent(revision)}/${asset}`;
const proposalPath = (id: string, proposal: string) => `${projectPath(id)}/proposals/${encodeURIComponent(proposal)}`;
const sourcePath = (id: string) => `${projectPath(id)}/sources`;

function plannerDraftRequest<Draft extends PlannerDraft>(draft: Draft) {
  return { ...draft, catalogItems: draft.catalogItems?.map(({ id, asset: { id: assetId, sha256, version }, anchor }) =>
    ({ id, asset: { id: assetId, sha256, version }, anchor })) };
}

export const plannerApi = {
  async list(signal: AbortSignal) {
    return (await request<{ projects: PlannerProjectSummary[] }>(projects, { signal })).projects;
  },
  async project(id: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(projectPath(id), { signal })).project;
  },
  async create(payload: { name: string; room: PlannerRoom } | { name: string; mode: 'product' }, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(projects, { ...json(payload, key), signal })).project;
  },
  async save(id: string, payload: PlannerDraft & { baseRevisionId: string }, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(`${projectPath(id)}/revisions`, { ...json(plannerDraftRequest(payload), key), signal })).project;
  },
  commandProposal(id: string, payload: CommandInstruction, signal: AbortSignal) {
    return request<PlannerAiReply>(`${projectPath(id)}/command-proposal`,
      { ...json({ ...payload, draft: payload.draft && plannerDraftRequest(payload.draft) }), signal });
  },
  async applyProposal(id: string, proposal: string, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(`${proposalPath(id, proposal)}/apply`, { ...json({}, key), signal })).project;
  },
  async discardProposal(id: string, proposal: string) {
    await fetch(`/api/web${proposalPath(id, proposal)}`, { method: 'DELETE', mode: 'same-origin', cache: 'no-store' });
  },
  proposalScene(id: string, proposal: string, signal: AbortSignal) {
    return request<Scene>(`${proposalPath(id, proposal)}/scene`, { signal });
  },
  proposalGlb(id: string, proposal: string) {
    return `/api/web${proposalPath(id, proposal)}/glb`;
  },
  async listSources(id: string, signal: AbortSignal) {
    return (await request<{ sources: PlannerAiSource[] }>(sourcePath(id), { signal })).sources;
  },
  uploadSource(id: string, purpose: PlannerAiSourceKind, file: File, signal: AbortSignal) {
    const body = new FormData();
    body.set('purpose', purpose);
    body.set('file', file);
    return request<{ source: PlannerAiSource; rendition?: PlannerAiRendition }>(sourcePath(id), { method: 'POST', body, signal });
  },
  async renderSource(id: string, sourceId: string, page: number, signal: AbortSignal) {
    return (await request<{ rendition: PlannerAiRendition }>(`${sourcePath(id)}/${encodeURIComponent(sourceId)}/renditions`,
      { ...json({ page }), signal })).rendition;
  },
  async reviewedRevisions(id: string, signal: AbortSignal) {
    return (await request<{ revisions: PlannerRevisionInfo[] }>(`${projectPath(id)}/reviewed-revisions`, { signal })).revisions;
  },
  async reviewAppearance(id: string, revision: string, signal: AbortSignal) {
    return request<{ appearance: PlannerReviewSelection | null }>(revisionPath(id, revision, 'review-appearance'), { signal });
  },
  async applyOwnerAppearance(id: string, payload: { baseRevisionId: string; changes: DecorChange[] }, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(`${projectPath(id)}/appearance`, { ...json(payload, key), signal })).project;
  },
  async applyReviewAppearance(id: string, payload: ReviewAppearanceChange, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(`${projectPath(id)}/review-appearance`, { ...json(payload, key), signal })).project;
  },
  scene(id: string, revision: string, signal: AbortSignal) {
    return request<Scene>(revisionPath(id, revision, 'scene'), { signal });
  },
  glb(id: string, revision: string) {
    return `/api/web${revisionPath(id, revision, 'glb')}`;
  },
  b3d(id: string, revision: string) {
    return `/api/web${revisionPath(id, revision, 'b3d')}`;
  },
};
