import { json, request } from './api';
import type { DecorChange } from './decor-assets';
import type { PlannerKitchenLayout } from '../../../packages/web-model/src/planner-kitchen-contract';
import type { PlannerDimensions } from '../../../packages/web-model/src/planner-catalog-types';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerRoom, PlannerSnapshot } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerInteriorItem } from '../../../packages/web-model/src/interior-catalog-types';
import type { Scene } from './types';

export type PlannerProjectSummary = { id: string; kind: 'planner'; name: string; updatedAt: string };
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
export type PlannerResizeCandidate = {
  kind: 'resize';
  baseRevisionId: string;
  blockId: string;
  before: PlannerDimensions;
  after: PlannerDimensions;
  blocks: PlannerBlockInstance[];
};
export type PlannerClarification = { kind: 'clarify'; baseRevisionId: string; message: string };
export type PlannerKitchenCandidate = PlannerKitchenLayout & { kind: 'kitchen'; baseRevisionId: string };
type PlannerResizeProposal = PlannerResizeCandidate | PlannerClarification;
type PlannerKitchenProposal = PlannerKitchenCandidate | PlannerClarification;
type ProposalInference = { modelId: string; operation: string; durationMs?: number };
type PlannerInstruction = { baseRevisionId: string; instruction: string };
type ResizeInstruction = PlannerInstruction & { blockId: string };

const projects = '/cad/planner/projects';
const projectPath = (id: string) => `${projects}/${encodeURIComponent(id)}`;
const revisionPath = (id: string, revision: string, asset: 'scene' | 'glb' | 'b3d' | 'review-appearance') =>
  `${projectPath(id)}/revisions/${encodeURIComponent(revision)}/${asset}`;

export const plannerApi = {
  async list(signal: AbortSignal) {
    return (await request<{ projects: PlannerProjectSummary[] }>(projects, { signal })).projects;
  },
  async project(id: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(projectPath(id), { signal })).project;
  },
  async create(payload: { name: string; room: PlannerRoom }, key: string, signal: AbortSignal) {
    return (await request<{ project: PlannerProject }>(projects, { ...json(payload, key), signal })).project;
  },
  async save(id: string, payload: { baseRevisionId: string; room: PlannerRoom; blocks?: PlannerBlockInstance[];
    catalogItems?: PlannerInteriorItem[] }, key: string, signal: AbortSignal) {
    const body = { ...payload, catalogItems: payload.catalogItems?.map(({ id, asset: { id: assetId, sha256, version }, anchor }) =>
      ({ id, asset: { id: assetId, sha256, version }, anchor })) };
    return (await request<{ project: PlannerProject }>(`${projectPath(id)}/revisions`, { ...json(body, key), signal })).project;
  },
  resizeProposal(id: string, payload: ResizeInstruction, signal: AbortSignal) {
    return request<{ proposal: PlannerResizeProposal; inference?: ProposalInference }>(
      `${projectPath(id)}/resize-proposal`, { ...json(payload), signal });
  },
  kitchenProposal(id: string, payload: PlannerInstruction, signal: AbortSignal) {
    return request<{ proposal: PlannerKitchenProposal; inference?: ProposalInference }>(
      `${projectPath(id)}/kitchen-proposal`, { ...json(payload), signal });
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
