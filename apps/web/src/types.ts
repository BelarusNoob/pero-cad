import type { SceneAuxiliaryObject } from '../../../packages/web-model/src/auxiliary-object';
export type { SceneAuxiliaryObject } from '../../../packages/web-model/src/auxiliary-object';

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Decimal = `${number}`;
export type MaterialKind = 'board' | 'front' | 'back' | 'edge' | 'metal' | 'finish' | 'component';
export type Segment =
  | { type: 'line'; start: Vec2; end: Vec2 }
  | { type: 'arc'; start: Vec2; end: Vec2; center: Vec2; clockwise: boolean }
  | { type: 'circle'; center: Vec2; radius: number };

export type MotionTrack = { partIds: string[] } & (
  { type: 'slide'; offset: Vec3 } |
  { type: 'hinge'; axis: Vec3; pivot: Vec3; angleDegrees: number }
);

export interface Motion {
  id: string;
  label: string;
  kind: 'door' | 'drawer';
  base: 0 | 1;
  requiresOpen?: string[];
  tracks: MotionTrack[];
}

export interface SceneMaterial {
  id: string;
  baseMaterialId?: string;
  sourceMaterialId?: string;
  name: string;
  color: string;
  appearanceEstimate?: boolean;
  kind: MaterialKind;
  unit: 'м²' | 'м' | 'шт';
  stockForm?: 'linear-profile' | 'turned-blank';
  texture?: { image: string; rotationDeg?: number; scaleMm?: number; scaleMmY?: number };
}

// Каталог фасадных декоров: элемент выдачи GET /api/web/decors.
export type DecorCategory = 'wood' | 'plain' | 'stone' | 'concrete_metal' | 'other';

export interface DecorItem {
  id: string;
  brand: string;
  code: string;
  name: string;
  category: DecorCategory;
  light: boolean;
  thumbUrl: string;
  textureUrl: string;
}

export interface DecorPage {
  brands: string[];
  total: number;
  items: DecorItem[];
}

export interface Frame {
  origin: Vec3;
  rotation: [number, number, number, number];
}

export interface Part {
  id: string;
  moduleId: string;
  groupId?: string;
  name: string;
  sourcePartNumber?: string;
  materialId: string;
  min: Vec3;
  max: Vec3;
  role?: string;
}

export interface Panel extends Part {
  plane: 'xy' | 'xz' | 'yz';
  contours?: Segment[][];
  milling?: { id: string; name: string; face: 'min' | 'max'; path: Segment[]; profile: Vec2[] }[];
  holes?: { center: Vec2; diameter: number; depth: number; face: 'min' | 'max' }[];
  bend?: { center: Vec2; outerRadius: number; thickness: number; startDegrees: number; arcDegrees: number };
  frame?: Frame & { width: number; height: number; thickness: number };
}

export interface Solid extends Part {
  frame: Frame;
  geometry: { kind: 'extrusion'; height: number; contours: Segment[][]; componentStarts?: number[] } |
    { kind: 'revolution'; height: number; bottomRadius: number; topRadius: number } |
    { kind: 'turned'; profile: Segment[] };
}

export interface PreviewPart extends Part {
  role: 'component' | 'fastener';
  source?: 'b3d';
  primitive?: 'lines';
  appearanceEditable: boolean;
}

export interface AuthoredDimension {
  id: string;
  source: 'skp' | 'b3d';
  kind: 'linear' | 'radius' | 'diameter';
  start: Vec3;
  end: Vec3;
  lineStart: Vec3;
  lineEnd: Vec3;
  valueMm: number;
  label?: string;
  labelPosition?: Vec3;
}

export interface SectionPlane {
  normal: Vec3;
  constantMm: number;
  lineColor: string;
  lineWidthPx: number;
  fillColor?: string;
}

export interface Scene {
  referenceView?: { direction: Vec3; flipDepth: boolean; perspectiveOnly?: true };
  sectionPlane?: SectionPlane;
  groupSectionPlanes?: (SectionPlane & { groupId: string })[];
  name: string;
  units: 'mm';
  modules: { id: string; name: string }[];
  materials: SceneMaterial[];
  panels: Panel[];
  solids?: Solid[];
  previewParts?: PreviewPart[];
  authoredDimensions?: AuthoredDimension[];
  auxiliaryObjects?: SceneAuxiliaryObject[];
  unresolvedB3dFasteners?: number;
  unresolvedB3dBendThickness?: number;
  unresolvedB3dSweepBodies?: number;
  unresolvedB3dSectionFill?: number;
  importWarnings?: {
    partId: string;
    code: 'UNSUPPORTED_B3D_MACHINING' | 'UNSUPPORTED_B3D_EDGE_TREATMENTS';
    count: number;
  }[];
  groups?: { id: string; name: string; moduleId: string; parentId?: string; properties?: Record<string, string> }[];
  motions?: Motion[];
  estimatedMotionIds?: string[];
  motionWarnings?: { motionId: string; partId: string; againstId: string; at: number; message: string }[];
  floorY?: number;
  bounds?: { min: Vec3; max: Vec3 };
}

