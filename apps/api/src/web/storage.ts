import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { isRetryText, listTextureAssets, makeGlb, previewScene, PREVIEW_VERSION, revisionReferenceImages } from '@bazis/web-model';
import type { ProviderCallReceipt, WebTurnExecution } from '@bazis/web-model';
import type { ActivityTurn } from './activity.js';
import { LEGACY_GLM_MODEL, WebError } from './types.js';
import type { Estimate, History, Job, Outcome, ReferenceMode, Scene, Upload, WebModelChoice, WebSpec, WorkRequest } from './types.js';

const DEMO_KEY = 'initial-demo';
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
}

interface RevisionRow {
  id: string;
  number: number;
  scene: Scene;
  spec: WebSpec;
  estimate: Estimate;
  created_at: Date;
}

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
  duration_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  reasoning_tokens: number | null;
  cached_tokens: number | null;
};

const receiptColumns = 'c.id,c.provider_id,c.model_id,c.stage,c.status,c.started_at,c.finished_at,c.validation,c.error_code,' +
  'c.operation,c.duration_ms,c.prompt_tokens,c.completion_tokens,c.reasoning_tokens,c.cached_tokens';

function turnExecution(value: unknown): WebTurnExecution | undefined {
  return value === 'local-parameters' || value === 'fast-casework' ? value : undefined;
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

export interface Session {
  owner_key: string;
  invite_hash: string | null;
  expires_at?: Date;
}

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

export class WebStore {
  constructor(private readonly pool: Pool) {}

  async createSession(hash: string, session: Session, maxAge: number, replaceHash?: string): Promise<void> {
    await this.transaction(async (client) => {
      await client.query('DELETE FROM web_sessions WHERE expires_at <= now() OR token_hash=$1', [replaceHash ?? null]);
      await client.query(
        `INSERT INTO web_sessions (token_hash, owner_key, invite_hash, expires_at)
         VALUES ($1,$2,$3,now()+$4*interval '1 second')`,
        [hash, session.owner_key, session.invite_hash, maxAge],
      );
    });
  }

  async session(hash: string): Promise<Session | null> {
    const result = await this.pool.query<Session>(
      'SELECT owner_key,invite_hash,expires_at FROM web_sessions WHERE token_hash=$1 AND expires_at>now()',
      [hash],
    );
    return result.rows[0] ?? null;
  }

  async deleteSession(hash: string): Promise<void> {
    await this.pool.query('DELETE FROM web_sessions WHERE token_hash=$1', [hash]);
  }

  async pruneExpiredSessions(): Promise<void> {
    await this.transaction(async (client) => {
      await client.query(
        `DELETE FROM web_projects p WHERE p.is_demo AND p.owner_key ~ $1 AND NOT EXISTS
           (SELECT 1 FROM web_sessions s
            WHERE s.owner_key=p.owner_key AND s.invite_hash IS NULL AND s.expires_at>now())`,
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
                t.request->>'execution' AS execution,
                r.id AS revision_id,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',a.name) ORDER BY a.position)
                          FROM web_attachments a WHERE a.turn_id=t.id),'[]'::jsonb) AS images
         FROM web_turns t LEFT JOIN web_revisions r ON r.turn_id=t.id
         WHERE t.project_id=$1 ORDER BY t.position`,
        [projectId],
      );
      const result = await client.query<RevisionRow>(
        'SELECT id,number,spec,scene,estimate,created_at FROM web_revisions WHERE project_id=$1 ORDER BY number DESC',
        [projectId],
      );
      const projectUrl = `/api/web/projects/${projectId}`;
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
          }),
          ...context, ...model,
        };
        if (turn.reply_text === null) return [user];
        return [user, {
          id: `${turn.id}-reply`, role: 'assistant', text: turn.reply_text,
          createdAt: turn.completed_at, revisionId: turn.revision_id ?? undefined,
          ...context, ...model, ...(execution && { execution }),
        }];
      });
      const revisions = result.rows.map((revision) => {
        const url = `${projectUrl}/revisions/${revision.id}`;
        return {
          id: revision.id, number: revision.number, createdAt: revision.created_at,
          scene: previewScene(revision.scene,revision.spec), estimate: revision.estimate, sceneUrl: `${url}/scene`, estimateUrl: `${url}/estimate`,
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
      return {
        ...projectSummary({ ...row, pending: status === 'pending' }), messages, revisions, activeRevisionId: revisions[0]?.id,
        status: status === 'failed' ? 'error' : status,
        ...(latest && status === 'pending' ? { activeTurnId: latest.id, activeTurnStartedAt: latest.started_at.toISOString() } : {}),
        ...(latest?.status === 'failed' && latest.kind === 'chat' && !latest.revision_id
          ? { retry: { turnId: latest.id, generation: latest.retry_generation } } : {}),
        error: publicTurnError(latest?.error),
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

  async enqueue(
    ownerKey: string, projectId: string, key: string, request: WorkRequest, uploads: Upload[] = [],
    selected?: WebModelChoice | null,
  ) {
    const hash = requestHash(request, uploads);
    return this.transaction(async (client) => {
      await this.checkReleaseGate(client, ownerKey);
      await this.ownedProject(client, ownerKey, projectId, true);
      const existing = await client.query<TurnRow>(
        `SELECT t.id,t.status,t.request_hash,r.id AS revision_id
         FROM web_turns t LEFT JOIN web_revisions r ON r.turn_id=t.id
         WHERE t.project_id=$1 AND t.request_key=$2`,
        [projectId, key],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].request_hash !== hash) {
          throw new WebError(409, 'Ключ повтора уже использован с другими данными.');
        }
        return turnResult(existing.rows[0]);
      }
      const active = await client.query(
        "SELECT 1 FROM web_turns WHERE project_id=$1 AND status IN ('queued','running')",
        [projectId],
      );
      if (active.rowCount) throw new WebError(409, 'Проект уже обрабатывается.');
      if (request.kind === 'chat') {
        if (selected === undefined) throw new WebError(503, 'Каталог моделей временно недоступен. Повторите отправку.');
        if (!selected || selected.id !== request.modelId) throw new WebError(400, 'Выберите модель из каталога.');
        if (!selected.available) throw new WebError(422, selected.reason || 'Выбранная модель сейчас недоступна.');
        if (request.referenceMode === 'text-only' && uploads.length) {
          throw new WebError(422, 'Уберите новые фото из сообщения или выберите модель с фото и режим «С референсами».');
        }
        if (!selected.vision && request.referenceMode !== 'text-only') {
          const prior = uploads.length ? null : await client.query(
            `SELECT 1 FROM web_attachments a JOIN web_turns t ON t.id=a.turn_id
             WHERE t.project_id=$1 LIMIT 1`,
            [projectId],
          );
          if (uploads.length || prior?.rowCount) {
            throw new WebError(422, `Модель «${selected.name}» не принимает фото. Выберите модель с поддержкой фото или режим «Только текст» без новых вложений.`);
          }
        }
        request = { ...request, modelName: selected.name };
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
      const turn = await this.insertTurn(client, projectId, key, hash, request, uploads);
      await client.query('UPDATE web_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return turnResult(turn);
    });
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
      await this.checkReleaseGate(client, ownerKey);
      await this.ownedProject(client, ownerKey, projectId, true);
      const target = await client.query<TurnRow & { kind: WorkRequest['kind']; retry_generation: number }>(
        `SELECT t.id,t.status,t.request_hash,r.id AS revision_id,t.request->>'kind' AS kind,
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

      await client.query(
        `UPDATE web_turns SET status='queued', attempts=0, reply_text=NULL, error=NULL, completed_at=NULL,
                request=(request - 'execution') || jsonb_build_object('retryStartedAt',clock_timestamp(),'retryGeneration',$2::integer)
         WHERE id=$1`,
        [turnId, generation + 1],
      );
      await client.query('UPDATE web_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return turnResult({ ...row, status: 'queued' });
    });
  }

  async artifact(ownerKey: string, projectId: string, revisionId: string, kind: ArtifactKind) {
    const [field, contentType] = artifactFields[kind];
    const glb=kind==='glb';
    const selection=glb?'CASE WHEN r.preview_version=$4 THEN r.glb ELSE cache.glb END':'r.'+field;
    const result = await this.pool.query<ProjectRow & {
      number: number; spec?: WebSpec; scene?: Scene; archived_glb?: Buffer; content: Buffer | Scene | Estimate;
    }>(
      `SELECT p.name,r.number,${selection} AS content
         ${glb?',CASE WHEN r.preview_version<>$4 AND cache.glb IS NULL THEN r.scene END AS scene':''}
         ${glb?',CASE WHEN r.preview_version<>$4 AND cache.glb IS NULL THEN r.glb END AS archived_glb':''}
         ${kind==='scene'?',r.spec':''}
       FROM web_revisions r JOIN web_projects p ON p.id=r.project_id
       ${glb?'LEFT JOIN web_derived_previews cache ON cache.revision_id=r.id AND cache.version=$4':''}
       WHERE r.id=$1 AND p.id=$2 AND p.owner_key=$3`,glb?[revisionId, projectId, ownerKey,PREVIEW_VERSION]:[revisionId, projectId, ownerKey],
    );
    const row = result.rows[0];
    if (!row) throw new WebError(404, 'Редакция не найдена.');
    if (glb && row.scene) {
      const external = row.scene.materials.flatMap(({ texture }) =>
        texture?.image.startsWith('texture-') ? [texture.image] : []);
      const available = external.length ? new Set(listTextureAssets().map(({ id }) => id)) : undefined;
      if (available && external.some((id) => !available.has(id))) {
        row.content = row.archived_glb!;
      } else {
        row.content = makeGlb(row.scene);
        await this.pool.query(
          'INSERT INTO web_derived_previews(revision_id,version,glb) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [revisionId, PREVIEW_VERSION, row.content],
        );
      }
    }
    if(kind==='scene'&&row.spec)row.content=previewScene(row.content as Scene,row.spec);
    return { contentType, data: row.content, name: artifactName(row, row.number, kind), number: row.number };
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

  async claim(): Promise<Job | null> {
    const result = await this.pool.query<Job>(
      `WITH claimed AS (UPDATE web_turns t
       SET status='running', attempts=attempts+1, lease_token=$1, lease_until=now()+interval '180 seconds'
       WHERE t.id=(SELECT id FROM web_turns
                   WHERE status='queued' OR (status='running' AND lease_until<=now())
                   ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING t.id,t.project_id,t.request,t.lease_token,t.lease_until,
                 COALESCE((t.request->>'retryStartedAt')::timestamptz,t.created_at) AS created_at,t.attempts
      ), interrupted AS (
        UPDATE web_model_receipts c SET status='failed',finished_at=GREATEST(clock_timestamp(),c.started_at),error_code='PROVIDER_INTERRUPTED'
        FROM claimed WHERE c.turn_id=claimed.id AND c.status='running'
      ) SELECT * FROM claimed`,
      [randomUUID()],
    );
    return result.rows[0] ?? null;
  }

  async writeProviderReceipt(job: Job, receipt: ProviderCallReceipt): Promise<void> {
    const active = `WITH active AS (
      SELECT id FROM web_turns WHERE id=$1 AND project_id=$2 AND lease_token=$3 AND status='running'
        AND lease_until>clock_timestamp() FOR UPDATE
    )`;
    const scope = [job.id, job.project_id, job.lease_token, receipt.id];
    const result = receipt.status === 'running'
      ? await this.pool.query(`${active}
        INSERT INTO web_model_receipts (id,turn_id,provider_id,model_id,stage,status,started_at)
        SELECT $4,id,$5,$6,$7,'running',$8 FROM active`,
      [...scope, receipt.providerId, receipt.modelId, receipt.stage ?? null, receipt.startedAt])
      : await this.pool.query(`${active}
        UPDATE web_model_receipts c SET status=$5,finished_at=$6,validation=$7,error_code=$8,operation=$9,
          duration_ms=$10,prompt_tokens=$11,completion_tokens=$12,reasoning_tokens=$13,cached_tokens=$14
        FROM active WHERE c.id=$4 AND c.turn_id=active.id AND c.status='running'`,
      [...scope, receipt.status, receipt.finishedAt, receipt.validation ?? null, receipt.errorCode ?? null,
        receipt.operation ?? null, receipt.durationMs ?? null, receipt.usage?.promptTokens ?? null,
        receipt.usage?.completionTokens ?? null, receipt.usage?.reasoningTokens ?? null, receipt.usage?.cachedTokens ?? null]);
    if (result.rowCount !== 1) throw new Error('The turn no longer owns the provider receipt.');
  }

  async providerReceipt(owner: string, projectId: string, turnId: string) {
    const result = await this.pool.query<ReceiptRow & { turn_status: Status; turn_execution: string | null }>(
      `SELECT t.status AS turn_status,t.request->>'execution' AS turn_execution,${receiptColumns}
       FROM web_projects p JOIN web_turns t ON t.project_id=p.id
       LEFT JOIN web_model_receipts c ON c.turn_id=t.id
       WHERE p.owner_key=$1 AND p.id=$2 AND t.id=$3 ORDER BY c.started_at,c.id`,
      [owner, projectId, turnId],
    );
    const first = result.rows[0];
    if (!first) return null;
    const execution = turnExecution(first.turn_execution);
    return { turnId, status: first.turn_status, calls: result.rows.filter(row => row.id).map(receiptDto), ...(execution && { execution }) };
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

  async currentSpec(job: Job): Promise<WebSpec | null> {
    const result = await this.pool.query<{ spec: WebSpec }>(
      `SELECT r.spec FROM web_turns t JOIN web_revisions r ON r.project_id=t.project_id AND r.created_at<=t.created_at
       WHERE t.project_id=$1 AND t.id=$2 ORDER BY r.number DESC LIMIT 1`,
      [job.project_id, job.id],
    );
    return result.rows[0]?.spec ?? null;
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
    const result = await this.pool.query<{ text: string; reply_text: string | null }>(
      `SELECT t.request->>'text' AS text,CASE WHEN t.completed_at<=active.created_at THEN t.reply_text END AS reply_text
       FROM web_turns t JOIN web_turns active ON active.project_id=t.project_id AND active.id=$2
       WHERE t.project_id=$1 AND t.position<active.position AND (t.request->>'kind') IS DISTINCT FROM 'rebuild'
       ORDER BY t.position DESC LIMIT 24`,
      [job.project_id, job.id],
    );
    return result.rows.reverse().flatMap(({ text, reply_text }): History => {
      const user = { role: 'user' as const, text };
      return reply_text === null ? [user] : [user, { role: 'assistant', text: reply_text }];
    });
  }

  async images(job: Job, directory: string) {
    const text = job.request.text;
    const history = isRetryText(text) ? await this.history(job) : [];
    const referenced = [text, ...history.filter(item => item.role === 'user').map(item => item.text)].join('\n');
    const scope = [job.project_id, job.id, job.lease_token];
    const { rows } = await this.pool.query<{
      id: string; name: string; mime_type: Upload['mimeType']; turn_id: string;
      turn_offset: number | null; image_number: number; has_revision: boolean; byte_length: number;
    }>(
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
      FROM candidates c JOIN web_turns t ON t.id=c.id JOIN web_attachments a ON a.turn_id=c.id
      LEFT JOIN recent ON recent.id=c.id CROSS JOIN active
      ORDER BY t.position DESC,a.position`,
      [...scope, referenced],
    );
    const catalogue = rows.map(row => ({ name: row.name, mimeType: row.mime_type,
      source: row.turn_id === job.id ? 'current' as const : 'project' as const,
      sourceTurnId: row.turn_id, sourceTurnOffset: row.turn_offset ?? undefined,
      sourceImageNumber: row.image_number, data: row.id, byteLength: row.byte_length }));
    const addressed = revisionReferenceImages({ text, history, images: catalogue });
    // Keep the latest batch available during clarification before the first design exists.
    const selected = addressed.length || rows[0]?.has_revision ? addressed :
      catalogue.filter(image => image.sourceTurnId === catalogue[0]?.sourceTurnId);
    if (!selected.length) return [];
    // Keep database buffers bounded even when the user attaches many large originals.
    const memoryBudget = 16 * 1024 * 1024;
    const spool = selected.reduce((sum, image) => sum + image.byteLength, 0) > memoryBudget;
    const images = [];
    for (let start = 0; start < selected.length;) {
      let end = start + 1, size = selected[start].byteLength;
      while (end < selected.length && size + selected[end].byteLength <= memoryBudget) size += selected[end++].byteLength;
      const batch = selected.slice(start, end);
      const result = await this.pool.query<{ id: string; bytes: Buffer }>(
        `SELECT a.id,a.bytes FROM web_attachments a JOIN web_turns t ON t.id=a.turn_id
         JOIN web_turns active ON active.id=$2 AND active.project_id=t.project_id AND active.lease_token=$3 AND active.status='running'
           AND active.lease_until>clock_timestamp()
         WHERE t.project_id=$1 AND t.position<=active.position AND a.id=ANY($4::uuid[])`,
        [...scope, batch.map(image => image.data)],
      );
      const buffers = new Map(result.rows.map(row => [row.id, row.bytes]));
      for (const item of batch) {
        const bytes = buffers.get(item.data);
        if (!bytes) throw new Error('Не удалось загрузить исходное вложение.');
        const contentHash = digest(bytes);
        if (spool) {
          const path = join(directory, item.data);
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
      await client.query(
        `UPDATE web_model_receipts SET status='failed',finished_at=GREATEST(clock_timestamp(),started_at),error_code='PROVIDER_INTERRUPTED'
         WHERE turn_id=$1 AND status='running'`, [job.id],
      );
      if (result.status === 'ready' && result.artifact) {
        const { spec, scene, estimate, glb, b3d } = result.artifact;
        await client.query(
          `INSERT INTO web_revisions (project_id,turn_id,number,spec,scene,estimate,glb,b3d,preview_version)
           VALUES ($1,$2,(SELECT COALESCE(MAX(number),0)+1 FROM web_revisions WHERE project_id=$1),$3,$4,$5,$6,$7,$8)`,
          [job.project_id, job.id, JSON.stringify(spec), JSON.stringify(scene), JSON.stringify(estimate), glb, b3d,PREVIEW_VERSION],
        );
      }
      await client.query(
        `UPDATE web_turns SET status=$2,reply_text=$3,error=$4,completed_at=clock_timestamp(),
                              request=CASE WHEN $5::text IS NULL THEN request - 'execution'
                                           ELSE jsonb_set(request,'{execution}',to_jsonb($5::text)) END,
                              lease_token=NULL,lease_until=NULL WHERE id=$1`,
        [job.id, result.status, result.status === 'failed' ? null : result.text, result.status === 'failed' ? result.error : null,
          job.request.kind === 'chat' && result.status !== 'failed' ? turnExecution(result.execution) ?? null : null],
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

  private async checkReleaseGate(client: PoolClient, ownerKey: string) {
    const { rows } = await client.query<{ paused: boolean }>(
      'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
    );
    if (!rows[0] || (rows[0].paused && ownerKey !== 'employee:acceptance'))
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
