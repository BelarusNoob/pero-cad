import { canonicalHash } from '@bazis/contracts';
import type { Pool, PoolClient } from 'pg';
import type { PlannerSnapshot } from '../../../../packages/web-model/src/planner-room.js';
import { WebError } from './types.js';
import type { Scene } from './types.js';

const maxB3dBytes = 32 * 1024 * 1024;
const b3dSignature = Buffer.from('BZ85');

export interface PlannerSummary {
  id: string;
  kind: 'planner';
  name: string;
  updatedAt: string;
}

export interface PlannerRevision {
  id: string;
  number: number;
  createdAt: string;
  snapshot: PlannerSnapshot;
}

export interface PlannerProject extends PlannerSummary {
  revision: PlannerRevision;
}

export interface PlannerExportSource {
  name: string;
  number: number;
  scene: Scene;
  b3d: Buffer | null;
}

interface PlannerProjection {
  snapshot: PlannerSnapshot;
  scene: Scene;
  glb: Buffer;
  requestKey: string;
}

export interface PlannerCreateRequest extends PlannerProjection {
  name: string;
}

export interface PlannerReviseRequest extends PlannerProjection {
  baseRevisionId: string;
}

type SummaryRow = { id: string; name: string; updated_at: Date };
type ProjectRow = SummaryRow & {
  revision_id: string;
  number: number;
  revision_created_at: Date;
  planner_snapshot: PlannerSnapshot;
};
type RevisionData = {
  scene: Scene;
  glb: Buffer;
  planner_snapshot: PlannerSnapshot;
  planner_b3d: Buffer | null;
};

function summary(row: SummaryRow): PlannerSummary {
  return { id: row.id, kind: 'planner', name: row.name, updatedAt: row.updated_at.toISOString() };
}

export class CadPlannerStore {
  constructor(private readonly pool: Pool) {}

  async list(owner: string): Promise<PlannerSummary[]> {
    const { rows } = await this.pool.query<SummaryRow>(`
      SELECT id, name, updated_at FROM cad_projects
      WHERE owner_key=$1 AND kind='planner' ORDER BY updated_at DESC, id
    `, [owner]);
    return rows.map(summary);
  }

  async project(owner: string, projectId: string): Promise<PlannerProject> {
    return this.readProject(this.pool, owner, projectId);
  }

  async revisionSnapshot(owner: string, projectId: string, revisionId: string): Promise<PlannerSnapshot> {
    const snapshot = await this.revisionData(owner, projectId, revisionId, 'planner_snapshot');
    if (!snapshot) throw new WebError(404, 'Редакция не найдена.');
    return snapshot;
  }

