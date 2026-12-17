import { canonicalHash } from '@bazis/contracts';
import type { Pool, PoolClient } from 'pg';
import type { PlannerOwnerAppearanceChange } from '../../../../packages/web-model/src/planner-appearance.js';
import type { PlannerSnapshot } from '../../../../packages/web-model/src/planner-room.js';
import type { CadAppearanceOverride } from './cad-review-store.js';
import { WebError } from './types.js';
import type { Scene } from './types.js';

const maxB3dBytes = 32 * 1024 * 1024;
const b3dSignature = Buffer.from('BZ85');

export interface PlannerSummary {
  id: string;
  kind: 'planner';
  name: string;
  updatedAt: string;
  productInfo?:{status:'empty'|'review'|'checked';panels?:number};
}

export interface PlannerRevision {
  id: string;
  number: number;
  createdAt: string;
  snapshot: PlannerSnapshot;
}

export type PlannerReviewedRevision = Pick<PlannerRevision, 'id' | 'number' | 'createdAt'>;

export interface PlannerProject extends PlannerSummary {
  revision: PlannerRevision;
}

export interface PlannerExportSource {
  name: string;
  number: number;
  scene: Scene;
  b3d: Buffer | null;
}

export interface PlannerProjection {
  snapshot: PlannerSnapshot;
  scene: Scene;
  glb: Buffer;
  nativeB3d?:Buffer;
}

export interface PlannerCreateRequest extends PlannerProjection {
  name: string;
  requestKey: string;
}

export interface PlannerReviseRequest extends PlannerProjection {
  baseRevisionId: string;
  requestKey: string;
}

export interface PlannerReviewAppearance {
  reviewId: string;
  revisionId: string;
  appearanceVersion: number;
  overrides: CadAppearanceOverride[];
}

export interface PlannerReviewAppearanceRequest {
  baseRevisionId: string;
  reviewId: string;
  appearanceVersion: number;
  requestKey: string;
}

type SummaryRow = { id: string; name: string; updated_at: Date;
  is_product?:boolean;model_name?:string|null;panel_count?:string|null;model_status?:string|null };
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
  const result:PlannerSummary={id:row.id,kind:'planner',name:row.name,updatedAt:row.updated_at.toISOString()};
  if(row.is_product){
    const name=row.model_name?.trim();
    if(name&&row.name==='Новое изделие')result.name=name;
    const panels=Number(row.panel_count);
    result.productInfo={status:!name?'empty':row.model_status==='checked'?'checked':'review',
      ...(row.panel_count!=null&&Number.isInteger(panels)&&panels>=0&&{panels})};
  }
  return result;
}

export class CadPlannerStore {
  constructor(private readonly pool: Pool) {}

  async list(owner: string): Promise<PlannerSummary[]> {
    const { rows } = await this.pool.query<SummaryRow>(`
        SELECT p.id,p.name,p.updated_at,
          (r.planner_snapshot -> 'product') IS NOT NULL AS is_product,
          r.planner_snapshot #>> '{product,spec,name}' AS model_name,
          r.planner_snapshot #>> '{product,checks,panelCount}' AS panel_count,
          r.planner_snapshot #>> '{product,checks,modelStatus}' AS model_status
        FROM cad_projects p
        LEFT JOIN LATERAL (
          SELECT planner_snapshot FROM cad_revisions
          WHERE project_id=p.id AND kind='planner' ORDER BY number DESC LIMIT 1
        ) r ON true
        WHERE p.owner_key=$1 AND p.kind='planner' ORDER BY p.updated_at DESC,p.id
    `, [owner]);
    return rows.map(summary);
  }

  async project(owner: string, projectId: string): Promise<PlannerProject> {
    return this.readProject(this.pool, owner, projectId);
  }

  async reviewedRevisions(owner: string, projectId: string): Promise<PlannerReviewedRevision[]> {
    const { rows } = await this.pool.query<{ revisions: PlannerReviewedRevision[] }>(`
      SELECT COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', v.id, 'number', v.number, 'createdAt', v.created_at)
                         ORDER BY v.number DESC)
        FROM cad_revisions v
        WHERE v.project_id=p.id AND v.kind='planner' AND EXISTS (
          SELECT 1 FROM cad_reviews r
          WHERE r.project_id=v.project_id AND r.revision_id=v.id AND r.project_kind='planner'
        )
      ), '[]'::jsonb) AS revisions
      FROM cad_projects p WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner'
    `, [owner, projectId]);
    if (!rows[0]) throw new WebError(404, 'Проект не найден.');
    return rows[0].revisions.map(revision => ({ ...revision, createdAt: new Date(revision.createdAt).toISOString() }));
  }

  async revisionSnapshot(owner: string, projectId: string, revisionId: string): Promise<PlannerSnapshot> {
    const snapshot = await this.revisionData(owner, projectId, revisionId, 'planner_snapshot');
    if (!snapshot) throw new WebError(404, 'Редакция не найдена.');
    return snapshot;
  }

