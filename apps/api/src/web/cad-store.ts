import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { WebError } from './types.js';
import type { Scene } from './types.js';

export const CAD_UPLOAD_LIMIT = 32 * 1024 * 1024;
const MAX_IMPORT_ATTEMPTS = 3;
const IMPORT_LEASE_SECONDS = 180;
const expiredImport = 'Импорт прервался несколько раз. Загрузите файл повторно.';
const staleRevision = 'Редакция проекта изменилась. Выберите актуальную и загрузите файл повторно.';

export type CadSourceFormat = 'b3d' | 'skp';
export type CadImportStatus = 'queued' | 'running' | 'ready' | 'failed';

export interface CadProjectSummary {
  id: string;
  kind: 'import';
  name: string;
  updatedAt: string;
  status: CadImportStatus;
}

export interface CadRevision {
  id: string;
  number: number;
  createdAt: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
}

export interface CadProject extends CadProjectSummary {
  error: string | null;
  revisions: CadRevision[];
}

export interface CadImportRequest {
  projectId?: string;
  baseRevisionId?: string;
  requestKey: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
  source: Buffer;
}

export interface CadImportJob {
  id: string;
  leaseToken: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
  source: Buffer;
}

export type CadImportOutcome = { scene: Scene; glb: Buffer } | { error: string };
export type CadAssetKind = 'scene' | 'glb' | 'source';
export interface CadRevisionAsset {
  data: Scene | Buffer;
  sourceName: string;
  sourceFormat: CadSourceFormat;
}

type ProjectRow = {
  id: string;
  name: string;
  updated_at: Date;
  status: CadImportStatus;
};
type ProjectDetailRow = ProjectRow & { error: string | null; revisions: CadRevision[] };
type Queryable = Pick<Pool, 'query'>;

const summaryColumns = `
  p.id, p.name, GREATEST(p.updated_at, COALESCE(latest.completed_at, latest.created_at)) AS updated_at,
  latest.status
`;
const latestJob = `
  FROM cad_projects p
  JOIN LATERAL (
    SELECT status, error, created_at, completed_at FROM cad_import_jobs
    WHERE project_id=p.id ORDER BY position DESC LIMIT 1
  ) latest ON true
`;

function summary(row: ProjectRow): CadProjectSummary {
  return { id: row.id, kind: 'import', name: row.name, updatedAt: row.updated_at.toISOString(), status: row.status };
}

function fingerprint(input: CadImportRequest) {
  const identity = [input.projectId ?? null, input.baseRevisionId ?? null, input.sourceName, input.sourceFormat];
  return createHash('sha256').update(JSON.stringify(identity)).update(input.source).digest('hex');
}

function safeError(value: string) {
  return value.replaceAll('\u0000', '').trim().slice(0, 1000) || 'Не удалось подготовить 3D-модель.';
}

export class CadStore {
  constructor(private readonly pool: Pool) {}

  async list(owner: string): Promise<CadProjectSummary[]> {
    const { rows } = await this.pool.query<ProjectRow>(`
      SELECT ${summaryColumns}
      ${latestJob}
      WHERE p.owner_key=$1 AND p.kind='import'
      ORDER BY updated_at DESC, p.id
    `, [owner]);
    return rows.map(summary);
  }

  async project(owner: string, projectId: string): Promise<CadProject> {
    return this.readProject(this.pool, owner, projectId);
  }

