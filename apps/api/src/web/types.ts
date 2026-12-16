import type { CaseworkInput, ClarificationFrame, CompoundPhotoPlan, DimensionGroup, DimensionReviewDraft, DimensionValue, WebTurnExecution } from '@bazis/web-model';

type Model = typeof import('@bazis/web-model');
type Compile = Model['compileWebModel'];
type Compiled = Awaited<ReturnType<Compile>>;

declare module 'fastify' {
  interface FastifyContextConfig {
    webEndpoint?: boolean;
  }
}

export type WebSpec = Parameters<Compile>[0];
export type Scene = Compiled['scene'];
export type Estimate = Compiled['estimate'];
export type ImageMime = 'image/jpeg' | 'image/png';
export type TurnFailure = { code: string; stage: import('@bazis/web-model').WebStage; retryable: boolean;
  operation?:string; issue?:string; field?:string;
  completedStages?: import('@bazis/web-model').WebStage[] };
export type DimensionPrompt = {missing: ('width' | 'height' | 'depth' | 'elevation' | 'handleLength')[]; canEstimate: boolean};
export type StoredClarificationReference = ClarificationFrame & { attachmentId: string };
export type { WebActivity, WebStage as ActivityStage } from '@bazis/web-model';
export type ReferenceMode = 'text-only' | 'with-references';
export const LEGACY_GLM_MODEL = { id: 'opencode-go/glm-5.3-flash', name: 'GLM‑5.3‑Flash' } as const;

export interface WebModelChoice {
  id: string;
  name: string;
  provider: string;
  free: boolean;
  vision: boolean;
  chat?: boolean;
  available: boolean;
  reason?: string;
}

export interface WebModelCatalog {
  defaultId: string;
  models: readonly WebModelChoice[];
}

export type WebModelSelection = { id: string; model: WebModelChoice | null | undefined };

export interface Upload {
  name: string;
  mimeType: ImageMime;
  path: string;
  hash: string;
}

export type History = Array<{ role: 'assistant' | 'user'; text: string }>;
export type DimensionReviewCommand = { id: string; version: number; action: 'confirm' | 'decline' | 'revise' | 'prepare' };
export type DimensionReviewState = 'pending' | 'declined' | 'confirmed' | 'superseded';
export type PublicDimensionGroup = Omit<DimensionGroup, 'dimensions'> & { dimensions: Omit<DimensionValue, 'scale'>[] };
export type DimensionReview = { id: string; version: number; state: DimensionReviewState; groups: PublicDimensionGroup[] };
export type DimensionReviewContext = { draft?: DimensionReviewDraft; sourceIds: string[]; brief: string };
export type ReviewAttachment = { name: string; mimeType: ImageMime; source: 'current' | 'project'; sourceTurnId: string;
  originalReference?: boolean;
  sourceTurnOffset?: number; sourceImageNumber: number; attachmentId: string; byteLength: number; data: string; contentHash: string };
export type WorkRequest =
  | { kind: 'demo'; text: string; spec?: WebSpec }
  | { kind: 'chat'; text: string; modelId?: string; modelName?: string; referenceMode?: ReferenceMode; retryGeneration?: number; execution?: WebTurnExecution;
      localEdit?: 'exact' | 'candidate';
      releaseVerification?: string;
      dimensionReview?: DimensionReviewCommand; dimensionReviewRecovery?: { sourceIds: string[]; brief: string }; localDimensionReview?: true;
      localMeasuredHandleImage?: true }
  | { kind: 'rebuild'; text: string; baseRevisionId: string }
  | { kind: 'material'; text: string; baseRevisionId: string; fromId: string; toId: string }
  | { kind: 'appearance'; text: string; baseRevisionId: string; partIds: string[]; decorId: string | null };

export type WorkLane = 'model' | 'local';

export interface Job {
  id: string;
  project_id: string;
  request: WorkRequest;
  lease_token: string;
  lease_until: Date;
  created_at: Date;
  attempts: number;
}

export interface Artifact {
  spec: WebSpec;
  scene: Scene;
  estimate: Estimate;
  glb: Buffer;
  b3d: Buffer;
}

export type StoredCaseworkSource = { input: CaseworkInput; sourceIds: string[] };
export type StoredCompoundSource = { plan: CompoundPhotoPlan; sourceIds: string[] };

export type Outcome =
  | { status: 'ready'; text: string; artifact?: Artifact; execution?: WebTurnExecution;
      caseworkSource?: StoredCaseworkSource; compoundSource?: StoredCompoundSource; referenceSourceIds?: string[]; dimensionParentId?: string;
      artifactReview?: import('@bazis/web-model').ArtifactReview }
  | { status: 'clarify'; text: string; execution?: WebTurnExecution; dimensionPrompt?: DimensionPrompt;
      questions?: import('../../../../packages/web-model/src/clarification.js').ClarificationQuestion[];
      clarificationReference?: StoredClarificationReference;
      pendingEdit?: import('@bazis/web-model').WebTurnInput['pendingEdit']; pendingEditBase?: string;
      dimensionReview?: { draft: DimensionReviewDraft; sourceIds: string[]; brief: string } }
  | { status: 'failed'; error: string; failure?: TurnFailure };

export interface WebRuntime {
  plan: Model['planWebTurn'];
  reviewArtifact?: Model['reviewBuiltArtifact'];
  listModels: () => Promise<WebModelCatalog>;
  compile: (spec: WebSpec, usePublishedRates: boolean) => Compiled | Promise<Compiled>;
  demo: Model['demoWebSpec'];
  changeMaterial: Model['changeWebMaterial'];
  applyPartDecor: (spec: WebSpec, request: { partIds: string[]; decorId: string | null }) =>
    { spec: WebSpec; text: string };
  materials: Model['materialOptions'];
  exportB3d: (scene: Scene) => Promise<Buffer>;
}

export class WebError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}
