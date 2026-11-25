import type { WebTurnExecution } from '@bazis/web-model';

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

export interface Upload {
  name: string;
  mimeType: ImageMime;
  path: string;
  hash: string;
}

export type History = Array<{ role: 'assistant' | 'user'; text: string }>;
export type WorkRequest =
  | { kind: 'demo'; text: string; spec?: WebSpec }
  | { kind: 'chat'; text: string; modelId?: string; modelName?: string; referenceMode?: ReferenceMode; retryGeneration?: number; execution?: WebTurnExecution }
  | { kind: 'rebuild'; text: string; baseRevisionId: string }
  | { kind: 'material'; text: string; baseRevisionId: string; fromId: string; toId: string };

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

export type Outcome =
  | { status: 'ready'; text: string; artifact?: Artifact; execution?: WebTurnExecution }
  | { status: 'clarify'; text: string; execution?: WebTurnExecution }
  | { status: 'failed'; error: string };

export interface WebRuntime {
  plan: Model['planWebTurn'];
  listModels: () => Promise<WebModelCatalog>;
  compile: (spec: WebSpec, usePublishedRates: boolean) => Compiled | Promise<Compiled>;
  demo: Model['demoWebSpec'];
  changeMaterial: Model['changeWebMaterial'];
  materials: Model['materialOptions'];
  exportB3d: (scene: Scene) => Promise<Buffer>;
}

export class WebError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}