  async queueImport(owner: string, input: CadImportRequest): Promise<CadProject> {
    if (!/^[a-z0-9._:-]{1,128}$/i.test(input.requestKey))
      throw new WebError(400, 'Для загрузки требуется заголовок Idempotency-Key.');
    if (!input.sourceName.trim() || input.sourceName.length > 255 || /[\u0000-\u001f/\\]/u.test(input.sourceName))
      throw new WebError(400, 'Укажите имя CAD-файла.');
    if (input.sourceFormat !== 'b3d' && input.sourceFormat !== 'skp')
      throw new WebError(415, 'Выберите файл B3D или SKP.');
    if (!input.source.length) throw new WebError(400, 'Выберите непустой CAD-файл.');
    if (input.source.length > CAD_UPLOAD_LIMIT) throw new WebError(413, 'Размер CAD-файла превышает 32 МиБ.');
    if (!input.projectId && input.baseRevisionId)
      throw new WebError(400, 'Укажите проект для замены модели.');

    const requestHash = fingerprint(input);
    return this.transaction(async client => {
      // Первый импорт создаёт проект. Сериализация повтора по ключу владельца защищает от двойного создания.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['cad-import', owner, input.requestKey])]);
      const { rows: previous } = await client.query<{ project_id: string; request_hash: string }>(
        'SELECT project_id, request_hash FROM cad_import_jobs WHERE owner_key=$1 AND request_key=$2',
        [owner, input.requestKey],
      );
      if (previous[0]) {
        if (previous[0].request_hash !== requestHash)
          throw new WebError(409, 'Ключ повтора уже использован для другой загрузки.');
        return this.readProject(client, owner, previous[0].project_id);
      }

      const { rows: gate } = await client.query<{ paused: boolean }>(
        'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
      );
      if (!gate[0] || gate[0].paused) throw new WebError(503, 'Сайт обновляется. Повторите загрузку через минуту.');

      const projectId = input.projectId
        ? await this.lockProjectForImport(client, owner, input.projectId, input.baseRevisionId)
        : await this.createProject(client, owner, input.sourceName);
      await client.query(`
        INSERT INTO cad_import_jobs
          (project_id, owner_key, base_revision_id, request_key, request_hash, source_name, source_format, source)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `, [projectId, owner, input.baseRevisionId ?? null, input.requestKey, requestHash, input.sourceName, input.sourceFormat, input.source]);
      await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return this.readProject(client, owner, projectId);
    });
  }

  async claimImport(): Promise<CadImportJob | null> {
    const { rows } = await this.pool.query<{
      id: string; lease_token: string; source_name: string; source_format: CadSourceFormat; source: Buffer;
    }>(`
      WITH exhausted AS (
        SELECT id FROM cad_import_jobs
        WHERE status='running' AND lease_until<=clock_timestamp() AND attempts >= $1
        FOR UPDATE SKIP LOCKED
      ), expired AS (
        UPDATE cad_import_jobs j
        SET status='failed', error=$4, source=NULL, completed_at=clock_timestamp(), lease_token=NULL, lease_until=NULL
        FROM exhausted WHERE exhausted.id=j.id
      ), next_job AS (
        SELECT id FROM cad_import_jobs
        WHERE attempts < $1 AND (status='queued' OR (status='running' AND lease_until<=clock_timestamp()))
        ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE cad_import_jobs j
      SET status='running', attempts=attempts+1, lease_token=$2,
          lease_until=clock_timestamp()+make_interval(secs => $3)
      FROM next_job WHERE next_job.id=j.id
      RETURNING j.id, j.lease_token, j.source_name, j.source_format, j.source
    `, [MAX_IMPORT_ATTEMPTS, randomUUID(), IMPORT_LEASE_SECONDS, expiredImport]);
    const row = rows[0];
    return row ? {
      id: row.id, leaseToken: row.lease_token, sourceName: row.source_name, sourceFormat: row.source_format, source: row.source,
    } : null;
  }

  async finishImport(job: CadImportJob, result: CadImportOutcome): Promise<boolean> {
    return this.transaction(async client => {
      // Запись редакций сериализуется блокировкой проекта, как при добавлении импорта.
      const { rows: projects } = await client.query<{ id: string }>(`
        SELECT p.id FROM cad_projects p JOIN cad_import_jobs j ON j.project_id=p.id
        WHERE j.id=$1 AND j.status='running' AND j.lease_token=$2 FOR UPDATE OF p
      `, [job.id, job.leaseToken]);
      if (!projects[0]) return false;
      const projectId = projects[0].id;
      const { rows: jobs } = await client.query<{ base_revision_id: string | null }>(`
        SELECT base_revision_id FROM cad_import_jobs
        WHERE id=$1 AND project_id=$2 AND status='running' AND lease_token=$3 AND lease_until>clock_timestamp()
        FOR UPDATE
      `, [job.id, projectId, job.leaseToken]);
      if (!jobs[0]) return false;

      let error: string | null = null;
      if ('error' in result) {
        error = safeError(result.error);
      } else {
        const head = await this.latestRevision(client, projectId);
        if ((head?.id ?? null) !== jobs[0].base_revision_id) {
          error = staleRevision;
        } else {
          await client.query(`
            INSERT INTO cad_revisions (project_id, import_job_id, number, scene, glb)
            VALUES ($1,$2,$3,$4,$5)
          `, [projectId, job.id, (head?.number ?? 0) + 1, JSON.stringify(result.scene), result.glb]);
        }
      }
      await client.query(`
        UPDATE cad_import_jobs
        SET status=$2, error=$3, source=CASE WHEN $3::text IS NULL THEN source ELSE NULL END,
            completed_at=clock_timestamp(), lease_token=NULL, lease_until=NULL
        WHERE id=$1
      `, [job.id, error === null ? 'ready' : 'failed', error]);
      await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return true;
    });
  }

