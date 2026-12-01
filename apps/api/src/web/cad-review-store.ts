import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { WebError } from './types.js';
import type { Scene } from './types.js';

export interface CadReview {
  id: string;
  revisionId: string;
  number: number;
  publishedAt: string;
  allowAppearance: boolean;
}

export interface CadGuestReview extends CadReview {
  name: string;
}

export interface CadAppearanceOverride {
  partId: string;
  decorId: string;
}

export interface CadAppearanceState {
  version: number;
  overrides: CadAppearanceOverride[];
}

type ReviewRow = {
  id: string;
  revision_id: string;
  number: number;
  published_at: Date;
  allow_appearance: boolean;
};
type EmptyReviewRow = {
  id: null;
  revision_id: null;
  number: null;
  published_at: null;
  allow_appearance: null;
};

function reviewView(row: ReviewRow): CadReview {
  return {
    id: row.id, revisionId: row.revision_id, number: row.number,
    publishedAt: row.published_at.toISOString(), allowAppearance: row.allow_appearance,
  };
}

function digest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest();
}

function lookupHash(token: string): Buffer | undefined {
  if (!/^[a-zA-Z0-9_-]{43}$/u.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token)
    return undefined;
  return digest(token);
}

function unavailable() {
  return new WebError(404, 'Ссылка на обзор недоступна.');
}

function requireAppearance(allowed: boolean) {
  if (!allowed) throw new WebError(403, 'В этом обзоре смена декора отключена.');
}

export class CadReviewStore {
  constructor(private readonly pool: Pool) {}

