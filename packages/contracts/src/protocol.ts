/* Контракты BAZIS AI: типы, разделяемые всеми модулями.
 * Правила, продиктованные ТЗ:
 *  - числа геометрии хранятся целыми микромиллиметрами (int) либо числом с
 *    ограниченной точностью; на границах API — миллиметры (number).
 *  - никакой LLM не получает эти типы целиком: внешний контекст редуцируется.
 */

// ---------------------------------------------------------------------------
// Идентичности
// ---------------------------------------------------------------------------

export type WorkspaceId = string & { readonly __brand: 'workspace' };
export type WorkstationId = string & { readonly __brand: 'workstation' };
export type ProjectId = string & { readonly __brand: 'project' };
export type ModuleId = string & { readonly __brand: 'module' };
export type TurnId = string & { readonly __brand: 'turn' };
export type JobId = string & { readonly __brand: 'job' };
export type AgentSessionId = string & { readonly __brand: 'agentSession' };
export type AgentInstanceId = string & { readonly __brand: 'agentInstance' };
export type DocumentId = string & { readonly __brand: 'document' };

// ---------------------------------------------------------------------------
// Протокол v5 (совместимость с teril-agent.js)
// ---------------------------------------------------------------------------

export const PROTOCOL_V5 = 5 as const;
export const PROTOCOL_V6 = 6 as const;

/** plane панели в терминах протокола v5 */
export type V5Plane = 'vert' | 'horiz' | 'front';
/** сторона кромки: мировая ось со знаком */
export type EdgeSide = 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+';
export type V5Orient = [number, number, number];
export type V5Point = [number, number, number];

export interface V5MaterialCmd {
  c: 'material';
  name: string;
  t: number;
}
export interface V5PanelCmd {
  c: 'panel';
  plane: V5Plane;
  a1: number;
  b1: number;
  a2: number;
  b2: number;
  pos: number;
  name: string;
}
export interface V5ButtCmd {
  c: 'butt';
  panel: number; // ref в made[]
  side: EdgeSide;
  material: string;
  t: number;
  w: number;
  clip?: boolean;
}
export interface V5FastenerDBCmd {
  c: 'fastenerDB';
  id: string;
  b64: string;
}
export interface V5FastenerCmd {
  c: 'fastener';
  pos: string;
  t1: number;
  t2: number;
  offset: number;
  orientZ: V5Orient;
  orientY: V5Orient;
  at: V5Point;
  drill: [number, number]; // refs панелей
}
export interface V5BlockBeginCmd {
  c: 'blockBegin';
  name: string;
  purchased?: boolean;
}
export interface V5BlockEndCmd {
  c: 'blockEnd';
}
export interface V5AssemblyCmd {
  c: 'assembly';
  name: string;
  at?: V5Point;
  adopt?: number[]; // refs
}
export interface V5ExtrudeCmd {
  c: 'extrude';
  name: string;
  contour: { d: number };
  len: number;
  material: string;
  materialWidth?: number;
  orientZ: V5Orient;
  orientY: V5Orient;
  at: V5Point;
}
export interface V5PropCmd {
  c: 'prop';
  ref: number;
  key: string;
  value: string | number | boolean;
}
export interface V5DeleteTopCmd {
  c: 'deleteTop';
  match: { name?: string; prop?: { key: string; value: string } };
}

export type V5Cmd =
  | V5MaterialCmd
  | V5PanelCmd
  | V5ButtCmd
  | V5FastenerDBCmd
  | V5FastenerCmd
  | V5BlockBeginCmd
  | V5BlockEndCmd
  | V5AssemblyCmd
  | V5ExtrudeCmd
  | V5PropCmd
  | V5DeleteTopCmd;

export interface V5Job {
  v: 5;
  jobId: JobId;
  method: 'ping' | 'model' | 'apply' | 'ui';
  orderId?: string;
  cmds?: V5Cmd[];
}

export interface V5Result {
  v: 5;
  jobId: JobId;
  ok: boolean;
  duplicate: boolean;
  stats?: { panels: number; fasteners: number; butts: number; assemblies: number; extrusions: number; deleted: number; commits: number };
  error?: string;
  data?: unknown;
}

// ---------------------------------------------------------------------------
// Протокол v6 (production agent)
// ---------------------------------------------------------------------------

export interface V6HelloCapabilities {
  nativeApiVersion: string | null;
  protocol: 6;
  serializerVersion: number;
  coordinateProfileId: string | null; // null до калибровки
  supportedCommands: string[];
  precisionMm: number; // 0.1 для v6 serializer
  fastenerApi: boolean | 'unknown';
  metadataPersistence: 'verified' | 'unverified' | 'absent';
  maxCommandsPerJob: number;
  documentIdentity: 'receipt-root' | 'explicit-rebind-only' | 'unknown';
}