  async revisionAsset(owner: string, projectId: string, revisionId: string, kind: CadAssetKind): Promise<CadRevisionAsset> {
    const column = kind === 'scene' ? 'r.scene' : kind === 'glb' ? 'r.glb' : kind === 'source' ? 'j.source' : null;
    if (!column) throw new WebError(404, 'Файл редакции не найден.');
    const { rows } = await this.pool.query<CadRevisionAsset>(`
      SELECT ${column} AS data, j.source_name AS "sourceName", j.source_format AS "sourceFormat"
      FROM cad_revisions r
      JOIN cad_import_jobs j ON j.id=r.import_job_id AND j.project_id=r.project_id AND j.status='ready'
      JOIN cad_projects p ON p.id=r.project_id AND p.kind='import'
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
    `, [owner, projectId, revisionId]);
    if (!rows[0]) throw new WebError(404, 'Файл редакции не найден.');
    return rows[0];
  }

  private async readProject(db: Queryable, owner: string, projectId: string): Promise<CadProject> {
    const { rows } = await db.query<ProjectDetailRow>(`
      SELECT ${summaryColumns}, latest.error,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', r.id, 'number', r.number, 'createdAt', r.created_at,
            'sourceName', j.source_name, 'sourceFormat', j.source_format
          ) ORDER BY r.number DESC)
          FROM cad_revisions r
          JOIN cad_import_jobs j ON j.id=r.import_job_id AND j.project_id=r.project_id
          WHERE r.project_id=p.id
        ), '[]'::jsonb) AS revisions
      ${latestJob}
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='import'
    `, [owner, projectId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return {
      ...summary(row), error: row.error,
      revisions: row.revisions.map(revision => ({ ...revision, createdAt: new Date(revision.createdAt).toISOString() })),
    };
  }

  private async createProject(client: PoolClient, owner: string, sourceName: string): Promise<string> {
    const name = sourceName.replace(/\.(?:b3d|skp)$/iu, '').trim() || 'Модель';
    const { rows } = await client.query<{ id: string }>(
      'INSERT INTO cad_projects (owner_key,name) VALUES ($1,$2) RETURNING id', [owner, name],
    );
    return rows[0].id;
  }

  private async lockProjectForImport(client: PoolClient, owner: string, projectId: string, baseRevisionId?: string) {
    const project = await client.query(
      "SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='import' FOR UPDATE", [owner, projectId],
    );
    if (!project.rowCount) throw new WebError(404, 'Проект не найден.');
    const head = await this.latestRevision(client, projectId);
    if (head?.id !== baseRevisionId) throw new WebError(409, staleRevision);
    const active = await client.query(
      "SELECT 1 FROM cad_import_jobs WHERE project_id=$1 AND status IN ('queued','running')", [projectId],
    );
    if (active.rowCount) throw new WebError(409, 'Модель уже обрабатывается.');
    return projectId;
  }

  private async latestRevision(client: PoolClient, projectId: string) {
    const { rows } = await client.query<{ id: string; number: number }>(
      'SELECT id, number FROM cad_revisions WHERE project_id=$1 ORDER BY number DESC LIMIT 1', [projectId],
    );
    return rows[0];
  }

  private async transaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