  async revisionExportSource(owner: string, projectId: string, revisionId: string): Promise<PlannerExportSource> {
    const { rows } = await this.pool.query<PlannerExportSource>(`
      SELECT p.name, r.number, r.scene, r.planner_b3d AS b3d FROM cad_revisions r
      JOIN cad_projects p ON p.id=r.project_id AND p.kind='planner'
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3 AND r.kind='planner'
    `, [owner, projectId, revisionId]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return rows[0];
  }

  async saveRevisionB3d(owner: string, projectId: string, revisionId: string, b3d: Buffer): Promise<Buffer> {
    const cached = await this.revisionData(owner, projectId, revisionId, 'planner_b3d');
    if (cached === undefined) throw new WebError(404, 'Редакция не найдена.');
    if (cached !== null) return cached;
    if (b3d.length <= b3dSignature.length || b3d.length > maxB3dBytes ||
        !b3d.subarray(0, b3dSignature.length).equals(b3dSignature)) {
      throw new WebError(422, 'Файл B3D не прошёл проверку.');
    }

    // Успешная выгрузка становится артефактом редакции только один раз.
    const { rows } = await this.pool.query<{ b3d: Buffer }>(`
      UPDATE cad_revisions r SET planner_b3d=$4
      FROM cad_projects p
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND r.project_id=p.id
        AND r.id=$3 AND r.kind='planner' AND r.planner_b3d IS NULL
      RETURNING r.planner_b3d AS b3d
    `, [owner, projectId, revisionId, b3d]);
    if (rows[0]) return rows[0].b3d;
    const stored = await this.revisionData(owner, projectId, revisionId, 'planner_b3d');
    if (!stored) throw new WebError(404, 'Редакция не найдена.');
    return stored;
  }

  async create(owner: string, input: PlannerCreateRequest): Promise<PlannerProject> {
    const identity = { operation: 'create', name: input.name, snapshot: input.snapshot };
    return this.write(owner, input.requestKey, identity, async client => {
      const { rows } = await client.query<{ id: string }>(`
        INSERT INTO cad_projects (owner_key, kind, name) VALUES ($1,'planner',$2) RETURNING id
      `, [owner, input.name]);
      const projectId = rows[0].id;
      await this.appendRevision(client, projectId, 1, input);
      return projectId;
    });
  }

  async revise(owner: string, projectId: string, input: PlannerReviseRequest): Promise<PlannerProject> {
    const identity = { operation: 'revise', projectId, baseRevisionId: input.baseRevisionId, snapshot: input.snapshot };
    return this.write(owner, input.requestKey, identity, async client => {
      const locked = await client.query(`
        SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='planner' FOR UPDATE
      `, [owner, projectId]);
      if (!locked.rowCount) throw new WebError(404, 'Проект не найден.');
      const { revision } = await this.readProject(client, owner, projectId);
      if (revision.id !== input.baseRevisionId) {
        throw new WebError(409, 'Редакция проекта изменилась. Откройте актуальную перед сохранением.');
      }
      await this.appendRevision(client, projectId, revision.number + 1, input);
      return projectId;
    });
  }

  async revisionAsset(owner: string, projectId: string, revisionId: string, kind: 'scene' | 'glb'): Promise<Scene | Buffer> {
    if (kind !== 'scene' && kind !== 'glb') throw new WebError(404, 'Файл редакции не найден.');
    const data = await this.revisionData(owner, projectId, revisionId, kind);
    if (!data) throw new WebError(404, 'Файл редакции не найден.');
    return data;
  }

  private async revisionData<K extends keyof RevisionData>(owner: string, projectId: string, revisionId: string, column: K) {
    const { rows } = await this.pool.query<{ data: RevisionData[K] }>(`
      SELECT r.${column} AS data FROM cad_revisions r
      JOIN cad_projects p ON p.id=r.project_id AND p.kind='planner'
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3 AND r.kind='planner'
    `, [owner, projectId, revisionId]);
    return rows[0]?.data;
  }

  private async readProject(db: Pick<Pool, 'query'>, owner: string, projectId: string): Promise<PlannerProject> {
    const { rows } = await db.query<ProjectRow>(`
      SELECT p.id, p.name, p.updated_at, r.id AS revision_id, r.number,
             r.created_at AS revision_created_at, r.planner_snapshot
      FROM cad_projects p
      JOIN LATERAL (
        SELECT id, number, created_at, planner_snapshot FROM cad_revisions
        WHERE project_id=p.id AND kind='planner' ORDER BY number DESC LIMIT 1
      ) r ON true
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner'
    `, [owner, projectId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return {
      ...summary(row),
      revision: {
        id: row.revision_id, number: row.number, createdAt: row.revision_created_at.toISOString(), snapshot: row.planner_snapshot,
      },
    };
  }

  private async appendRevision(client: PoolClient, projectId: string, number: number, input: PlannerProjection) {
    await client.query(`
      INSERT INTO cad_revisions (project_id, kind, number, planner_snapshot, scene, glb)
      VALUES ($1,'planner',$2,$3,$4,$5)
    `, [projectId, number, JSON.stringify(input.snapshot), JSON.stringify(input.scene), input.glb]);
    await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
  }

  private async write(owner: string, key: string, input: object, save: (client: PoolClient) => Promise<string>): Promise<PlannerProject> {
    if (!/^[a-z0-9._:-]{1,128}$/iu.test(key)) throw new WebError(400, 'Для сохранения требуется заголовок Idempotency-Key.');
    const hash = canonicalHash(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['cad-planner', owner, key])]);
      const { rows } = await client.query<{ project_id: string; request_hash: string }>(`
        SELECT project_id, request_hash FROM cad_planner_requests WHERE owner_key=$1 AND request_key=$2
      `, [owner, key]);
      const prior = rows[0];
      let projectId: string;
      if (prior) {
        if (prior.request_hash !== hash) throw new WebError(409, 'Ключ повтора уже использован для другого сохранения.');
        projectId = prior.project_id;
      } else {
        const { rows: gate } = await client.query<{ paused: boolean }>(
          'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
        );
        if (!gate[0] || gate[0].paused) throw new WebError(503, 'Сайт обновляется. Повторите сохранение через минуту.');
        projectId = await save(client);
        await client.query(`
          INSERT INTO cad_planner_requests (owner_key, request_key, request_hash, project_id) VALUES ($1,$2,$3,$4)
        `, [owner, key, hash, projectId]);
      }
      const project = await this.readProject(client, owner, projectId);
      await client.query('COMMIT');
      return project;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