  async revisionProjection(owner: string, projectId: string, revisionId: string): Promise<PlannerProjection> {
    const { rows } = await this.pool.query<PlannerProjection>(`
      SELECT r.planner_snapshot AS snapshot, r.scene, r.glb FROM cad_revisions r
      JOIN cad_projects p ON p.id=r.project_id AND p.kind='planner'
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3 AND r.kind='planner'
    `, [owner, projectId, revisionId]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return rows[0];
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
      const revision = await this.lockHead(client, owner, projectId, input.baseRevisionId);
      await this.appendRevision(client, projectId, revision.number + 1, input);
      return projectId;
    });
  }

  async setOwnerAppearance(owner: string, projectId: string, baseRevisionId: string, requestKey: string,
    changes: readonly PlannerOwnerAppearanceChange[],
    prepare: (base: PlannerProjection, changes: readonly PlannerOwnerAppearanceChange[]) => PlannerProjection | Promise<PlannerProjection>): Promise<PlannerProject> {
    const ordered = changes.map(change => ({ ...change })).sort((a, b) => a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0);
    const identity = { operation: 'setOwnerAppearance', projectId, baseRevisionId, changes: ordered };
    return this.write(owner, requestKey, identity, async client => {
      const revision = await this.lockHead(client, owner, projectId, baseRevisionId);
      const base = await this.loadProjection(client, projectId, revision);
      const next = await prepare(base, ordered);
      await this.appendRevision(client, projectId, revision.number + 1, next);
      return projectId;
    });
  }

  async latestReviewAppearance(owner: string, projectId: string, revisionId: string): Promise<PlannerReviewAppearance | null> {
    const { rows } = await this.pool.query<{
      reviewId: string | null;
      appearanceVersion: number | null;
      overrides: CadAppearanceOverride[];
    }>(`
      SELECT latest.id AS "reviewId", latest.appearance_version AS "appearanceVersion",
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('partId', a.part_id, 'decorId', a.decor_id)
                                ORDER BY a.part_id COLLATE "C")
               FROM cad_review_appearance a WHERE a.review_id=latest.id
             ), '[]'::jsonb) AS overrides
      FROM cad_projects p
      JOIN cad_revisions v ON v.project_id=p.id AND v.id=$3 AND v.kind='planner'
      LEFT JOIN LATERAL (
        SELECT r.id, r.appearance_version FROM cad_reviews r
        WHERE r.project_id=p.id AND r.revision_id=v.id AND r.project_kind='planner' AND r.allow_appearance
        ORDER BY r.published_at DESC, r.id DESC LIMIT 1
      ) latest ON true
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner'
    `, [owner, projectId, revisionId]);
    const selected = rows[0];
    if (!selected) throw new WebError(404, 'Редакция не найдена.');
    if (selected.reviewId === null || selected.appearanceVersion === null) return null;
    return {
      reviewId: selected.reviewId, revisionId, appearanceVersion: selected.appearanceVersion, overrides: selected.overrides,
    };
  }

  async applyReviewAppearance(owner: string, projectId: string, input: PlannerReviewAppearanceRequest,
    projectEdit: (base: PlannerProjection, changes: readonly CadAppearanceOverride[]) => PlannerProjection | Promise<PlannerProjection>): Promise<PlannerProject> {
    const { baseRevisionId, reviewId, appearanceVersion } = input;
    const identity = { operation: 'applyReviewAppearance', projectId, baseRevisionId, reviewId, appearanceVersion };
    return this.write(owner, input.requestKey, identity, async client => {
      const revision = await this.lockHead(client, owner, projectId, baseRevisionId);
      // Декор читается отдельным запросом после установки блокировки и сверки его версии.
      const { rows: reviews } = await client.query<{ allow_appearance: boolean; appearance_version: number }>(`
        SELECT allow_appearance, appearance_version FROM cad_reviews
        WHERE project_id=$1 AND revision_id=$2 AND id=$3 AND project_kind='planner'
        FOR SHARE
      `, [projectId, baseRevisionId, reviewId]);
      const review = reviews[0];
      if (!review) throw new WebError(404, 'Обзор не найден для этой редакции.');
      if (!review.allow_appearance) throw new WebError(403, 'В этом обзоре смена декора отключена.');
      if (review.appearance_version !== appearanceVersion) {
        throw new WebError(409, 'Декор в обзоре изменился. Откройте актуальные варианты.');
      }

      const { rows: changes } = await client.query<CadAppearanceOverride>(`
        SELECT part_id AS "partId", decor_id AS "decorId" FROM cad_review_appearance
        WHERE review_id=$1 ORDER BY part_id COLLATE "C"
      `, [reviewId]);
      if (!changes.length) throw new WebError(422, 'В обзоре пока нет замен декора.');
      const base = await this.loadProjection(client, projectId, revision);
      const next = await projectEdit(base, changes);
      await this.appendRevision(client, projectId, revision.number + 1, next);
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

  private async lockHead(client: PoolClient, owner: string, projectId: string, baseRevisionId: string) {
    const locked = await client.query(`
      SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='planner' FOR UPDATE
    `, [owner, projectId]);
    if (!locked.rowCount) throw new WebError(404, 'Проект не найден.');
    const { revision } = await this.readProject(client, owner, projectId);
    if (revision.id !== baseRevisionId) {
      throw new WebError(409, 'Редакция проекта изменилась. Откройте актуальную перед сохранением.');
    }
    return revision;
  }

  private async loadProjection(client: PoolClient, projectId: string, revision: PlannerRevision): Promise<PlannerProjection> {
    const { rows } = await client.query<{ scene: Scene; glb: Buffer }>(`
      SELECT scene, glb FROM cad_revisions WHERE project_id=$1 AND id=$2 AND kind='planner'
    `, [projectId, revision.id]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return { ...rows[0], snapshot: revision.snapshot };
  }

  private async appendRevision(client: PoolClient, projectId: string, number: number, input: PlannerProjection) {
    await client.query(`
      INSERT INTO cad_revisions (project_id, kind, number, planner_snapshot, scene, glb, planner_b3d)
      VALUES ($1,'planner',$2,$3,$4,$5,$6)
    `, [projectId, number, JSON.stringify(input.snapshot), JSON.stringify(input.scene), input.glb,input.nativeB3d??null]);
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
