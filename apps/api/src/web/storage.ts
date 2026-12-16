import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { clarificationFrameSchema, compoundPhotoScaleQuestion, compoundScaleReading, generalReviewIsLocal, isPureEstimateApproval, isRetryText, localRevisionEdit, measuredHandleDraft, measuredHandleReply, measuredHandleSide, needsDimensionReviewImages, normalizePhotoReviewGroups, normalizeStoredPhotoReview, previewScene, PREVIEW_VERSION,
  photoPreviewView, readDimensionCorrections, requestsCaseworkConstruction, reviewedCaseworkInput, revisionReferenceImages } from '@bazis/web-model';
import type { DimensionGroup, DimensionReviewDraft, ProviderCallReceipt, WebTurnExecution } from '@bazis/web-model';
import { accountOwnerKey, type WebAccount } from './account-store.js';
import type { ActivityTurn } from './activity.js';
import { LEGACY_GLM_MODEL, WebError } from './types.js';
import type { DimensionReview, DimensionReviewCommand, DimensionReviewContext, DimensionReviewState, Estimate, History, Job, Outcome,
  PublicDimensionGroup, ReferenceMode, ReviewAttachment, Scene, StoredCaseworkSource, StoredCompoundSource, Upload, WebModelSelection, WebSpec, WorkLane, WorkRequest } from './types.js';
import { deriveViewerPreview } from './viewer-preview.js';
import { permitsReleaseRetry } from './release-retry.js';
import type { DimensionPrompt, StoredClarificationReference, TurnFailure } from './types.js';
import type { WebTurnInput } from '@bazis/web-model';

const DEMO_KEY = 'initial-demo';
const NEED_MODEL = Symbol('need model selection');
export const PUBLIC_DEMO_OWNER = 'demo:public';
export const LEGACY_DEMO_OWNER = '^demo:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

type Status = 'queued' | 'running' | 'ready' | 'clarify' | 'failed';

interface ProjectRow {
  id: string;
  name: string;
  is_demo: boolean;
  updated_at: Date;
  pending?: boolean;
}

interface TurnRow {
  id: string;
  status: Status;
  request_hash: string;
  revision_id: string | null;
}

interface MessageRow extends TurnRow {
  failure: TurnFailure | null;
  dimension_prompt: DimensionPrompt | null;
  clarification_reference: StoredClarificationReference | null;
  questions: import('../../../../packages/web-model/src/clarification.js').ClarificationQuestion[] | null;
  request_key: string;
  text: string;
  kind: WorkRequest['kind'];
  model_id: string | null;
  model_name: string | null;
  reference_mode: ReferenceMode | null;
  execution: string | null;
  reply_text: string | null;
  error: string | null;
  created_at: Date;
  started_at: Date;
  completed_at: Date | null;
  retry_generation: number;
  images: Array<{ id: string; name: string }>;
  dimension_review: (Pick<DimensionReview, 'id' | 'version' | 'state'> & StoredReviewGroups) | null;
}

interface RevisionRow {
  camera?: unknown;
  id: string;
  number: number;
  scene: Scene;
  spec: WebSpec;
  estimate: Estimate;
  created_at: Date;
  dimension_provenance: (Pick<DimensionReview, 'id' | 'version'> & StoredReviewGroups & { sourceAttachmentIds: string[] }) | null;
}

type StoredReviewGroups = { groups: DimensionGroup[];
  calibration: (Parameters<typeof normalizePhotoReviewGroups>[1] & { brief: string }) | null };
type DimensionReviewRow = { id: string; version: number; state: DimensionReviewState; draft: DimensionReviewDraft;
  source_attachment_ids: string[]; brief: string; decision_turn_id: string | null };

type ImageRow = { id: string; name: string; mime_type: Upload['mimeType']; turn_id: string;
  turn_offset: number | null; image_number: number; has_revision?: boolean; byte_length: number };

type ReceiptRow = {
  id: string;
  provider_id: ProviderCallReceipt['providerId'];
  model_id: string;
  stage: ProviderCallReceipt['stage'] | null;
  status: ProviderCallReceipt['status'];
  started_at: Date;
  finished_at: Date | null;
  validation: ProviderCallReceipt['validation'] | null;
  error_code: string | null;
  operation: string | null;
  reasoning_effort: ProviderCallReceipt['reasoningEffort'] | null;
  attempted_operation: string | null;
  rejection_kind: ProviderCallReceipt['rejectionKind'] | null;
  schema_path: string | null;
  duration_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  reasoning_tokens: number | null;
  cached_tokens: number | null;
};

const receiptColumns = 'c.id,c.provider_id,c.model_id,c.stage,c.status,c.started_at,c.finished_at,c.validation,c.error_code,' +
  'c.operation,c.duration_ms,c.prompt_tokens,c.completion_tokens,c.reasoning_tokens,c.cached_tokens,' +
  'c.reasoning_effort,c.attempted_operation,c.rejection_kind,c.schema_path';
const reviewCalibration = `CASE WHEN jsonb_typeof(d.draft#>'{snapshot,perception,subject}')='string'
  AND jsonb_typeof(d.draft#>'{snapshot,brief}')='string' THEN jsonb_build_object(
    'subject',d.draft#>>'{snapshot,perception,subject}', 'anchors',d.draft#>'{snapshot,perception,anchors}',
    'brief',d.draft#>>'{snapshot,brief}') END`;

function turnExecution(value: unknown): WebTurnExecution | undefined {
  return value === 'local-parameters' || value === 'fast-casework' ? value : undefined;
}

function publicDimensions(groups: readonly DimensionGroup[]): PublicDimensionGroup[] {
  return groups.map(({ id, label, dimensions }) => ({ id, label,
    dimensions: dimensions.map(({ id, label, valueMm, source, basis }) => ({ id, label, valueMm, source, basis })) }));
}

function readReviewGroups({ groups, calibration }: StoredReviewGroups): DimensionGroup[] {
  return calibration ? normalizePhotoReviewGroups(groups, calibration, calibration.brief) : groups;
}

function receiptDto(row: ReceiptRow): ProviderCallReceipt {
  const usage = {
    ...(typeof row.prompt_tokens === 'number' && { promptTokens: row.prompt_tokens }),
    ...(typeof row.completion_tokens === 'number' && { completionTokens: row.completion_tokens }),
    ...(typeof row.reasoning_tokens === 'number' && { reasoningTokens: row.reasoning_tokens }),
    ...(typeof row.cached_tokens === 'number' && { cachedTokens: row.cached_tokens }),
  };
  return {
    id: row.id, providerId: row.provider_id, modelId: row.model_id, status: row.status,
    startedAt: row.started_at.toISOString(),
    ...(row.stage && { stage: row.stage }), ...(row.finished_at && { finishedAt: row.finished_at.toISOString() }),
    ...(row.validation && { validation: row.validation }), ...(row.error_code && { errorCode: row.error_code }),
    ...(row.operation && { operation: row.operation }), ...(typeof row.duration_ms === 'number' && { durationMs: row.duration_ms }),
    ...(row.reasoning_effort && { reasoningEffort: row.reasoning_effort }),
    ...(row.attempted_operation && { attemptedOperation: row.attempted_operation }),
    ...(row.rejection_kind && { rejectionKind: row.rejection_kind }), ...(row.schema_path && { schemaPath: row.schema_path }),
    ...(Object.keys(usage).length && { usage }),
  };
}

type ArtifactKind = 'scene' | 'estimate' | 'glb' | 'bazis';
const artifactFields = {
  scene: ['scene', 'application/json; charset=utf-8', 'json'],
  estimate: ['estimate', 'application/json; charset=utf-8', 'json'],
  glb: ['glb', 'model/gltf-binary', 'glb'],
  bazis: ['b3d', 'application/octet-stream', 'b3d'],
} as const;

export type Session = { owner_key: string; expires_at?: Date } & (
  { kind: 'demo' } |
  { kind: 'invite'; invite_hash: string } |
  { kind: 'account'; account: WebAccount }
);

type SessionRow = {
  owner_key: string;
  invite_hash: string | null;
  account_id: string | null;
  expires_at: Date;
  role: WebAccount['role'] | null;
  organization_id: string | null;
  organization_name: string | null;
  must_change_password: boolean | null;
  password_version: number | null;
};

export function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function requestHash(request: WorkRequest, uploads: Upload[]): string {
  let identity: object = request;
  if (request.kind === 'material') {
    identity = { kind: request.kind, baseRevisionId: request.baseRevisionId, fromId: request.fromId, toId: request.toId };
  } else if (request.kind === 'rebuild') {
    identity = { kind: request.kind, baseRevisionId: request.baseRevisionId };
  } else if (request.kind === 'chat') {
    identity = {
      kind: request.kind, text: request.text,
      ...(request.modelId && request.modelId !== LEGACY_GLM_MODEL.id ? { modelId: request.modelId } : {}),
      ...(request.referenceMode === 'text-only' ? { referenceMode: request.referenceMode } : {}),
      ...(request.dimensionReview && { dimensionReview: request.dimensionReview }),
    };
  }
  return digest(JSON.stringify({
    request: identity,
    images: uploads.map(({ name, mimeType, hash }) => ({ name, mimeType, hash })),
  }));
}

function projectSummary(project: ProjectRow) {
  return { id: project.id, name: project.name, updatedAt: project.updated_at, demo: project.is_demo,
    pending: project.pending ?? false };
}

function artifactName(project: Pick<ProjectRow, 'name'>, number: number, kind: ArtifactKind): string {
  const suffix = kind === 'scene' ? '-scene' : kind === 'estimate' ? '-estimate' : '';
  // Имя используется в заголовке загрузки и передаётся как имя файла на клиенте.
  const name = project.name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/[ .]+$/g, '') || 'PERO';
  return `${name}-r${number}${suffix}.${artifactFields[kind][2]}`;
}

function bazisPackageName(project: Pick<ProjectRow, 'name'>, number: number): string {
  return artifactName(project, number, 'bazis').replace(/\.b3d$/, '-materials.zip');
}

export function turnResult(turn: TurnRow) {
  const status = turn.status === 'queued' || turn.status === 'running' ? 'pending' : turn.status;
  return { id: turn.id, status, revisionId: turn.revision_id };
}

function publicTurnError(error: string | null | undefined): string | undefined {
  if (!error) return undefined;
  return /\b(?:frontMilling|sceneSpec|invalid_type|unrecognized_keys|furniture_[a-z0-9_]+|zod|JSON)\b|Unrecognized keys?\b|Expected\s+(?:string|number|object|array)|Invalid input/i.test(error)
    ? 'Результат правки не прошёл проверку сборки.' : error;
}

function revisionPreview(scene: Scene, spec: WebSpec, camera: unknown): Scene {
  const preview = previewScene(scene,spec);
  const referenceView = photoPreviewView(camera,preview.bounds);
  return referenceView ? { ...preview, referenceView } : preview;
}

