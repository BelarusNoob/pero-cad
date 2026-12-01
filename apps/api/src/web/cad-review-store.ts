import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { WebError } from './types.js';
import type { Scene } from './types.js';

export interface CadReview {
  id: string;
  revisionId: string;
  number: number;
  publishedAt: string;
}

export interface CadGuestReview extends CadReview {
  name: string;
}

type ReviewRow = {
  id: string;
  revision_id: string;
  number: number;
  published_at: Date;
};
type EmptyReviewRow = {
  id: null;
  revision_id: null;
  number: null;
  published_at: null;
};

function reviewView(row: ReviewRow): CadReview {
  return { id: row.id, revisionId: row.revision_id, number: row.number, publishedAt: row.published_at.toISOString() };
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

export class CadReviewStore {
  constructor(private readonly pool: Pool) {}

  async active(owner: string, projectId: string): Promise<CadReview | null> {
    const { rows } = await this.pool.query<ReviewRow | EmptyReviewRow>(`
      SELECT r.id, r.revision_id, v.number, r.published_at
      FROM cad_projects p
      LEFT JOIN cad_reviews r ON r.project_id=p.id AND r.revoked_at IS NULL
      LEFT JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE p.owner_key=$1 AND p.id=$2
    `, [owner, projectId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return row.id === null ? null : reviewView(row);
  }

  async publish(owner: string, projectId: string, revisionId: string): Promise<{ review: CadReview; token: string }> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const { rows: revisions } = await client.query<{ number: number }>(
        'SELECT number FROM cad_revisions WHERE project_id=$1 AND id=$2', [projectId, revisionId],
      );
      if (!revisions[0]) throw new WebError(404, 'Редакция не найдена.');

      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query<Omit<ReviewRow, 'number'>>(`
        INSERT INTO cad_reviews (project_id, revision_id, token_hash)
        VALUES ($1,$2,$3)
        ON CONFLICT (project_id) WHERE revoked_at IS NULL DO NOTHING
        RETURNING id, revision_id, published_at
      `, [projectId, revisionId, digest(token)]);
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
      SELECT r.id, r.revision_id, v.number, r.published_at, p.name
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
    const hash = lookupHash(token);
    if (!hash) return false;
    const found = await this.pool.query(
      'SELECT 1 FROM cad_reviews WHERE token_hash=$1 AND revoked_at IS NULL', [hash],
    );
    return Boolean(found.rowCount);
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