  async active(owner: string, projectId: string): Promise<CadReview | null> {
    const { rows } = await this.pool.query<ReviewRow | EmptyReviewRow>(`
      SELECT r.id, r.revision_id, v.number, r.published_at, r.allow_appearance
      FROM cad_projects p
      LEFT JOIN cad_reviews r ON r.project_id=p.id AND r.revoked_at IS NULL
      LEFT JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE p.owner_key=$1 AND p.id=$2
    `, [owner, projectId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return row.id === null ? null : reviewView(row);
  }

  async publish(owner: string, projectId: string, revisionId: string, allowAppearance = false): Promise<{ review: CadReview; token: string }> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const { rows: revisions } = await client.query<{ number: number }>(
        'SELECT number FROM cad_revisions WHERE project_id=$1 AND id=$2', [projectId, revisionId],
      );
      if (!revisions[0]) throw new WebError(404, 'Редакция не найдена.');

      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query<Omit<ReviewRow, 'number'>>(`
        INSERT INTO cad_reviews (project_id, revision_id, token_hash, allow_appearance)
        VALUES ($1,$2,$3,$4)
        ON CONFLICT (project_id) WHERE revoked_at IS NULL DO NOTHING
        RETURNING id, revision_id, published_at, allow_appearance
      `, [projectId, revisionId, digest(token), allowAppearance]);
      const created = rows[0];
      if (!created) throw new WebError(409, 'Обзор уже опубликован. Сначала отключите действующую ссылку.');
      return { review: reviewView({ ...created, number: revisions[0].number }), token };
    });
  }

  async revoke(owner: string, projectId: string, reviewId: string): Promise<void> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const revoked = await client.query(`
        UPDATE cad_reviews
        SET revoked_at=COALESCE(revoked_at, clock_timestamp())
        WHERE project_id=$1 AND id=$2
      `, [projectId, reviewId]);
      if (!revoked.rowCount) throw new WebError(404, 'Обзор не найден.');
    });
  }

  async guest(token: string): Promise<CadGuestReview> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    const { rows } = await this.pool.query<ReviewRow & { name: string }>(`
      SELECT r.id, r.revision_id, v.number, r.published_at, r.allow_appearance, p.name
      FROM cad_reviews r
      JOIN cad_projects p ON p.id=r.project_id
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    const row = rows[0];
    if (!row) throw unavailable();
    return { ...reviewView(row), name: row.name };
  }

  async check(token: string): Promise<boolean> {
    return await this.appearanceVersion(token) !== null;
  }

  async appearanceVersion(token: string): Promise<number | null> {
    const hash = lookupHash(token);
    if (!hash) return null;
    const { rows } = await this.pool.query<{ appearance_version: number }>(
      'SELECT appearance_version FROM cad_reviews WHERE token_hash=$1 AND revoked_at IS NULL', [hash],
    );
    return rows[0]?.appearance_version ?? null;
  }

  async appearance(token: string): Promise<CadAppearanceState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.readAppearance(this.pool, hash);
  }

  async saveAppearance(token: string, partId: string, decorId: string | null): Promise<CadAppearanceState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.transaction(async client => {
      // Общая блокировка с отзывом доступа сериализует изменения и присваивает версии по порядку.
      const { rows } = await client.query<{
        id: string; project_id: string; revision_id: string; allow_appearance: boolean;
      }>(`
        SELECT id, project_id, revision_id, allow_appearance FROM cad_reviews
        WHERE token_hash=$1 AND revoked_at IS NULL FOR UPDATE
      `, [hash]);
      const active = rows[0];
      if (!active) throw unavailable();
      requireAppearance(active.allow_appearance);
      await this.requireFurniturePanel(client, active.project_id, active.revision_id, partId);

      const changed = decorId === null
        ? await client.query('DELETE FROM cad_review_appearance WHERE review_id=$1 AND part_id=$2', [active.id, partId])
        : await client.query(`
          INSERT INTO cad_review_appearance (review_id, part_id, decor_id) VALUES ($1,$2,$3)
          ON CONFLICT (review_id, part_id) DO UPDATE SET decor_id=excluded.decor_id
          WHERE cad_review_appearance.decor_id IS DISTINCT FROM excluded.decor_id
        `, [active.id, partId, decorId]);
      if (changed.rowCount) {
        await client.query('UPDATE cad_reviews SET appearance_version=appearance_version+1 WHERE id=$1', [active.id]);
      }
      return this.readAppearance(client, hash);
    });
  }

  async asset(token: string, kind: 'scene' | 'glb'): Promise<Scene | Buffer> {
    const column = kind === 'scene' ? 'v.scene' : kind === 'glb' ? 'v.glb' : null;
    const hash = lookupHash(token);
    if (!column || !hash) throw unavailable();
    const { rows } = await this.pool.query<{ data: Scene | Buffer }>(`
      SELECT ${column} AS data
      FROM cad_reviews r
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    if (!rows[0]) throw unavailable();
    return rows[0].data;
  }

  private async readAppearance(db: Pick<Pool, 'query'>, hash: Buffer): Promise<CadAppearanceState> {
    const { rows } = await db.query<CadAppearanceState & { allow_appearance: boolean }>(`
      SELECT r.allow_appearance, r.appearance_version AS version,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('partId', a.part_id, 'decorId', a.decor_id)
                                ORDER BY a.part_id COLLATE "C")
               FROM cad_review_appearance a WHERE a.review_id=r.id
             ), '[]'::jsonb) AS overrides
      FROM cad_reviews r WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    const current = rows[0];
    if (!current) throw unavailable();
    requireAppearance(current.allow_appearance);
    return { version: current.version, overrides: current.overrides };
  }

  private async requireFurniturePanel(client: PoolClient, projectId: string, revisionId: string, partId: string) {
    const { rows } = await client.query<{
      panel: boolean; material_kind: string | null; material_unit: string | null; base_material_id: string | null;
    }>(`
      SELECT p.panel, m.value->>'kind' AS material_kind, m.value->>'unit' AS material_unit,
             COALESCE(m.value->>'baseMaterialId', m.value->>'id') AS base_material_id
      FROM cad_revisions r
      CROSS JOIN LATERAL (
        SELECT value, true AS panel FROM jsonb_array_elements(r.scene->'panels')
        UNION ALL
        SELECT value, false AS panel FROM jsonb_array_elements(r.scene->'solids')
      ) p
      LEFT JOIN LATERAL jsonb_array_elements(r.scene->'materials') m ON m.value->>'id'=p.value->>'materialId'
      WHERE r.project_id=$1 AND r.id=$2 AND p.value->>'id'=$3
    `, [projectId, revisionId, partId]);
    const part = rows[0];
    if (!part) throw new WebError(404, 'Деталь не найдена в опубликованной редакции.');
    if (!part.panel || (part.material_kind !== 'board' && part.material_kind !== 'front') ||
        part.material_unit !== 'м²' || !part.base_material_id || /^front-(?:glass|mirror)-/u.test(part.base_material_id)) {
      throw new WebError(422, 'Для этой детали смена декора недоступна.');
    }
  }

  private async lockProject(client: PoolClient, owner: string, projectId: string) {
    const project = await client.query(
      'SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 FOR UPDATE', [owner, projectId],
    );
    if (!project.rowCount) throw new WebError(404, 'Проект не найден.');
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