export interface V6ApplyJob {
  v: 6;
  jobId: JobId;
  turnId: TurnId;
  agentSessionId: AgentSessionId;
  agentInstanceId: AgentInstanceId;
  documentId: DocumentId;
  projectId: ProjectId;
  generation: number;
  expiresAt: string; // ISO
  expectedSceneHash: string;
  payloadHash: string;
  method: 'apply';
  cmds: V5Cmd[];
  expectedResult: {
    rootsCreated: number;
    rootsDeleted: number;
    panels: number;
    geometryHash: string;
  };
  receipt?: { key: string; value: string }[]; // метаданные receipt-элемента
}

export interface V6JobEnvelope<Method extends string = string> {
  v: 6;
  jobId: JobId;
  turnId: TurnId;
  method: Method;
  // ping/model/ui наследуют форму v5
  [k: string]: unknown;
}

export interface V6ApplyResult {
  v: 6;
  jobId: JobId;
  ok: boolean;
  duplicate: boolean;
  outcome?: 'COMMITTED' | 'REVERTED' | 'BLOCKED_PRECONDITION' | 'OUTCOME_UNKNOWN';
  payloadHash: string;
  documentId: DocumentId | null;
  error?: string;
  stats?: V5Result['stats'];
  data?: unknown;
}

// ---------------------------------------------------------------------------
// Turn lifecycle
// ---------------------------------------------------------------------------

export type TurnStatus =
  | 'ACCEPTED'
  | 'SNAPSHOT_PENDING'
  | 'PLANNING'
  | 'VALIDATING'
  | 'READY_TO_APPLY'
  | 'APPLY_DISPATCHED'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'NEEDS_INPUT'
  | 'AWAITING_APPROVAL'
  | 'FAILED'
  | 'CANCELLED'
  | 'OUTCOME_UNKNOWN';

export type JobStatus =
  | 'QUEUED'
  | 'DELIVERED'
  | 'RESULT_RECEIVED'
  | 'VERIFIED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNKNOWN';

export interface UiEvent {
  kind: 'step' | 'bot' | 'log' | 'error' | 'done';
  text: string;
  seq?: number;
  action?: {
    type: 'approve-plan';
    planHash: string;
    diffHash: string;
    scope: string;
    expiresAt: string;
  };
}

// ---------------------------------------------------------------------------
// Provider profiles
// ---------------------------------------------------------------------------

export type ApiDialect = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'opencode-native';
export type DriverKind = 'opencode-server' | 'direct-provider';

export interface ProviderProfile {
  id: string;
  name: string;
  driver: DriverKind;
  providerId: string; // напр. opencode-go
  modelId: string; // без префикса
  baseUrl: string;
  apiDialect: ApiDialect;
  auth: { type: 'bearer'; secretRef: string };
  allowedHeaders: string[];
  contextLimit: number;
  outputLimit: number;
  supportsTools: boolean;
  supportsImages: boolean;
  supportsJsonSchema: boolean;
  timeoutMs: number;
  retries: number;
  tokenBudget: number;
  costCeiling: number;
  fallbackPolicy: 'none' | 'listed';
  enabled: boolean; // false, пока probe не прошёл
  allowedUseReviewed: boolean; // для Go-трафика: подтверждение владельцем
  revision: number;
}

export type ProviderErrorCode =
  | 'AUTH_FAILED'
  | 'MODEL_NOT_FOUND'
  | 'CAPABILITY_UNSUPPORTED'
  | 'RATE_LIMITED'
  | 'BUDGET_EXCEEDED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_BAD_OUTPUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'USE_POLICY_UNCONFIRMED';

export interface ProviderError {
  code: ProviderErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

// ---------------------------------------------------------------------------
// Сцена: снимок для readback и diff
// ---------------------------------------------------------------------------

export interface SceneSnapshotPanel {
  uid: string | null;
  name: string;
  material: string | null;
  thicknessMm: number;
  min: [number, number, number]; // 0.1 мм точность, канонические оси
  max: [number, number, number];
  butts?: { material: string; t: number; w: number; edgeMid: [number, number, number] | null }[];
}

export interface SceneSnapshotRoot {
  uid: string | null;
  name: string;
  props: Record<string, string>;
  kind: 'block' | 'assembly' | 'extrude' | 'unknown';
  children: SceneSnapshotPanel[]; // плоско: только прямые панели, вложенность считается отдельно
  allPanels: SceneSnapshotPanel[];
  holes?: { d: number; depth: number; at: [number, number, number]; dir: [number, number, number] }[];
}

export interface SceneSnapshot {
  schemaVersion: 6;
  coordinateProfileId: string | null;
  complete: boolean;
  errors: string[];
  roots: SceneSnapshotRoot[];
}