export class WebStore {
  private readonly previewFlights = new Map<string, Promise<Buffer>>();
  private previewTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly pool: Pool) {}

  async createSession(hash: string, session: Session, maxAge: number, replaceHash?: string): Promise<boolean> {
    return this.transaction(async (client) => {
      if (session.kind === 'account') {
        const valid = await client.query(`
          SELECT 1 FROM web_accounts WHERE id=$1 AND password_version=$2 FOR UPDATE`, [session.account.id, session.account.passwordVersion]);
        if (!valid.rowCount) return false;
      }
      if (replaceHash) await client.query('DELETE FROM web_sessions WHERE token_hash=$1', [replaceHash]);
      await client.query(
        `INSERT INTO web_sessions (token_hash, owner_key, invite_hash, expires_at, account_id)
         VALUES ($1,$2,$3,now()+$4*interval '1 second',$5)`,
        [hash, session.owner_key, session.kind === 'invite' ? session.invite_hash : null, maxAge,
          session.kind === 'account' ? session.account.id : null],
      );
      return true;
    });
  }

  async session(hash: string): Promise<Session | null> {
    const { rows } = await this.pool.query<SessionRow>(`
      SELECT s.owner_key,s.invite_hash,s.expires_at,s.account_id,a.role,a.organization_id,o.name AS organization_name,
        a.must_change_password,a.password_version
      FROM web_sessions s LEFT JOIN web_accounts a ON a.id=s.account_id LEFT JOIN web_organizations o ON o.id=a.organization_id
      WHERE s.token_hash=$1 AND s.expires_at>now()`, [hash]);
    const row = rows[0];
    if (!row) return null;
    const { owner_key, expires_at } = row;
    if (row.account_id) {
      if (!row.role || !row.organization_id || !row.organization_name || row.must_change_password === null || row.password_version === null) return null;
      const account: WebAccount = {
        id: row.account_id, role: row.role, organization: { id: row.organization_id, name: row.organization_name },
        mustChangePassword: row.must_change_password, passwordVersion: row.password_version,
      };
      return { kind: 'account', owner_key: accountOwnerKey(account), expires_at, account };
    }
    return row.invite_hash === null ? { kind: 'demo', owner_key, expires_at } :
      { kind: 'invite', owner_key, expires_at, invite_hash: row.invite_hash };
  }

  async deleteSession(hash: string): Promise<void> {
    await this.pool.query('DELETE FROM web_sessions WHERE token_hash=$1', [hash]);
  }

  async pruneExpiredSessions(): Promise<void> {
    await this.transaction(async (client) => {
      await client.query(
        `DELETE FROM web_projects p WHERE p.is_demo AND p.owner_key ~ $1 AND NOT EXISTS
           (SELECT 1 FROM web_sessions s
            WHERE s.owner_key=p.owner_key AND s.invite_hash IS NULL AND s.account_id IS NULL AND s.expires_at>now())`,
        [LEGACY_DEMO_OWNER],
      );
      await client.query('DELETE FROM web_sessions WHERE expires_at<=now()');
    });
  }

  async listProjects(ownerKey: string) {
    const result = await this.pool.query<ProjectRow>(
      `SELECT p.id,p.name,p.is_demo,p.updated_at,
              EXISTS(SELECT 1 FROM web_turns t WHERE t.project_id=p.id AND t.status IN ('queued','running')) AS pending
       FROM web_projects p WHERE p.owner_key=$1 ORDER BY p.updated_at DESC,p.id`,
      [ownerKey],
    );
    return result.rows.map(projectSummary);
  }

  async createProject(ownerKey: string, name: string): Promise<string> {
    const result = await this.pool.query<{ id: string }>(
      'INSERT INTO web_projects (owner_key,name) VALUES ($1,$2) RETURNING id',
      [ownerKey, name],
    );
    return result.rows[0].id;
  }

  async createDemo(ownerKey: string, spec: WebSpec, version: number): Promise<string> {
    const shared = ownerKey === PUBLIC_DEMO_OWNER;
    const key = shared ? `${DEMO_KEY}-v${version}` : DEMO_KEY;
    const request: WorkRequest = { kind: 'demo', text: `Покажите конструкцию проекта «${spec.name}».`, spec };
    return this.transaction(async (client) => {
      await this.checkReleaseGate(client, ownerKey);
      const result = await client.query<{ id: string }>(
        `INSERT INTO web_projects (owner_key,name,is_demo) VALUES ($1,$2,true)
         ON CONFLICT (owner_key) WHERE is_demo DO NOTHING RETURNING id`,
        [ownerKey, spec.name],
      );
      if (result.rows[0]) {
        const projectId = result.rows[0].id;
        await this.insertTurn(client, projectId, key, requestHash(request, []), request, []);
        return projectId;
      }
      const existing = await client.query<{ id: string }>(
        'SELECT id FROM web_projects WHERE owner_key=$1 AND is_demo FOR UPDATE',
        [ownerKey],
      );
      const projectId = existing.rows[0].id;
      if (!shared) return projectId;
      const active = await client.query(
        "SELECT 1 FROM web_turns WHERE project_id=$1 AND status IN ('queued','running')",
        [projectId],
      );
      if (active.rowCount) return projectId;
      const knownRecipe = await client.query<{ status: Status }>(
        'SELECT status FROM web_turns WHERE project_id=$1 AND request_key=$2', [projectId, key],
      );
      if (!knownRecipe.rowCount) {
        await this.insertTurn(client, projectId, key, requestHash(request, []), request, []);
      } else if (knownRecipe.rows[0].status === 'failed') {
        // Повтор после исправления экспортёра использует сохранённую спецификацию.
        await client.query(
          `UPDATE web_turns SET status='queued',attempts=0,error=NULL,completed_at=NULL
           WHERE project_id=$1 AND request_key=$2 AND status='failed' AND completed_at<now()-interval '1 minute'`,
          [projectId, key],
        );
      }
      return projectId;
    });
  }

  async project(ownerKey: string, projectId: string) {
    return this.transaction(async (client) => {
      const row = await this.ownedProject(client, ownerKey, projectId);
      const turns = await client.query<MessageRow>(
        `SELECT t.id,t.status,t.request_key,t.request->>'text' AS text,t.reply_text,t.error,t.created_at,t.completed_at,
                COALESCE((t.request->>'retryStartedAt')::timestamptz,t.created_at) AS started_at,
                COALESCE((t.request->>'retryGeneration')::integer,0) AS retry_generation,
                t.request->>'kind' AS kind, t.request->>'modelId' AS model_id,
                t.request->>'modelName' AS model_name, t.request->>'referenceMode' AS reference_mode,
                t.request->>'execution' AS execution, t.request->'failure' AS failure, t.request->'dimensionPrompt' AS dimension_prompt,
                t.request->'clarificationReference' AS clarification_reference, t.request->'questions' AS questions,
                r.id AS revision_id,
                CASE WHEN d.id IS NOT NULL THEN jsonb_build_object('id',d.id,'version',d.version,'state',d.state,
                  'groups',d.draft->'groups','calibration',${reviewCalibration}) END AS dimension_review,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',a.name) ORDER BY a.position)
                          FROM web_attachments a WHERE a.turn_id=t.id),'[]'::jsonb) AS images
         FROM web_turns t LEFT JOIN web_revisions r ON r.turn_id=t.id
         LEFT JOIN web_dimension_reviews d ON d.project_id=t.project_id AND d.turn_id=t.id
         WHERE t.project_id=$1 ORDER BY t.position`,
        [projectId],
      );
      const result = await client.query<RevisionRow>(
        `SELECT r.id,r.number,r.spec,r.scene,r.estimate,r.created_at,
           built.request#>'{compoundSource,plan,evidence,camera}' AS camera,
           CASE WHEN d.id IS NOT NULL THEN jsonb_build_object('id',d.id,'version',d.version,'groups',d.draft->'groups',
             'calibration',${reviewCalibration},'sourceAttachmentIds',d.source_attachment_ids) END AS dimension_provenance
         FROM web_revisions r JOIN web_turns built ON built.id=r.turn_id AND built.project_id=r.project_id
         LEFT JOIN web_revision_dimension_reviews p ON p.project_id=r.project_id AND p.id=r.id
         LEFT JOIN web_dimension_reviews d ON d.project_id=p.project_id AND d.id=p.review_id AND d.version=p.review_version
         WHERE r.project_id=$1 ORDER BY r.number DESC`,
        [projectId],
      );
      const projectUrl = `/api/web/projects/${projectId}`;
      const attachments = new Map(turns.rows.flatMap(turn => turn.images.map(image => [image.id, image] as const)));
      const messages = turns.rows.flatMap((turn) => {
        if (turn.kind === 'rebuild') return [];
        const context = turn.kind === 'chat' ? { referenceMode: turn.reference_mode ?? 'with-references' } : {};
        const execution = turn.kind === 'chat' && turn.reply_text !== null ? turnExecution(turn.execution) : undefined;
        const model = turn.kind === 'chat' && turn.reply_text !== null && execution !== 'local-parameters' ? {
          modelId: turn.model_id ?? LEGACY_GLM_MODEL.id,
          modelName: turn.model_name ?? LEGACY_GLM_MODEL.name,
        } : {};
        const user = {
          id: turn.id, role: 'user', text: turn.text, createdAt: turn.created_at,
          images: turn.images.map((image) => ({ ...image, url: `${projectUrl}/attachments/${image.id}` })),
          ...(turn.kind === 'chat' && { requestKey: turn.request_key }),
          ...(turn.kind === 'chat' && turn.status === 'failed' && !turn.revision_id && {
            retry: { turnId: turn.id, generation: turn.retry_generation }, error: publicTurnError(turn.error),
            ...(turn.failure && {failure: turn.failure}),
          }),
          ...context, ...model,
        };
        if (turn.reply_text === null) return [user];
        const review = turn.dimension_review;
        const reference = turn.status === 'clarify' ? turn.clarification_reference : null;
        const photo = reference && attachments.get(reference.attachmentId);
        const frame = photo && clarificationFrameSchema.safeParse(reference);
        return [user, {
          id: `${turn.id}-reply`, role: 'assistant', text: turn.reply_text,
          createdAt: turn.completed_at, revisionId: turn.revision_id ?? undefined,
          ...(turn.dimension_prompt && {dimensionPrompt: turn.dimension_prompt}),
          ...(turn.status === 'clarify' && turn.questions && { questions: turn.questions }),
          ...(photo && frame && frame.success && { clarificationReference: {
            ...frame.data, attachment: { ...photo, url: `${projectUrl}/attachments/${photo.id}` },
          } }),
          ...(review && { dimensionReview: { id: review.id, version: review.version, state: review.state,
            groups: publicDimensions(readReviewGroups(review)) } }),
          ...context, ...model, ...(execution && { execution }),
        }];
      });
      const revisions = result.rows.map((revision) => {
        const url = `${projectUrl}/revisions/${revision.id}`;
        const review = revision.dimension_provenance;
        return {
          id: revision.id, number: revision.number, createdAt: revision.created_at,
          ...(review && { dimensionProvenance: { id: review.id, version: review.version, sourceAttachmentIds: review.sourceAttachmentIds,
            groups: publicDimensions(readReviewGroups(review)) } }),
          scene: revisionPreview(revision.scene,revision.spec,revision.camera), estimate: revision.estimate,
          sceneUrl: `${url}/scene`, estimateUrl: `${url}/estimate`,
          glb: { url: `${url}/glb?v=${PREVIEW_VERSION}` },
          bazis: {
            status: 'ready', url: `${url}/bazis`, fileName: artifactName(row, revision.number, 'bazis'),
            packageUrl: `${url}/bazis-package`, packageFileName: bazisPackageName(row, revision.number),
          },
        };
      });
      // A retried historical turn stays under its original message and may now be the active job.
      const latest = turns.rows.find(turn => turn.status === 'queued' || turn.status === 'running') ??
        turns.rows.reduce<MessageRow | undefined>((last, turn) =>
          !last || (turn.completed_at ?? turn.started_at) >= (last.completed_at ?? last.started_at) ? turn : last, undefined);
      const status = latest ? turnResult(latest).status : 'idle';
      const recovery = status === 'clarify' && !turns.rows.some(turn => turn.dimension_review &&
        (turn.dimension_review.state === 'pending' || turn.dimension_review.state === 'declined')) ? await this.legacyDimensionReview(client, projectId) : undefined;
      return {
        ...projectSummary({ ...row, pending: status === 'pending' }), messages, revisions, activeRevisionId: revisions[0]?.id,
        status: status === 'failed' ? 'error' : status === 'ready' && latest?.kind === 'chat' && !latest.revision_id ? 'answered' : status,
        ...(latest && status === 'pending' ? { activeTurnId: latest.id, activeTurnStartedAt: latest.started_at.toISOString() } : {}),
        ...(recovery && { dimensionReviewRecovery: { turnId: recovery.turnId, ...latest?.dimension_prompt } }),
        ...(latest?.status === 'failed' && latest.kind === 'chat' && !latest.revision_id
          ? { retry: { turnId: latest.id, generation: latest.retry_generation } } : {}),
        error: publicTurnError(latest?.error),
        ...(latest?.status === 'failed' && latest.failure && {failure: latest.failure}),
        clarifications: latest?.status === 'clarify' && latest.reply_text ? [latest.reply_text] : undefined,
      };
    }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async activityTurn(ownerKey: string, projectId: string, turnId: string): Promise<ActivityTurn | null> {
    const result = await this.pool.query<{ status: Status; created_at: Date; attempts: number; lease_token: string | null }>(
      `SELECT t.status,COALESCE((t.request->>'retryStartedAt')::timestamptz,t.created_at) AS created_at,t.attempts,t.lease_token
       FROM web_projects p JOIN web_turns t ON t.project_id=p.id
       WHERE p.owner_key=$1 AND p.id=$2 AND t.id=$3`,
      [ownerKey, projectId, turnId],
    );
    const row = result.rows[0];
    return row ? {
      projectId, turnId, startedAt: row.created_at.toISOString(),
      pending: row.status === 'queued' || row.status === 'running',
      attempts: row.attempts, leaseToken: row.lease_token,
    } : null;
  }

  private async activeDimensionReview(client: PoolClient, projectId: string) {
    const result = await client.query<Pick<DimensionReviewRow, 'id' | 'version' | 'state'> & StoredReviewGroups & {
      has_images: boolean; draft_kind: string; handle_draft: DimensionReviewDraft | null;
    }>(
      `SELECT d.id,d.version,d.state,d.draft->'groups' AS groups,${reviewCalibration} AS calibration,
              d.draft->'snapshot'->>'kind' AS draft_kind,cardinality(d.source_attachment_ids)>0 AS has_images,
              CASE WHEN (d.draft->'snapshot') ? 'measuredHandle' THEN d.draft END AS handle_draft
       FROM web_dimension_reviews d WHERE d.project_id=$1 AND d.state IN ('pending','declined')`, [projectId],
    );
    const review = result.rows[0];
    if (!review) return;
    const { id, version, state, has_images, draft_kind, handle_draft } = review;
    return { id, version, state, has_images, draft_kind, handle_draft, groups: readReviewGroups(review) };
  }

  private async legacyDimensionReview(client: PoolClient, projectId: string): Promise<{ turnId: string; sourceIds: string[]; brief: string } | undefined> {
    const result = await client.query<{ id: string; source_ids: string[] | null; instructions: string[] | null;
      prior: { sourceIds: string[]; brief: string } | null }>(
      `WITH latest AS (
         SELECT t.* FROM web_turns t WHERE t.project_id=$1 ORDER BY COALESCE(t.completed_at,t.created_at) DESC,t.position DESC LIMIT 1
       ), batch AS (
         SELECT t.id,t.position FROM web_turns t CROSS JOIN latest l
         WHERE t.project_id=$1 AND t.position<=l.position AND t.request->>'kind'='chat'
           AND EXISTS (SELECT 1 FROM web_attachments a WHERE a.turn_id=t.id)
         ORDER BY t.position DESC LIMIT 1
       )
       SELECT l.id,
              CASE WHEN l.request->'dimensionReview'->>'action'='prepare' THEN l.request->'dimensionReviewRecovery' END AS prior,
              (SELECT array_agg(a.id ORDER BY a.position) FROM web_attachments a WHERE a.turn_id=b.id) AS source_ids,
              (SELECT array_agg(t.request->>'text' ORDER BY t.position) FROM web_turns t
               WHERE t.project_id=$1 AND t.position BETWEEN b.position AND l.position AND t.request->>'kind'='chat'
                 AND COALESCE(t.request->'dimensionReview'->>'action','') NOT IN ('prepare','confirm','decline')) AS instructions
       FROM latest l LEFT JOIN batch b ON true WHERE l.status='clarify' AND l.request->>'kind'='chat'
         AND NOT (l.request ? 'pendingEdit')
         AND (l.request#>>'{dimensionPrompt,canEstimate}'='true' OR (NOT (l.request ? 'dimensionPrompt')
           AND l.reply_text ~* '(размер|габарит|масштаб|ширин|высот|глубин|оценить|ориентир)'))
         AND (NOT (l.request ? 'dimensionReview') OR (l.request->'dimensionReview'->>'action'='prepare'
           AND NOT EXISTS (SELECT 1 FROM web_revisions r WHERE r.project_id=$1)))
         AND NOT EXISTS (SELECT 1 FROM web_dimension_reviews d WHERE d.turn_id=l.id OR
           (d.project_id=$1 AND d.state IN ('pending','declined')))`, [projectId],
    );
    const row = result.rows[0];
    if (!row) return;
    if (row.prior) {
      const { sourceIds, brief } = row.prior;
      if (Array.isArray(sourceIds) && sourceIds.length && typeof brief === 'string') return { turnId: row.id, sourceIds, brief };
      return;
    }
    if (!row.source_ids?.length) return;
    return { turnId: row.id, sourceIds: row.source_ids, brief: (row.instructions ?? []).filter(Boolean).join('\n') };
  }

  private async bindDimensionReview(client: PoolClient, projectId: string, raw: Extract<WorkRequest, { kind: 'chat' }>, hasUploads: boolean): Promise<{
    request: Extract<WorkRequest, { kind: 'chat' }>; inheritedImages: boolean; confirmedDraft?: DimensionReviewDraft;
  }> {
    const { localDimensionReview: _local, localMeasuredHandleImage: _handleImage, localEdit: _edit, ...request } = raw;
    const active = await this.activeDimensionReview(client, projectId);
    let command = request.dimensionReview;
    const approvesHandle = /^\s*(?:да|построй(?:те)?|собери(?:те)?)[.!?]*\s*$/iu.test(request.text);
    if (!command && !active && !hasUploads && (measuredHandleSide(request.text) || approvesHandle)) {
      const already = await client.query(`SELECT 1 FROM web_dimension_reviews d
        WHERE d.project_id=$1 AND d.state='confirmed' AND (d.draft->'snapshot'->'measuredHandle') ? 'resolution'
          AND d.decision_turn_id=(SELECT id FROM web_turns WHERE project_id=$1 ORDER BY position DESC LIMIT 1)`, [projectId]);
      if (already.rowCount) throw new WebError(409, 'Ответ о ручке уже принят. Откройте результат этого сообщения.');
    }
    if (!command && active) command = { action: 'revise', id: active.id, version: active.version };
    if (!command) return { request, inheritedImages: false };
    if (command.action === 'prepare') {
      const recovery = active ? undefined : await this.legacyDimensionReview(client, projectId);
      if (!recovery || recovery.turnId !== command.id) throw new WebError(409, 'Для этого сообщения согласование уже недоступно. Обновите проект.');
      return { request: { ...request, dimensionReview: command,
        dimensionReviewRecovery: { sourceIds: recovery.sourceIds, brief: recovery.brief } }, inheritedImages: true };
    }
    if (!active || command.id !== active.id || command.version !== active.version) {
      const owned = await client.query('SELECT 1 FROM web_dimension_reviews WHERE project_id=$1 AND id=$2 LIMIT 1', [projectId, command.id]);
      if (!owned.rowCount) throw new WebError(404, 'Предложение размеров не найдено.');
      throw new WebError(409, 'Предложение размеров уже изменилось. Обновите проект.');
    }
    if (measuredHandleDraft(active.handle_draft)) {
      const draft = active.handle_draft, saved = draft.snapshot.measuredHandle;
      if (hasUploads && request.referenceMode === 'text-only')
        throw new WebError(422, 'Для сверки крупного плана укажите режим «С референсами».');
      const chosen = !hasUploads && command.action !== 'decline' ? measuredHandleReply(draft, request.text) : undefined;
      const approvedCloseup = saved.resolution?.method === 'closeup' && !hasUploads && command.action !== 'decline' &&
        (approvesHandle || command.action === 'confirm' && !request.text.trim());
      if (chosen || approvedCloseup) return { request: { ...request, dimensionReview: { ...command, action: 'confirm' } },
        inheritedImages: false, confirmedDraft: chosen };
      return { request: { ...request, text: command.action === 'decline' && !request.text.trim() ? 'Нет.' : request.text,
        dimensionReview: { ...command, action: 'revise' }, localDimensionReview: true, ...(hasUploads && { localMeasuredHandleImage: true }) },
        inheritedImages: hasUploads && active.has_images };
    }
    if (command.action === 'decline' && active.state === 'declined') throw new WebError(409, 'Уточнение размеров уже запрошено.');
    const construction=active.draft_kind==='casework'&&requestsCaseworkConstruction(request.text);
    const local = command.action === 'revise' && !hasUploads && !construction && (active.draft_kind === 'general'
      ? generalReviewIsLocal(request.text, active.groups) : !!readDimensionCorrections(request.text, active.groups)?.length);
    const inheritedImages = command.action === 'revise' && active.has_images && !local &&
      (construction || active.draft_kind === 'general' || needsDimensionReviewImages(request.text, active.groups));
    return { request: { ...request, dimensionReview: command, ...(local && { localDimensionReview: true as const }) }, inheritedImages };
  }

  private async classifyLocalEdit(client: PoolClient, projectId: string, text: string) {
    const { rows: [saved] } = await client.query<{ spec: WebSpec; pending: WebTurnInput['pendingEdit']; casework: boolean | null }>(
      `SELECT r.spec,
        CASE WHEN previous.status='clarify' AND previous.request->>'pendingEditBase'=r.id::text THEN previous.request->'pendingEdit' END AS pending,
        (built.request ? 'caseworkSource' OR (built.request->'dimensionReview'->>'action'='confirm' AND d.draft#>>'{snapshot,kind}'='casework')) AS casework
       FROM web_revisions r JOIN web_turns built ON built.id=r.turn_id AND built.project_id=r.project_id
       LEFT JOIN web_revision_dimension_reviews p ON p.project_id=r.project_id AND p.id=r.id
       LEFT JOIN web_dimension_reviews d ON d.project_id=p.project_id AND d.id=p.review_id AND d.version=p.review_version
       LEFT JOIN LATERAL (SELECT status,request FROM web_turns WHERE project_id=r.project_id ORDER BY position DESC LIMIT 1) previous ON true
       WHERE r.project_id=$1 ORDER BY r.number DESC LIMIT 1`, [projectId],
    );
    return saved && localRevisionEdit(text, saved.spec, saved.pending ?? undefined, saved.casework === true);
  }

  async enqueue(
    ownerKey: string, projectId: string, key: string, original: WorkRequest, uploads: Upload[] = [],
    chooseModel?: () => Promise<WebModelSelection>,
  ) {
    const attempt = (selection?: WebModelSelection) => this.transaction(async (client) => {
      let request = original;
      let confirmedDraft: DimensionReviewDraft | undefined;
      await this.checkReleaseGate(client, ownerKey);
      await this.ownedProject(client, ownerKey, projectId, true);
      const existing = await client.query<TurnRow & { model_id: string | null }>(
        `SELECT t.id,t.status,t.request_hash,t.request->>'modelId' AS model_id,r.id AS revision_id
         FROM web_turns t LEFT JOIN web_revisions r ON r.turn_id=t.id
         WHERE t.project_id=$1 AND t.request_key=$2`,
        [projectId, key],
      );
      const saved = existing.rows[0];
      if (saved) {
        // An omitted model in a replay refers to the selection recorded by the initial request.
        const identity = request.kind === 'chat' && !request.modelId ? { ...request, modelId: saved.model_id ?? undefined } : request;
        if (saved.request_hash !== requestHash(identity, uploads)) {
          throw new WebError(409, 'Ключ повтора уже использован с другими данными.');
        }
        return turnResult(saved);
      }
      const active = await client.query(
        "SELECT 1 FROM web_turns WHERE project_id=$1 AND status IN ('queued','running')",
        [projectId],
      );
      if (active.rowCount) throw new WebError(409, 'Проект уже обрабатывается.');
      if (request.kind === 'chat') {
        const bound = await this.bindDimensionReview(client, projectId, request, uploads.length > 0);
        request = bound.request;
        confirmedDraft = bound.confirmedDraft;
        const action = request.dimensionReview?.action;
        if (!action && !uploads.length) {
          const localEdit = await this.classifyLocalEdit(client, projectId, request.text);
          if (localEdit) request = { ...request, localEdit };
        }
        if (request.localEdit !== 'exact' && action !== 'confirm' && action !== 'decline' && !(action === 'revise' && request.localDimensionReview)) {
          if (!selection) return NEED_MODEL;
          const selected = selection.model;
          if (selected === undefined) throw new WebError(503, 'Каталог моделей временно недоступен. Повторите отправку.');
          if (!selected || selected.id !== selection.id || (request.modelId !== undefined && request.modelId !== selected.id))
            throw new WebError(400, 'Выберите модель из каталога.');
          if (!selected.available) throw new WebError(422, selected.reason || 'Выбранная модель сейчас недоступна.');
          if (request.referenceMode === 'text-only' && uploads.length) {
            throw new WebError(422, 'Уберите новые фото из сообщения или выберите модель с фото и режим «С референсами».');
          }
          if (!selected.vision && request.referenceMode !== 'text-only') {
            const prior = !uploads.length && !action ? await client.query(
              `SELECT 1 FROM web_attachments a JOIN web_turns t ON t.id=a.turn_id WHERE t.project_id=$1 LIMIT 1`, [projectId],
            ) : null;
            if (bound.inheritedImages || uploads.length || prior?.rowCount) {
              throw new WebError(422, `Модель «${selected.name}» не принимает фото. Выберите модель с поддержкой фото или режим «Только текст» без новых вложений.`);
            }
          }
          request = { ...request, modelId: selected.id, modelName: selected.name };
        }
      }
      if (request.kind === 'material' || request.kind === 'rebuild') {
        const version = await client.query<{ id: string }>(
          'SELECT id FROM web_revisions WHERE project_id=$1 ORDER BY number DESC LIMIT 1',
          [projectId],
        );
        if (version.rows[0]?.id !== request.baseRevisionId) {
          throw new WebError(409, request.kind === 'rebuild'
            ? 'Для пересборки выберите актуальную редакцию проекта.'
            : 'Выберите последнюю редакцию проекта и повторите смену материала.');
        }
      }
      const identity = original.kind === 'chat' && request.kind === 'chat' ? { ...original, modelId: request.modelId } : original;
      const turn = await this.insertTurn(client, projectId, key, requestHash(identity, uploads), request, uploads);
      const decision = request.kind === 'chat' ? request.dimensionReview : undefined;
      if (decision?.action === 'confirm' || decision?.action === 'decline') {
        await client.query(`UPDATE web_dimension_reviews SET state=$4,decision_turn_id=$5,draft=COALESCE($6::jsonb,draft)
          WHERE project_id=$1 AND id=$2 AND version=$3`,
          [projectId, decision.id, decision.version, decision.action === 'confirm' ? 'confirmed' : 'declined', turn.id, confirmedDraft ?? null]);
        if (decision.action === 'decline') {
          await client.query(`UPDATE web_turns SET status='clarify',reply_text=$2,completed_at=clock_timestamp(),
              request=request || '{"execution":"local-parameters"}'::jsonb WHERE id=$1`,
            [turn.id, 'Напишите, какие размеры нужно уточнить, или приложите новый эскиз.']);
          turn.status = 'clarify';
        }
      }
      await client.query('UPDATE web_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return turnResult(turn);
    });
    const first = await attempt();
    if (first !== NEED_MODEL) return first;
    // Release the project lock while the catalogue loads. The write repeats the owner and version checks.
    if (!chooseModel) throw new WebError(503, 'Каталог моделей временно недоступен. Повторите отправку.');
    const second = await attempt(await chooseModel());
    if (second === NEED_MODEL) throw new WebError(503, 'Каталог моделей временно недоступен. Повторите отправку.');
    return second;
  }

  async attachment(ownerKey: string, projectId: string, attachmentId: string) {
    const result = await this.pool.query<{ mime_type: Upload['mimeType']; bytes: Buffer }>(
      `SELECT a.mime_type,a.bytes
       FROM web_attachments a JOIN web_turns t ON t.id=a.turn_id JOIN web_projects p ON p.id=t.project_id
       WHERE a.id=$1 AND p.id=$2 AND p.owner_key=$3`,
      [attachmentId, projectId, ownerKey],
    );
    if (!result.rows[0]) throw new WebError(404, 'Вложение не найдено.');
    return result.rows[0];
  }

  async retry(ownerKey: string, projectId: string, turnId: string, generation: number) {
    return this.transaction(async (client) => {
      const verification=await this.checkReleaseGate(client, ownerKey, {projectId,turnId,generation});
      await this.ownedProject(client, ownerKey, projectId, true);
      const target = await client.query<TurnRow & { kind: WorkRequest['kind']; retry_generation: number; dimension_review: DimensionReviewCommand | null; position: string }>(
        `SELECT t.id,t.status,t.request_hash,r.id AS revision_id,t.request->>'kind' AS kind,
                t.position,t.request->'dimensionReview' AS dimension_review,
                COALESCE((t.request->>'retryGeneration')::integer,0) AS retry_generation
         FROM web_turns t LEFT JOIN web_revisions r ON r.turn_id=t.id
         WHERE t.project_id=$1 AND t.id=$2 FOR UPDATE OF t`,
        [projectId, turnId],
      );
      const row = target.rows[0];
      if (!row) throw new WebError(404, 'Сообщение не найдено.');
      if (row.kind !== 'chat') throw new WebError(409, 'Повтор доступен для сообщений чата.');
      if (generation === row.retry_generation - 1) return turnResult(row);
      if (row.status !== 'failed' || row.revision_id) throw new WebError(409, 'Этот запрос уже обработан или выполняется.');
      if (generation !== row.retry_generation) throw new WebError(409, 'Состояние запроса изменилось. Обновите проект.');
      const active = await client.query("SELECT 1 FROM web_turns WHERE project_id=$1 AND status IN ('queued','running')", [projectId]);
      if (active.rowCount) throw new WebError(409, 'Проект уже обрабатывается.');
      const review = row.dimension_review;
      if (review) {
        const later = await client.query('SELECT 1 FROM web_turns WHERE project_id=$1 AND position>$2 LIMIT 1', [projectId, row.position]);
        if (later.rowCount) throw new WebError(409, 'Появилось более новое согласование. Откройте актуальное сообщение.');
        if (review.action !== 'prepare') {
          const state = await client.query<Pick<DimensionReviewRow, 'state' | 'decision_turn_id'>>(
            'SELECT state,decision_turn_id FROM web_dimension_reviews WHERE project_id=$1 AND id=$2 AND version=$3',
            [projectId, review.id, review.version],
          );
          const draft = state.rows[0];
          const valid = review.action === 'confirm' ? draft?.state === 'confirmed' && draft.decision_turn_id === turnId :
            draft?.state === 'pending' || draft?.state === 'declined';
          if (!valid) throw new WebError(409, 'Предложение размеров уже изменилось. Обновите проект.');
        }
      } else if (await this.activeDimensionReview(client, projectId)) {
        throw new WebError(409, 'В проекте есть актуальное предложение размеров. Уточните или подтвердите его.');
      }

      await client.query(
        `UPDATE web_turns SET status='queued', attempts=0, reply_text=NULL, error=NULL, completed_at=NULL,
                request=(request - 'execution' - 'failure' - 'releaseVerification') || jsonb_build_object('retryStartedAt',clock_timestamp(),
                  'retryGeneration',$2::integer,'firstOutcome',coalesce(request->>'firstOutcome','failed'))
                  || CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('releaseVerification',$3::text) END
         WHERE id=$1`,
        [turnId, generation + 1, verification??null],
      );
      await client.query('UPDATE web_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return turnResult({ ...row, status: 'queued' });
    });
  }

  async artifact(ownerKey: string, projectId: string, revisionId: string, kind: ArtifactKind) {
    const [field, contentType] = artifactFields[kind];
    const isViewerAsset = kind === 'glb';
    const isScene = kind === 'scene';
    const selection = isViewerAsset ? 'CASE WHEN r.preview_version=$4 THEN r.glb ELSE cache.glb END' : `r.${field}`;
    const values = isViewerAsset ? [revisionId, projectId, ownerKey, PREVIEW_VERSION] : [revisionId, projectId, ownerKey];
    const result = await this.pool.query<ProjectRow & {
      number: number; spec?: WebSpec; camera?: unknown; content: Buffer | Scene | Estimate | null;
    }>(
      `SELECT p.name,r.number,${selection} AS content${isScene ? ",r.spec,built.request#>'{compoundSource,plan,evidence,camera}' AS camera" : ''}
       FROM web_revisions r JOIN web_projects p ON p.id=r.project_id
       ${isViewerAsset ? 'LEFT JOIN web_derived_previews cache ON cache.revision_id=r.id AND cache.version=$4' : ''}
       ${isScene ? 'JOIN web_turns built ON built.id=r.turn_id AND built.project_id=p.id' : ''}
       WHERE r.id=$1 AND p.id=$2 AND p.owner_key=$3`, values,
    );
    const row = result.rows[0];
    if (!row) throw new WebError(404, 'Редакция не найдена.');
    if (isViewerAsset && !row.content) row.content = await this.viewerPreview(ownerKey, projectId, revisionId);
    if (isScene && row.spec) row.content = revisionPreview(row.content as Scene,row.spec,row.camera);
    return { contentType, data: row.content, name: artifactName(row, row.number, kind), number: row.number };
  }

  private viewerPreview(ownerKey: string, projectId: string, revisionId: string) {
    // The caller already scoped the revision to its owner. One cold request per revision and one renderer per process.
    const pending = this.previewFlights.get(revisionId);
    if (pending) return pending;
    const task = this.previewTail.then(async () => {
      const result = await this.pool.query<{ current: Buffer | null; archived: Buffer | null; scene: Scene | null }>(
        `SELECT cache.glb AS current,CASE WHEN cache.glb IS NULL THEN r.glb END AS archived,
                CASE WHEN cache.glb IS NULL THEN r.scene END AS scene
         FROM web_revisions r JOIN web_projects p ON p.id=r.project_id
         LEFT JOIN web_derived_previews cache ON cache.revision_id=r.id AND cache.version=$4
         WHERE r.id=$1 AND p.id=$2 AND p.owner_key=$3`, [revisionId, projectId, ownerKey, PREVIEW_VERSION],
      );
      const source = result.rows[0];
      if (!source) throw new WebError(404, 'Редакция не найдена.');
      if (source.current) return source.current;
      if (!source.scene || !source.archived) throw new WebError(422, 'Предпросмотр редакции недоступен.');
      let derived: Buffer;
      try { derived = await deriveViewerPreview(source.scene, source.archived); }
      catch { return source.archived; }
      await this.pool.query(`INSERT INTO web_derived_previews(revision_id,version,glb)
        SELECT id,$2,$3 FROM web_revisions WHERE id=$1 ON CONFLICT DO NOTHING`, [revisionId, PREVIEW_VERSION, derived]);
      return derived;
    }).finally(() => this.previewFlights.delete(revisionId));
    this.previewFlights.set(revisionId, task);
    this.previewTail = task.catch(() => undefined);
    return task;
  }

  async bazisPackageSource(ownerKey: string, projectId: string, revisionId: string) {
    const result = await this.pool.query<Pick<ProjectRow, 'name'> & {
      number: number; scene: Scene; glb: Buffer; b3d: Buffer; created_at: Date;
    }>(
      `SELECT p.name,r.number,r.scene,r.glb,r.b3d,r.created_at
       FROM web_revisions r JOIN web_projects p ON p.id=r.project_id
       WHERE r.id=$1 AND p.id=$2 AND p.owner_key=$3`,
      [revisionId, projectId, ownerKey],
    );
    const row = result.rows[0];
    if (!row) throw new WebError(404, 'Редакция не найдена.');
    return {
      projectName: row.name, revisionId, revision: row.number,
      fileName: bazisPackageName(row, row.number), createdAt: row.created_at,
      scene: row.scene, glb: row.glb, b3d: row.b3d,
    };
  }

  async claim(lane?: WorkLane): Promise<Job | null> {
    const result = await this.pool.query<Job>(
      `WITH claimed AS (UPDATE web_turns t
       SET status='running', attempts=attempts+1, lease_token=$1, lease_until=now()+interval '180 seconds'
       WHERE t.id=(SELECT id FROM web_turns
                   WHERE (status='queued' OR (status='running' AND lease_until<=now()))
                     AND ($2::text IS NULL OR ($2='local') = COALESCE((request->>'kind'='material' OR
                       request->>'kind'='chat' AND NOT(request ? 'releaseVerification') AND (
                         request->>'localEdit' IN ('exact','candidate') OR request->'dimensionReview'->>'action'='confirm' OR
                         request->'dimensionReview'->>'action'='revise' AND request->'localDimensionReview'='true'::jsonb
                       )),false))
                   ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING t.id,t.project_id,t.request,t.lease_token,t.lease_until,
                 COALESCE((t.request->>'retryStartedAt')::timestamptz,t.created_at) AS created_at,t.attempts
      ), interrupted AS (
        UPDATE web_model_receipts c SET status='failed',finished_at=GREATEST(clock_timestamp(),c.started_at),error_code='PROVIDER_INTERRUPTED'
        FROM claimed WHERE c.turn_id=claimed.id AND c.status='running'
      ) SELECT * FROM claimed`,
      [randomUUID(), lane ?? null],
    );
    return result.rows[0] ?? null;
  }

  async deferLocalEdit(job: Job): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE web_turns SET status='queued', lease_token=NULL, lease_until=NULL, request=request - 'localEdit', attempts=attempts-1
       WHERE id=$1 AND project_id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()
         AND request->>'localEdit'='candidate'`, [job.id, job.project_id, job.lease_token],
    );
    return !!result.rowCount;
  }

  async writeProviderReceipt(job: Job, receipt: ProviderCallReceipt): Promise<void> {
    const active = `WITH active AS (
      SELECT id FROM web_turns WHERE id=$1 AND project_id=$2 AND lease_token=$3 AND status='running'
        AND lease_until>clock_timestamp() FOR UPDATE
    )`;
    const scope = [job.id, job.project_id, job.lease_token, receipt.id];
    const result = receipt.status === 'running'
      ? await this.pool.query(`${active}
        INSERT INTO web_model_receipts (id,turn_id,provider_id,model_id,stage,status,started_at,reasoning_effort)
        SELECT $4,id,$5,$6,$7,'running',$8,$9 FROM active`,
      [...scope, receipt.providerId, receipt.modelId, receipt.stage ?? null, receipt.startedAt, receipt.reasoningEffort ?? null])
      : await this.pool.query(`${active}
        UPDATE web_model_receipts c SET status=$5,finished_at=$6,validation=$7,error_code=$8,operation=$9,
          duration_ms=$10,prompt_tokens=$11,completion_tokens=$12,reasoning_tokens=$13,cached_tokens=$14,
          attempted_operation=$15,rejection_kind=$16,schema_path=$17
        FROM active WHERE c.id=$4 AND c.turn_id=active.id AND c.status='running'`,
      [...scope, receipt.status, receipt.finishedAt, receipt.validation ?? null, receipt.errorCode ?? null,
        receipt.operation ?? null, receipt.durationMs ?? null, receipt.usage?.promptTokens ?? null,
        receipt.usage?.completionTokens ?? null, receipt.usage?.reasoningTokens ?? null, receipt.usage?.cachedTokens ?? null,
        receipt.attemptedOperation ?? null, receipt.rejectionKind ?? null, receipt.schemaPath ?? null]);
    if (result.rowCount !== 1) throw new Error('The turn no longer owns the provider receipt.');
  }

  async hasReleaseGlmReceipt(job: Job): Promise<boolean> {
    const request = job.request;
    if (request.kind!=='chat'||typeof request.releaseVerification!=='string'||
        !Number.isSafeInteger(request.retryGeneration)) return false;
    const [provider, model] = LEGACY_GLM_MODEL.id.split('/');
    const result = await this.pool.query<{verified:boolean}>(`SELECT EXISTS (
      SELECT 1 FROM web_turns t JOIN web_model_receipts c ON c.turn_id=t.id
      WHERE t.id=$1 AND t.project_id=$2 AND t.lease_token=$3 AND t.status='running'
        AND t.lease_until>clock_timestamp() AND t.request->>'releaseVerification'=$4
        AND t.request->>'retryGeneration'=$5::text AND c.provider_id=$6 AND c.model_id=$7
        AND c.status='completed' AND c.validation='command-validated' AND c.operation IS NOT NULL
        AND c.started_at >= (t.request->>'retryStartedAt')::timestamptz
      ) AS verified`,
    [job.id,job.project_id,job.lease_token,request.releaseVerification,String(request.retryGeneration),provider,model]);
    return result.rows[0]?.verified===true;
  }

  async providerReceipt(owner: string, projectId: string, turnId: string) {
    const result = await this.pool.query<ReceiptRow & { turn_status: Status; turn_execution: string | null; artifact_review: unknown }>(
      `SELECT t.status AS turn_status,t.request->>'execution' AS turn_execution,t.request->'artifactReview' AS artifact_review,${receiptColumns}
       FROM web_projects p JOIN web_turns t ON t.project_id=p.id
       LEFT JOIN web_model_receipts c ON c.turn_id=t.id
       WHERE p.owner_key=$1 AND p.id=$2 AND t.id=$3 ORDER BY c.started_at,c.id`,
      [owner, projectId, turnId],
    );
    const first = result.rows[0];
    if (!first) return null;
    const execution = turnExecution(first.turn_execution);
    return { turnId, status: first.turn_status, calls: result.rows.filter(row => row.id).map(receiptDto), ...(execution && { execution }),
      ...(first.artifact_review!==null && typeof first.artifact_review==='object' && {artifactReview:first.artifact_review}) };
  }

  async lastProviderOutcomes(owner: string) {
    const result = await this.pool.query<ReceiptRow & { turn_id: string; project_id: string }>(
      `SELECT DISTINCT ON (c.status) ${receiptColumns},
              t.id AS turn_id,p.id AS project_id
       FROM web_model_receipts c JOIN web_turns t ON t.id=c.turn_id JOIN web_projects p ON p.id=t.project_id
       WHERE p.owner_key=$1 AND c.status IN ('completed','failed') AND c.finished_at IS NOT NULL
       ORDER BY c.status,c.finished_at DESC,c.id DESC`,
      [owner],
    );
    function latest(status: ReceiptRow['status']) {
      const row = result.rows.find(item => item.status === status);
      return row ? { ...receiptDto(row), turnId: row.turn_id, projectId: row.project_id } : null;
    }
    return { lastSuccess: latest('completed'), lastError: latest('failed') };
  }

  /** First attempts on employee projects. Imported/retried rows that lack the original outcome stay unknown. */
  async firstRequestMetrics(owner:string) {
    const {rows:[counts]}=await this.pool.query<Record<string,number>>(
      `WITH firsts AS (
        SELECT picked.*,r.id AS revision_id FROM web_projects p
        JOIN LATERAL (SELECT id,request,status FROM web_turns WHERE project_id=p.id AND request->>'kind'='chat'
          ORDER BY position LIMIT 1) picked ON true
        LEFT JOIN web_revisions r ON r.turn_id=picked.id WHERE p.owner_key=$1 AND NOT p.is_demo
      ), statuses AS (
        SELECT coalesce(request->>'firstOutcome',CASE WHEN coalesce((request->>'retryGeneration')::int,0)>0 THEN 'unknown'
          WHEN status='ready' AND revision_id IS NOT NULL THEN 'built' WHEN status='ready' THEN 'answered'
          WHEN status IN ('queued','running') THEN 'pending' ELSE status END) AS first FROM firsts)
        SELECT count(*)::int AS total,count(*) FILTER(WHERE first='built')::int AS built,
          count(*) FILTER(WHERE first='clarify')::int AS clarifications,count(*) FILTER(WHERE first='failed')::int AS failures,
          count(*) FILTER(WHERE first='answered')::int AS answers,count(*) FILTER(WHERE first='pending')::int AS pending,
          count(*) FILTER(WHERE first='unknown')::int AS unknown FROM statuses`,[owner]);
    const decisions=counts.built+counts.clarifications+counts.failures;
    return {...counts,decisions,shares:decisions?{built:counts.built/decisions,clarifications:counts.clarifications/decisions,
      failures:counts.failures/decisions}:null};
  }

  async currentRevision(job: Job) {
    const result = await this.pool.query<{ id: string; spec: WebSpec; scene: Scene }>(
      `SELECT r.id,r.spec,r.scene FROM web_turns t JOIN web_revisions r ON r.project_id=t.project_id AND r.created_at<=t.created_at
       WHERE t.project_id=$1 AND t.id=$2 ORDER BY r.number DESC LIMIT 1`,
      [job.project_id, job.id],
    );
    return result.rows[0];
  }

  async pendingEdit(job: Job, baseId: string): Promise<WebTurnInput['pendingEdit']> {
    const result = await this.pool.query<{pending: WebTurnInput['pendingEdit']}>(
      `SELECT CASE WHEN previous.status='clarify' AND previous.request->>'pendingEditBase'=$3 THEN previous.request->'pendingEdit' END AS pending
       FROM web_turns t JOIN LATERAL (SELECT status,request FROM web_turns WHERE project_id=t.project_id AND position<t.position
         ORDER BY position DESC LIMIT 1) previous ON true WHERE t.project_id=$1 AND t.id=$2`,
      [job.project_id, job.id, baseId]);
    return result.rows[0]?.pending ?? undefined;
  }

  async checkpoints(job: Job) {
    const {rows} = await this.pool.query<{steps: Record<string, unknown>}>('SELECT steps FROM web_turn_checkpoints WHERE id=$1', [job.id]);
    const reusable:Record<string,unknown>[]=[];
    if(job.request.kind==='chat'&&!job.request.dimensionReview&&isPureEstimateApproval(job.request.text)){
      const {rows:preceding}=await this.pool.query<{steps:Record<string,unknown>|null;status:string;text:string|null}>(
        `SELECT saved.steps,previous.status,previous.request->>'text' AS text
        FROM web_turns active JOIN LATERAL (
          SELECT previous.id,previous.status,previous.request,previous.position FROM web_turns previous
          WHERE previous.project_id=active.project_id AND previous.position<active.position
          ORDER BY previous.position DESC LIMIT 3
        ) previous ON true
        LEFT JOIN web_turn_checkpoints saved ON saved.id=previous.id
        WHERE active.id=$1 AND active.project_id=$2 AND active.lease_token=$3 AND active.status='running'
          AND active.lease_until>clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM web_attachments incoming WHERE incoming.turn_id=active.id)
        ORDER BY previous.position DESC`,
        [job.id,job.project_id,job.lease_token]);
      for(const previous of preceding){
        if(previous.status!=='clarify')break;
        if(previous.steps)reusable.push(previous.steps);
        if(!previous.text||!isPureEstimateApproval(previous.text))break;
      }
    }
    return {
      values: new Map([...reusable.reverse().flatMap(steps=>Object.entries(steps)),...Object.entries(rows[0]?.steps??{})]),
      save: async (key: string, data: unknown) => {
        const result = await this.pool.query(`WITH active AS (
          SELECT id FROM web_turns WHERE id=$1 AND project_id=$2 AND lease_token=$3 AND status='running'
            AND lease_until>clock_timestamp() FOR UPDATE)
          INSERT INTO web_turn_checkpoints (id,steps) SELECT id,jsonb_build_object($4::text,$5::jsonb) FROM active
          ON CONFLICT (id) DO UPDATE SET steps=web_turn_checkpoints.steps || EXCLUDED.steps`,
        [job.id,job.project_id,job.lease_token,key,JSON.stringify(data)]);
        if (result.rowCount !== 1) throw new Error('Ход передан другому обработчику.');
      },
    };
  }

  async previousCompoundReading(job: Job, images: ReviewAttachment[]): Promise<WebTurnInput['previousCompoundReading']> {
    if (!images.length || images.some(image => image.source !== 'project')) return;
    const only = images.length === 1 ? images[0] : undefined;
    const { rows } = await this.pool.query<{ reading: NonNullable<WebTurnInput['previousCompoundReading']>; priority: number }>(`
      WITH active AS (
        SELECT id, project_id, position FROM web_turns
        WHERE id=$1 AND project_id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM web_attachments WHERE turn_id=$1)
      ), prior AS (
        SELECT t.id,t.status,t.reply_text FROM web_turns t JOIN active ON t.project_id=active.project_id AND t.position<active.position
        ORDER BY t.position DESC LIMIT 1
      )
      SELECT reading.value AS reading,0 AS priority
      FROM prior JOIN web_turn_checkpoints saved ON saved.id=prior.id CROSS JOIN LATERAL jsonb_each(saved.steps) reading
      WHERE prior.status='clarify' AND reading.value->>'kind'=$4 AND reading.value->'sourceHashes'=$5::jsonb
      UNION ALL
      SELECT jsonb_build_object('observation',reading.value) AS reading,1 AS priority
      FROM active JOIN web_turns source ON source.id=$6 AND source.project_id=active.project_id AND source.position<active.position
      JOIN web_attachments a ON a.turn_id=source.id AND a.id=$7
      JOIN web_turn_checkpoints saved ON saved.id=source.id CROSS JOIN LATERAL jsonb_each(saved.steps) reading
      WHERE source.status='clarify' AND reading.value->>'kind'='compound'
        AND EXISTS (SELECT 1 FROM prior WHERE status='clarify' AND reply_text=$8)
        AND NOT EXISTS (SELECT 1 FROM web_attachments other WHERE other.turn_id=source.id AND other.id<>a.id)
      ORDER BY priority LIMIT 2`, [job.id, job.project_id, job.lease_token, compoundScaleReading,
      JSON.stringify(images.map(image => image.contentHash)), only?.sourceTurnId ?? null, only?.attachmentId ?? null, compoundPhotoScaleQuestion]);
    if (rows[0]?.priority === 0 || rows.length === 1) return rows[0]?.reading;
  }

  async confirmedPixels(job: Job, sourceIds: string[], numbers: readonly number[]): Promise<Map<number,Buffer>> {
    const samples=new Map(numbers.filter(n=>Number.isInteger(n)&&n>=1&&n<=sourceIds.length).map(n=>[sourceIds[n-1],n]));
    if (!samples.size) return new Map();
    const result=await this.pool.query<{id:string;bytes:Buffer}>(`SELECT a.id,a.bytes
      FROM web_turns active JOIN web_turns source ON source.project_id=active.project_id AND source.position<=active.position
      JOIN web_attachments a ON a.turn_id=source.id WHERE active.id=$1 AND active.project_id=$2 AND active.lease_token=$3
        AND active.status='running' AND active.lease_until>clock_timestamp() AND a.id=ANY($4::uuid[])
      `,[job.id,job.project_id,job.lease_token,[...samples.keys()]]);
    if(result.rows.length!==samples.size)throw Error('Отсутствует исходный кадр для проверки подтверждённой конструкции.');
    return new Map(result.rows.map(row=>[samples.get(row.id)!,row.bytes]));
  }

  async currentCaseworkSource(job: Job): Promise<(StoredCaseworkSource & {revisionId:string}) | undefined> {
    // Read only the recipe that produced this revision. An unrelated intervening
    // edit must never be reverted by replaying an older dimension approval.
    const result=await this.pool.query<{id:string;source:StoredCaseworkSource|null;draft:DimensionReviewDraft|null;source_ids:string[]|null}>(
      `SELECT r.id, built.request->'caseworkSource' AS source,
        CASE WHEN built.request->'dimensionReview'->>'action'='confirm' AND d.draft#>>'{snapshot,kind}'='casework' THEN d.draft END AS draft,
        d.source_attachment_ids AS source_ids
      FROM web_turns t
      JOIN LATERAL (SELECT id,turn_id FROM web_revisions WHERE project_id=t.project_id AND created_at<=t.created_at ORDER BY number DESC LIMIT 1) r ON true
      JOIN web_turns built ON built.project_id=t.project_id AND built.id=r.turn_id
      LEFT JOIN web_revision_dimension_reviews p ON p.project_id=t.project_id AND p.id=r.id
      LEFT JOIN web_dimension_reviews d ON d.project_id=p.project_id AND d.id=p.review_id AND d.version=p.review_version
      WHERE t.project_id=$1 AND t.id=$2 AND t.lease_token=$3 AND t.status='running' AND t.lease_until>clock_timestamp()`,
      [job.project_id,job.id,job.lease_token]);
    const row=result.rows[0];
    if(row?.source)return {...row.source,revisionId:row.id};
    if(row?.draft)return {input:reviewedCaseworkInput(normalizeStoredPhotoReview(row.draft)),sourceIds:row.source_ids??[],revisionId:row.id};
  }

  async currentReferenceSource(job: Job): Promise<{ sourceIds: string[]; compound?: StoredCompoundSource } | undefined> {
    const result = await this.pool.query<{ compound: StoredCompoundSource | null; source_ids: string[] | null }>(
      `SELECT built.request->'compoundSource' AS compound,
        coalesce(d.source_attachment_ids,
          CASE WHEN jsonb_typeof(built.request->'referenceSourceIds')='array' THEN
            ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(built.request->'referenceSourceIds')) END,
          (SELECT array_agg(a.id ORDER BY a.position) FROM web_attachments a WHERE a.turn_id=built.id)) AS source_ids
       FROM web_turns active
       JOIN LATERAL (SELECT id,turn_id FROM web_revisions WHERE project_id=active.project_id AND created_at<=active.created_at
         ORDER BY number DESC LIMIT 1) r ON true
       JOIN web_turns built ON built.project_id=active.project_id AND built.id=r.turn_id
       LEFT JOIN web_revision_dimension_reviews p ON p.project_id=active.project_id AND p.id=r.id
       LEFT JOIN web_dimension_reviews d ON d.project_id=p.project_id AND d.id=p.review_id AND d.version=p.review_version
       WHERE active.project_id=$1 AND active.id=$2 AND active.lease_token=$3 AND active.status='running' AND active.lease_until>clock_timestamp()`,
      [job.project_id,job.id,job.lease_token]);
    const saved = result.rows[0];
    if (saved?.compound?.sourceIds.length) return { sourceIds: saved.compound.sourceIds, compound: saved.compound };
    if (saved?.source_ids?.length) return { sourceIds: saved.source_ids };
  }

  async publishedReference(job: Job, number: number) {
    const result = await this.pool.query<{ spec: WebSpec; scene: Scene; number: number; created_at: Date }>(
      `SELECT r.spec,r.scene,r.number,r.created_at FROM web_revisions r
       JOIN web_turns published ON published.id=r.turn_id AND published.project_id=r.project_id AND published.status='ready'
       JOIN web_turns active ON active.id=$2 AND active.project_id=r.project_id AND active.lease_token=$3
         AND active.status='running' AND active.lease_until>clock_timestamp()
       WHERE r.project_id=$1 AND r.number=$4
         AND r.number < (SELECT max(other.number) FROM web_revisions other WHERE other.project_id=$1 AND other.created_at<=active.created_at)`,
      [job.project_id, job.id, job.lease_token, number],
    );
    return result.rows[0] ?? null;
  }

  async rebuildSource(projectId: string, revisionId: string) {
    const result = await this.pool.query<{ spec: WebSpec; scene:Scene; estimate: Estimate }>(
      'SELECT spec,scene,estimate FROM web_revisions WHERE project_id=$1 AND id=$2',
      [projectId, revisionId],
    );
    return result.rows[0] ?? null;
  }
  async renew(job: Job): Promise<Date | null> {
    const result = await this.pool.query<{ lease_until: Date }>(
      `UPDATE web_turns SET lease_until=clock_timestamp()+interval '180 seconds'
       WHERE id=$1 AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp()
       RETURNING lease_until`,
      [job.id, job.lease_token],
    );
    return result.rows[0]?.lease_until ?? null;
  }

  async history(job: Job): Promise<History> {
    const result = await this.pool.query<Pick<MessageRow, 'questions'> & { text: string; reply_text: string | null }>(
      `SELECT t.request->>'text' AS text,t.request->'questions' AS questions,
              CASE WHEN t.completed_at<=active.created_at THEN t.reply_text END AS reply_text
       FROM web_turns t JOIN web_turns active ON active.project_id=t.project_id AND active.id=$2
       WHERE t.project_id=$1 AND t.position<active.position AND (t.request->>'kind') IS DISTINCT FROM 'rebuild'
       ORDER BY t.position DESC LIMIT 24`,
      [job.project_id, job.id],
    );
    return result.rows.reverse().flatMap(({ text, reply_text, questions }): History => {
      const user = { role: 'user' as const, text };
      if (reply_text === null) return [user];
      const context = questions?.length ? reply_text + '\n' + JSON.stringify({ questions }) : reply_text;
      return [user, { role: 'assistant', text: context }];
    });
  }

  async dimensionReviewContext(job: Job): Promise<DimensionReviewContext | undefined> {
    if (job.request.kind !== 'chat' || !job.request.dimensionReview) return;
    const { dimensionReview: command, dimensionReviewRecovery } = job.request;
    if (command.action === 'prepare') {
      if (!dimensionReviewRecovery) throw new Error('У хода отсутствуют исходники для согласования размеров.');
      return dimensionReviewRecovery;
    }
    const result = await this.pool.query<DimensionReviewRow>(
      `SELECT d.id,d.version,d.draft,d.state,d.source_attachment_ids,d.brief,d.decision_turn_id
       FROM web_dimension_reviews d JOIN web_turns t ON t.id=$4 AND t.project_id=d.project_id AND t.lease_token=$5
         AND t.status='running' AND t.lease_until>clock_timestamp()
       WHERE d.project_id=$1 AND d.id=$2 AND d.version=$3`,
      [job.project_id, command.id, command.version, job.id, job.lease_token],
    );
    const row = result.rows[0];
    if (!row || !(command.action === 'confirm' ? row.state === 'confirmed' && row.decision_turn_id === job.id :
      row.state === 'pending' || row.state === 'declined')) throw new Error('Согласуемая версия размеров больше недоступна.');
    return { draft: normalizeStoredPhotoReview(row.draft), sourceIds: row.source_attachment_ids, brief: row.brief };
  }

  private imageCatalogue(rows: ImageRow[], job: Job) {
    return rows.map(row => ({ name: row.name, mimeType: row.mime_type,
      source: row.turn_id === job.id ? 'current' as const : 'project' as const,
      sourceTurnId: row.turn_id, sourceTurnOffset: row.turn_offset ?? undefined,
      sourceImageNumber: row.image_number, attachmentId: row.id, data: row.id, byteLength: row.byte_length }));
  }

  async images(job: Job, directory: string, review?: DimensionReviewContext, savedReference?: { sourceIds: string[] }): Promise<ReviewAttachment[]> {
    const action = job.request.kind === 'chat' ? job.request.dimensionReview?.action : undefined;
    if (action === 'confirm' || action === 'decline') return [];
    if (review) {
      const sourceIds = review.sourceIds;
      const consultOriginal = action==='revise' && review.draft &&
        (review.draft.snapshot.kind === 'general' || review.draft.snapshot.kind==='casework'&&requestsCaseworkConstruction(job.request.text) ||
          needsDimensionReviewImages(job.request.text,review.draft.groups));
      const { rows } = await this.pool.query<ImageRow>(
        `SELECT a.id,a.name,a.mime_type,a.turn_id,CASE WHEN t.id=active.id THEN 0 ELSE NULL END AS turn_offset,
                a.position+1 AS image_number,octet_length(a.bytes) AS byte_length
         FROM web_turns active JOIN web_turns t ON t.project_id=active.project_id AND t.position<=active.position
         JOIN web_attachments a ON a.turn_id=t.id
         WHERE active.project_id=$1 AND active.id=$2 AND active.lease_token=$3 AND active.status='running'
           AND active.lease_until>clock_timestamp() AND (a.id=ANY($4::uuid[]) OR a.turn_id=active.id)
           AND ($5::boolean OR EXISTS (SELECT 1 FROM web_attachments fresh WHERE fresh.turn_id=active.id))
         ORDER BY array_position($4::uuid[],a.id) NULLS LAST,t.position,a.position`,
        [job.project_id, job.id, job.lease_token, sourceIds, action === 'prepare' || !!consultOriginal],
      );
      if ((rows.length || action === 'prepare') && sourceIds.some((source) => !rows.some(row => row.id === source)))
        throw new Error('Сохранённые исходники согласования недоступны.');
      return this.readImages(job, directory, this.imageCatalogue(rows, job));
    }
    const text = job.request.text;
    const history = isRetryText(text) ? await this.history(job) : [];
    const referenced = [text, ...history.filter(item => item.role === 'user').map(item => item.text)].join('\n');
    const sourceIds = savedReference?.sourceIds ?? [];
    const scope = [job.project_id, job.id, job.lease_token];
    const { rows } = await this.pool.query<ImageRow>(
      `WITH active AS (
        SELECT position, EXISTS (SELECT 1 FROM web_revisions r WHERE r.project_id=$1 AND r.created_at<=t.created_at) AS has_revision
        FROM web_turns t WHERE project_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()
      ), recent AS (
        SELECT t.id,(row_number() OVER (ORDER BY t.position DESC)-1)::integer AS turn_offset
        FROM web_turns t CROSS JOIN active
        WHERE t.project_id=$1 AND t.position<=active.position AND (t.request->>'kind') IS DISTINCT FROM 'rebuild'
        ORDER BY t.position DESC LIMIT 25
      ), original AS (
        SELECT t.id FROM web_turns t CROSS JOIN active
        WHERE t.project_id=$1 AND t.position<=active.position
          AND EXISTS (SELECT 1 FROM web_attachments a WHERE a.turn_id=t.id)
        ORDER BY t.position LIMIT 1
      ), named AS (
        SELECT t.id FROM web_turns t CROSS JOIN active
        WHERE t.project_id=$1 AND t.position<=active.position
          AND EXISTS (SELECT 1 FROM web_attachments a WHERE a.turn_id=t.id AND strpos(lower($4),lower(a.name))>0)
        ORDER BY t.position DESC LIMIT 12
      ), candidates AS (
        SELECT id FROM recent UNION SELECT id FROM original UNION SELECT id FROM named
      )
      SELECT a.id,a.name,a.mime_type,a.turn_id,recent.turn_offset,a.position+1 AS image_number,active.has_revision,octet_length(a.bytes) AS byte_length
      FROM web_turns t JOIN web_attachments a ON a.turn_id=t.id
      LEFT JOIN recent ON recent.id=t.id CROSS JOIN active
      WHERE t.project_id=$1 AND t.position<=active.position
        AND (t.id IN (SELECT id FROM candidates) OR a.id=ANY($5::uuid[]))
      ORDER BY t.position DESC,a.position`,
      [...scope, referenced, sourceIds],
    );
    const catalogue = this.imageCatalogue(rows, job);
    const addressed = revisionReferenceImages({ text, history, images: catalogue });
    if (sourceIds.length) {
      const byId = new Map(catalogue.map(image => [image.attachmentId, image]));
      const originals = sourceIds.flatMap(id => byId.get(id) ?? []);
      if (originals.length !== sourceIds.length) throw new Error('Сохранённые исходники редакции недоступны.');
      const ids = new Set(sourceIds);
      return this.readImages(job, directory, [
        ...originals.map(image => ({ ...image, originalReference: true })),
        ...addressed.filter(image => !ids.has(image.attachmentId)).map(image => ({ ...image, originalReference: false })),
      ]);
    }
    // Keep the latest batch available during clarification before the first design exists.
    const selected = addressed.length || rows[0]?.has_revision ? addressed :
      catalogue.filter(image => image.sourceTurnId === catalogue[0]?.sourceTurnId);
    return this.readImages(job, directory, selected);
  }

  private async readImages(job: Job, directory: string, selected: Omit<ReviewAttachment, 'contentHash'>[]): Promise<ReviewAttachment[]> {
    if (!selected.length) return [];
    const scope = [job.project_id, job.id, job.lease_token];
    // Keep database buffers bounded even when the user attaches many large originals.
    const memoryBudget = 16 * 1024 * 1024;
    const spool = selected.reduce((sum, image) => sum + image.byteLength, 0) > memoryBudget;
    const images: ReviewAttachment[] = [];
    for (let start = 0; start < selected.length;) {
      let end = start + 1, size = selected[start].byteLength;
      while (end < selected.length && size + selected[end].byteLength <= memoryBudget) size += selected[end++].byteLength;
      const batch = selected.slice(start, end);
      const result = await this.pool.query<{ id: string; bytes: Buffer }>(
        `SELECT a.id,a.bytes FROM web_attachments a JOIN web_turns t ON t.id=a.turn_id
         JOIN web_turns active ON active.id=$2 AND active.project_id=t.project_id AND active.lease_token=$3 AND active.status='running'
           AND active.lease_until>clock_timestamp()
         WHERE t.project_id=$1 AND t.position<=active.position AND a.id=ANY($4::uuid[])`,
        [...scope, batch.map(image => image.attachmentId)],
      );
      const buffers = new Map(result.rows.map(row => [row.id, row.bytes]));
      for (const item of batch) {
        const bytes = buffers.get(item.attachmentId);
        if (!bytes) throw new Error('Не удалось загрузить исходное вложение.');
        const contentHash = digest(bytes);
        if (spool) {
          const path = join(directory, item.attachmentId);
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
          images.push({ ...item, contentHash, get data() { return readFileSync(path, 'base64'); } });
        } else images.push({ ...item, contentHash, data: bytes.toString('base64') });
      }
      start = end;
    }
    return images;
  }

  async finish(job: Job, result: Outcome): Promise<boolean> {
    return this.transaction(async (client) => {
      await client.query('SELECT id FROM web_projects WHERE id=$1 FOR UPDATE', [job.project_id]);
      const lease = await client.query(
        'SELECT id FROM web_turns WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() FOR UPDATE',
        [job.id, job.lease_token],
      );
      if (!lease.rowCount) return false;
      const command = job.request.kind === 'chat' ? job.request.dimensionReview : undefined;
      if (result.status === 'ready' && result.artifact && command && command.action !== 'confirm') {
        result = { status: 'clarify', text: 'Подтвердите согласованную версию размеров перед сборкой изделия.', execution: result.execution };
      }
      await client.query(
        `UPDATE web_model_receipts SET status='failed',finished_at=GREATEST(clock_timestamp(),started_at),error_code='PROVIDER_INTERRUPTED'
         WHERE turn_id=$1 AND status='running'`, [job.id],
      );
      if (result.status === 'clarify' && result.dimensionReview) {
        const { draft, sourceIds, brief } = result.dimensionReview;
        const ids = [...new Set(sourceIds)];
        if (ids.length) {
          const membership = await client.query<{ same: boolean }>(
            `SELECT count(*)=cardinality($3::uuid[]) AS same FROM web_attachments a
             JOIN web_turns t ON t.id=a.turn_id JOIN web_turns active ON active.id=$2 AND active.project_id=t.project_id
             WHERE t.project_id=$1 AND t.position<=active.position AND a.id=ANY($3::uuid[])`, [job.project_id, job.id, ids],
          );
          if (!membership.rows[0]?.same) throw new Error('Исходники согласования не принадлежат этому ходу.');
        }
        const continuing = command && command.action !== 'prepare';
        if (continuing) {
          const changed = await client.query(`UPDATE web_dimension_reviews SET state='superseded'
            WHERE project_id=$1 AND id=$2 AND version=$3 AND (
              ($4::boolean AND state='confirmed' AND decision_turn_id=$5) OR
              (NOT $4::boolean AND state IN ('pending','declined'))
            )`, [job.project_id, command.id, command.version, command.action === 'confirm', job.id]);
          if (!changed.rowCount) throw new Error('Предложение размеров уже изменилось.');
        }
        await client.query(`INSERT INTO web_dimension_reviews(id,version,project_id,turn_id,state,draft,brief,source_attachment_ids)
          VALUES ($1,$2,$3,$4,'pending',$5,$6,$7)`,
          [continuing ? command.id : randomUUID(), continuing ? command.version + 1 : 1, job.project_id, job.id, draft, brief, ids]);
      }
      if (result.status === 'ready' && result.artifact) {
        const { spec, scene, estimate, glb, b3d } = result.artifact;
        const written = await client.query<{ id: string }>(
          `INSERT INTO web_revisions (project_id,turn_id,number,spec,scene,estimate,glb,b3d,preview_version)
           VALUES ($1,$2,(SELECT COALESCE(MAX(number),0)+1 FROM web_revisions WHERE project_id=$1),$3,$4,$5,$6,$7,$8) RETURNING id`,
          [job.project_id, job.id, JSON.stringify(spec), JSON.stringify(scene), JSON.stringify(estimate), glb, b3d,PREVIEW_VERSION],
        );
        const id = written.rows[0].id;
        if (command?.action === 'confirm') {
          const linked = await client.query(`INSERT INTO web_revision_dimension_reviews(id,project_id,review_id,review_version)
            SELECT $2,d.project_id,d.id,d.version FROM web_dimension_reviews d
            WHERE d.project_id=$1 AND d.id=$3 AND d.version=$4 AND d.state='confirmed' AND d.decision_turn_id=$5`,
            [job.project_id, id, command.id, command.version, job.id]);
          if (!linked.rowCount) throw new Error('Подтверждённая версия размеров отсутствует.');
        } else if (job.request.kind === 'material' || job.request.kind === 'rebuild' || result.dimensionParentId) {
          const parent=job.request.kind==='material'||job.request.kind==='rebuild'?job.request.baseRevisionId:result.dimensionParentId;
          await client.query(`INSERT INTO web_revision_dimension_reviews(id,project_id,review_id,review_version)
            SELECT $2,p.project_id,p.review_id,p.review_version FROM web_revision_dimension_reviews p
            JOIN web_dimension_reviews d ON d.project_id=p.project_id AND d.id=p.review_id AND d.version=p.review_version
            WHERE p.project_id=$1 AND p.id=$3 AND ($4::boolean OR NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(d.draft->'groups') g WHERE g->>'id' NOT IN ('product','scale-reference')
            ))`, [job.project_id,id,parent,!result.dimensionParentId]);
        }
      }
      await client.query(
        `UPDATE web_turns SET status=$2,reply_text=$3,error=$4,completed_at=clock_timestamp(),
                              request=((CASE WHEN $5::text IS NULL THEN request - 'execution'
                                           ELSE jsonb_set(request,'{execution}',to_jsonb($5::text)) END)
                                          - 'failure' - 'pendingEdit' - 'pendingEditBase' - 'dimensionPrompt' - 'clarificationReference' - 'questions') || $6::jsonb ||
                                 CASE WHEN request->>'kind'='chat' AND NOT(request ? 'firstOutcome')
                                   AND coalesce((request->>'retryGeneration')::int,0)=0 THEN
                                   jsonb_build_object('firstOutcome',$7::text) ELSE '{}'::jsonb END,
                              lease_token=NULL,lease_until=NULL WHERE id=$1`,
        [job.id, result.status, result.status === 'failed' ? null : result.text, result.status === 'failed' ? result.error : null,
          job.request.kind === 'chat' && result.status !== 'failed' ? turnExecution(result.execution) ?? null : null,
          JSON.stringify(result.status === 'failed' ? {failure: result.failure} : result.status === 'clarify'
            ? {pendingEdit: result.pendingEdit, pendingEditBase: result.pendingEditBase, dimensionPrompt: result.dimensionPrompt,
                clarificationReference: result.clarificationReference, questions: result.questions}
            : result.artifact ? {caseworkSource:result.caseworkSource,compoundSource:result.compoundSource,
                referenceSourceIds:result.referenceSourceIds,artifactReview:result.artifactReview} : {}),
          result.status==='ready'?(result.artifact?'built':'answered'):result.status],
      );
      await client.query('UPDATE web_projects SET updated_at=clock_timestamp() WHERE id=$1', [job.project_id]);
      return true;
    });
  }

  private async ownedProject(client: PoolClient, ownerKey: string, projectId: string, lock = false) {
    const result = await client.query<ProjectRow>(
      `SELECT id,name,is_demo,updated_at FROM web_projects WHERE id=$1 AND owner_key=$2 ${lock ? 'FOR UPDATE' : ''}`,
      [projectId, ownerKey],
    );
    if (!result.rows[0]) throw new WebError(404, 'Проект не найден.');
    return result.rows[0];
  }

  private async checkReleaseGate(client: PoolClient, ownerKey: string, original?: {projectId:string;turnId:string;generation:number}) {
    const { rows } = await client.query<{ paused: boolean }>(
      'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
    );
    if (rows[0] && (!rows[0].paused || ownerKey === 'employee:acceptance')) return;
    if (rows[0]?.paused && original) {
      const verification=await permitsReleaseRetry(client,ownerKey,original);
      if(verification)return verification;
    }
    throw new WebError(503, 'Сайт обновляется. Повторите запрос через минуту.');
  }

  private async insertTurn(client: PoolClient, projectId: string, key: string, hash: string, request: WorkRequest, uploads: Upload[]) {
    const result = await client.query<TurnRow>(
      `INSERT INTO web_turns (project_id,request_key,request_hash,request)
       VALUES ($1,$2,$3,$4) RETURNING id,status,request_hash,NULL::uuid AS revision_id`,
      [projectId, key, hash, JSON.stringify(request)],
    );
    const turn = result.rows[0];
    for (const [position, upload] of uploads.entries()) {
      await client.query(
        'INSERT INTO web_attachments (turn_id,position,name,mime_type,bytes) VALUES ($1,$2,$3,$4,$5)',
          [turn.id, position, upload.name, upload.mimeType, await readFile(upload.path)],
      );
    }
    return turn;
  }

  private async transaction<T>(action: (client: PoolClient) => Promise<T>, begin = 'BEGIN'): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(begin);
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