export interface EstimateLine {
  id: string;
  name: string;
  unit: 'м²' | 'м' | 'шт';
  quantity: number;
  partCount?: number;
  unitPrice: Decimal | null;
  amount: Decimal | null;
  note?: string;
  rate?: { sku: string; purchaseUnitName?: string; purchaseUnitSize: Decimal; price: Decimal; effectiveFrom: string };
}

export interface EstimateGroup {
  id: 'board' | 'edge' | 'hardware' | 'fastener';
  name: string;
  total: Decimal | null;
  subtotal: Decimal;
  items: EstimateLine[];
}

export interface Estimate {
  currency: 'BYN';
  total: Decimal | null;
  subtotal: Decimal;
  complete: boolean;
  partCount: number;
  boardAreaM2: number;
  edgeLengthM: number;
  groups: EstimateGroup[];
  materialOptions: SceneMaterial[];
  priceList: { version: string; effectiveFrom: string; currency: 'BYN' } | null;
}

export interface Revision {
  id: string;
  number: number;
  createdAt?: string;
  scene?: Scene;
  glb?: { url: string };
  estimate?: Estimate;
  bazis?: { status: 'ready' | 'pending' | 'error'; url?: string; fileName?: string; packageUrl?: string; packageFileName?: string };
}

export interface Attachment {
  id: string;
  name: string;
  url: string;
}

export interface ClarificationReference {
  attachment: Attachment;
  label: string;
  bounds: [left: number, top: number, right: number, bottom: number];
  imageSize: { width: number; height: number };
}

export interface ReviewDimension {
  id: string;
  label: string;
  valueMm: number;
  source: 'measured' | 'estimated' | 'assumed' | 'user';
  basis: string;
}

export interface DimensionReview {
  id: string;
  version: number;
  state: 'pending' | 'declined' | 'confirmed' | 'superseded';
  groups: { id: string; label: string; dimensions: ReviewDimension[] }[];
}

export interface DimensionPrompt {
  missing: ('width' | 'height' | 'depth' | 'elevation' | 'handleLength')[];
  canEstimate: boolean;
}

export interface TurnFailure {
  code: string;
  stage: ActivityStage;
  retryable: boolean;
  completedStages?: ActivityStage[];
}

export interface ReviewSubmission {
  reviewId: string;
  reviewVersion: number;
  reviewAction: 'confirm' | 'decline' | 'revise' | 'prepare';
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt?: string;
  images?: Attachment[];
  revisionId?: string;
  modelId?: string;
  modelName?: string;
  requestKey?: string;
  retry?: FailedTurn;
  error?: string;
  failure?: TurnFailure;
  dimensionReview?: DimensionReview;
  dimensionPrompt?: DimensionPrompt;
  clarificationReference?: ClarificationReference;
  questions?: import('../../../packages/web-model/src/clarification').ClarificationQuestion[];
}

export interface ChatSubmission {
  key: string;
  text: string;
  files: File[];
  modelId?: string;
  createdAt: string;
  review?: ReviewSubmission;
}

export interface UnconfirmedSend {
  submission: ChatSubmission;
  durable: boolean;
  error?: string;
  rejected?: boolean;
}

export interface ChatModel {
  id: string;
  name: string;
  provider: 'opencode-go' | 'opencode';
  free: boolean;
  vision: boolean;
  chat?: boolean;
  available: boolean;
  reason?: string;
}

export interface ModelCatalog {
  defaultId: string;
  models: ChatModel[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  demo?: boolean;
  pending?: boolean;
}

export interface FailedTurn {
  turnId: string;
  generation: number;
}

export interface Project extends ProjectSummary {
  messages: Message[];
  revisions: Revision[];
  activeRevisionId?: string;
  activeTurnId?: string;
  activeTurnStartedAt?: string;
  retry?: FailedTurn;
  dimensionReviewRecovery?: { turnId: string };
  status: 'idle' | 'pending' | 'ready' | 'answered' | 'clarify' | 'error';
  error?: string;
  failure?: TurnFailure;
  clarifications?: string[];
}

export type ActivityStage = 'queue' | 'context' | 'reference' | 'detail' | 'planning' | 'validation' | 'review' | 'compile' | 'export' | 'save';

export interface ActivityStep {
  seq: number;
  at: string;
  stage: ActivityStage;
  title: string;
  detail?: string;
}

export interface ActivitySnapshot {
  turnId: string;
  sequence: number;
  startedAt: string;
  steps: ActivityStep[];
}

export interface Session {
  authenticated: boolean;
  demoAvailable: boolean;
  demoSession?: boolean;
  registrationAvailable?: boolean;
  role?: 'master' | 'assembler' | 'sysadmin';
  mustChangePassword?: boolean;
  organization?: { id: string; name: string };
  offlineAssemblerKey?: string;
}

export interface AssemblerSummary {
  id: string;
  email: string;
  mustChangePassword: boolean;
}
