import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { WebError } from './types.js';
import { isReviewDecorMaterial } from '../../../../packages/web-model/src/review-decor-material.js';
import type { Scene } from './types.js';

const maxCommentsPerRevision = 250;

export interface CadReview {
  id: string;
  revisionId: string;
  number: number;
  publishedAt: string;
  allowAppearance: boolean;
  allowComments: boolean;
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

export interface CadReviewCommentView {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
  zoom: number;
  openMotionIds?: string[];
}

export interface CadReviewComment {
  id: string;
  partId: string;
  partName: string;
  text: string;
  view: CadReviewCommentView;
  createdAt: string;
}

export interface CadReviewCommentRequest {
  partId: string;
  text: string;
  view: CadReviewCommentView;
  requestKey: string;
}

export interface CadReviewCommentsState {
  version: number;
  comments: CadReviewComment[];
}

export interface CadReviewWatchState {
  reviewId: string;
  appearanceVersion: number;
  commentsVersion: number;
}

type ReviewRow = {
  id: string;
  revision_id: string;
  number: number;
  published_at: Date;
  allow_appearance: boolean;
  allow_comments: boolean;
};
type EmptyReviewRow = {
  id: null;
  revision_id: null;
  number: null;
  published_at: null;
  allow_appearance: null;
  allow_comments: null;
};

type ActiveReviewRow = {
  id: string;
  project_id: string;
  revision_id: string;
  allow_appearance: boolean;
  allow_comments: boolean;
};

type ReviewProjectKind = 'import' | 'planner';
type ReviewPublication = {
  projectId: string;
  revisionId: string;
  number: number;
  projectKind: ReviewProjectKind;
  tokenHash: Buffer;
  allowAppearance: boolean;
  allowComments: boolean;
};

const commentList = `COALESCE(jsonb_agg(jsonb_build_object(
  'id', c.id, 'partId', c.part_id, 'partName', c.part_name, 'text', c.text,
  'view', c.view, 'createdAt', c.created_at
) ORDER BY c.position), '[]'::jsonb)`;

function reviewView(row: ReviewRow): CadReview {
  return {
    id: row.id, revisionId: row.revision_id, number: row.number,
    publishedAt: row.published_at.toISOString(), allowAppearance: row.allow_appearance, allowComments: row.allow_comments,
  };
}

function formatComments(comments: CadReviewComment[]): CadReviewComment[] {
  return comments.map(comment => ({ ...comment, createdAt: new Date(comment.createdAt).toISOString() }));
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

function reviewChanged() {
  return new WebError(412, 'Опубликована другая редакция модели. Обновите обзор.');
}

function currentReview<T extends { id: string }>(row: T | undefined, expectedId?: string): T {
  if (!row) throw unavailable();
  if (expectedId !== undefined && row.id !== expectedId) throw reviewChanged();
  return row;
}

function requireAppearance(allowed: boolean) {
  if (!allowed) throw new WebError(403, 'В этом обзоре смена декора отключена.');
}

function requireComments(allowed: boolean) {
  if (!allowed) throw new WebError(403, 'В этом обзоре комментарии отключены.');
}

export type ReviewOwnerAccess = { ownerKey: string; canUsePlanner: boolean };

export class CadReviewStore {
  constructor(private readonly pool: Pool) {}

  async active(owner: ReviewOwnerAccess, projectId: string): Promise<CadReview | null> {
    const { rows } = await this.pool.query<ReviewRow | EmptyReviewRow>(`
      SELECT r.id, r.revision_id, v.number, r.published_at, r.allow_appearance, r.allow_comments
      FROM cad_projects p
      LEFT JOIN cad_reviews r ON r.project_id=p.id AND r.revoked_at IS NULL
      LEFT JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE p.owner_key=$1 AND p.id=$2 AND (p.kind='import' OR $3::boolean)
    `, [owner.ownerKey, projectId, owner.canUsePlanner]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return row.id === null ? null : reviewView(row);
  }

  async publish(owner: ReviewOwnerAccess, projectId: string, revisionId: string,
    allowAppearance = false, allowComments = false): Promise<{ review: CadReview; token: string }> {
    return this.transaction(async client => {
      const { kind } = await this.lockProject(client, owner, projectId);
      const number = await this.publishableRevision(client, projectId, revisionId, kind);
      const token = randomBytes(32).toString('base64url');
      const review = await this.insertReview(client, {
        projectId, revisionId, number, projectKind: kind, tokenHash: digest(token), allowAppearance, allowComments,
      });
      return { review, token };
    });
  }

  async republish(owner: ReviewOwnerAccess, projectId: string, reviewId: string, revisionId: string):
    Promise<{ review: CadReview; replaced: boolean }> {
    return this.transaction(async client => {
      const { kind } = await this.lockProject(client, owner, projectId);
      const { rows } = await client.query<Omit<ReviewRow, 'number'> & { token_hash: Buffer }>(`
        SELECT id, revision_id, published_at, allow_appearance, allow_comments, token_hash
        FROM cad_reviews WHERE project_id=$1 AND revoked_at IS NULL FOR UPDATE
      `, [projectId]);
      const active = rows[0];
      if (!active || active.id !== reviewId) throw new WebError(409, 'Публикация изменилась. Обновите список публикаций.');
      const number = await this.publishableRevision(client, projectId, revisionId, kind);
      if (active.revision_id === revisionId) return { review: reviewView({ ...active, number }), replaced: false };

      // Прежняя публикация остаётся в истории с собственными комментариями и отделкой.
      await client.query('UPDATE cad_reviews SET revoked_at=clock_timestamp(), token_hash=$2 WHERE id=$1',
        [active.id, randomBytes(32)]);
      const review = await this.insertReview(client, {
        projectId, revisionId, number, projectKind: kind, tokenHash: active.token_hash,
        allowAppearance: active.allow_appearance, allowComments: active.allow_comments,
      });
      return { review, replaced: true };
    });
  }

  async revoke(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<boolean> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const revoked = await client.query(`
        UPDATE cad_reviews SET revoked_at=clock_timestamp()
        WHERE project_id=$1 AND id=$2 AND revoked_at IS NULL
      `, [projectId, reviewId]);
      if (revoked.rowCount) return true;
      const historical = await client.query('SELECT 1 FROM cad_reviews WHERE project_id=$1 AND id=$2', [projectId, reviewId]);
      if (!historical.rowCount) throw new WebError(404, 'Обзор не найден.');
      return false;
    });
  }

  async guest(token: string, expectedId?: string): Promise<CadGuestReview> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    const { rows } = await this.pool.query<ReviewRow & { name: string }>(`
      SELECT r.id, r.revision_id, v.number, r.published_at, r.allow_appearance, r.allow_comments, p.name
      FROM cad_reviews r
      JOIN cad_projects p ON p.id=r.project_id
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    const row = currentReview(rows[0], expectedId);
    return { ...reviewView(row), name: row.name };
  }

  async check(token: string): Promise<boolean> {
    return await this.watchState(token) !== null;
  }

  async appearanceVersion(token: string): Promise<number | null> {
    return (await this.watchState(token))?.appearanceVersion ?? null;
  }

  async watchState(token: string, expectedId?: string): Promise<CadReviewWatchState | null> {
    const hash = lookupHash(token);
    if (!hash) return null;
    const state = await this.readWatchState(this.pool, hash);
    if (state && expectedId !== undefined && state.reviewId !== expectedId) throw reviewChanged();
    return state;
  }

  async appearance(token: string, expectedId?: string): Promise<CadAppearanceState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.readAppearance(this.pool, hash, expectedId);
  }

  async saveAppearance(token: string, partId: string, decorId: string | null, expectedId?: string): Promise<CadAppearanceState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.transaction(async client => {
      const active = await this.lockReview(client, hash, expectedId);
      requireAppearance(active.allow_appearance);
      const part = await this.findPart(client, active.project_id, active.revision_id, partId);
      if (!part) throw new WebError(422, 'Деталь не найдена в опубликованной редакции.');
      if (!part.replaceable || !isReviewDecorMaterial(part.material)) {
        throw new WebError(422, 'Для этой детали смена декора недоступна.');
      }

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
      return this.readAppearance(client, hash, active.id);
    });
  }

  async comments(token: string, expectedId?: string): Promise<CadReviewCommentsState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.readComments(this.pool, hash, expectedId);
  }

  async addComment(token: string, request: CadReviewCommentRequest, expectedId?: string): Promise<CadReviewCommentsState> {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    return this.transaction(async client => {
      const active = await this.lockReview(client, hash, expectedId);
      requireComments(active.allow_comments);
      const view = JSON.stringify(request.view);
      const { rows } = await client.query<{ matches: boolean }>(`
        SELECT (part_id=$3 AND text=$4 AND view=$5::jsonb) AS matches
        FROM cad_review_comments WHERE review_id=$1 AND request_key=$2
      `, [active.id, request.requestKey, request.partId, request.text, view]);
      const prior = rows[0];
      if (prior) {
        if (!prior.matches) throw new WebError(409, 'Ключ повтора уже использован для другого комментария.');
        return this.readComments(client, hash, active.id);
      }

      const total = await client.query<{ count: number }>(`
        SELECT COALESCE(sum(comments_version), 0)::integer AS count
        FROM cad_reviews WHERE project_id=$1 AND revision_id=$2
      `, [active.project_id, active.revision_id]);
      if (total.rows[0].count >= maxCommentsPerRevision) {
        throw new WebError(409, 'Достигнут предел ' + maxCommentsPerRevision + ' комментариев к редакции.');
      }

      const part = await this.findPart(client, active.project_id, active.revision_id, request.partId);
      if (!part?.name) throw new WebError(422, 'Деталь не найдена в опубликованной редакции.');
      if (request.view.openMotionIds?.length) {
        const { rows } = await client.query<{ found: number }>(`
          SELECT count(DISTINCT motion.value->>'id')::int AS found
          FROM cad_revisions r
          CROSS JOIN LATERAL jsonb_array_elements(CASE
            WHEN jsonb_typeof(r.scene->'motions')='array' THEN r.scene->'motions' ELSE '[]'::jsonb END) motion
          WHERE r.project_id=$1 AND r.id=$2 AND motion.value->>'id'=ANY($3::text[])
        `, [active.project_id, active.revision_id, request.view.openMotionIds]);
        if (rows[0].found !== request.view.openMotionIds.length) {
          throw new WebError(422, 'Движение не найдено в опубликованной редакции.');
        }
      }
      await client.query(`
        INSERT INTO cad_review_comments (review_id, part_id, part_name, text, view, request_key)
        VALUES ($1,$2,$3,$4,$5,$6)
      `, [active.id, request.partId, part.name, request.text, view, request.requestKey]);
      await client.query('UPDATE cad_reviews SET comments_version=comments_version+1 WHERE id=$1', [active.id]);
      return this.readComments(client, hash, active.id);
    });
  }

  async ownerComments(owner: ReviewOwnerAccess, projectId: string, revisionId: string): Promise<CadReviewComment[]> {
    const { rows } = await this.pool.query<{ comments: CadReviewComment[] }>(`
      SELECT (
        SELECT ${commentList}
        FROM cad_reviews r
        JOIN cad_review_comments c ON c.review_id=r.id
        WHERE r.project_id=p.id AND r.revision_id=v.id
      ) AS comments
      FROM cad_projects p
      JOIN cad_revisions v ON v.project_id=p.id AND v.id=$3
      WHERE p.owner_key=$1 AND p.id=$2 AND (p.kind='import' OR $4::boolean)
    `, [owner.ownerKey, projectId, revisionId, owner.canUsePlanner]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return formatComments(rows[0].comments);
  }

  async asset(token: string, kind: 'scene' | 'glb', expectedId?: string): Promise<Scene | Buffer> {
    const column = kind === 'scene' ? 'v.scene' : kind === 'glb' ? 'v.glb' : null;
    const hash = lookupHash(token);
    if (!column || !hash) throw unavailable();
    const { rows } = await this.pool.query<{ id: string; data: Scene | Buffer | null }>(`
      SELECT r.id, CASE WHEN $2::text IS NULL OR r.id::text=$2 THEN ${column} END AS data
      FROM cad_reviews r
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash, expectedId ?? null]);
    const { data } = currentReview(rows[0], expectedId);
    if (!data) throw unavailable();
    return data;
  }

  private async readWatchState(db: Pick<Pool, 'query'>, hash: Buffer): Promise<CadReviewWatchState | null> {
    const { rows } = await db.query<CadReviewWatchState>(`
      SELECT id AS "reviewId", appearance_version AS "appearanceVersion", comments_version AS "commentsVersion"
      FROM cad_reviews WHERE token_hash=$1 AND revoked_at IS NULL
    `, [hash]);
    return rows[0] ?? null;
  }

  private async readAppearance(db: Pick<Pool, 'query'>, hash: Buffer, expectedId?: string): Promise<CadAppearanceState> {
    const { rows } = await db.query<CadAppearanceState & { id: string; allow_appearance: boolean }>(`
      SELECT r.id, r.allow_appearance, r.appearance_version AS version,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('partId', a.part_id, 'decorId', a.decor_id)
                                ORDER BY a.part_id COLLATE "C")
               FROM cad_review_appearance a WHERE a.review_id=r.id
             ), '[]'::jsonb) AS overrides
      FROM cad_reviews r WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    const current = currentReview(rows[0], expectedId);
    requireAppearance(current.allow_appearance);
    return { version: current.version, overrides: current.overrides };
  }

  private async readComments(db: Pick<Pool, 'query'>, hash: Buffer, expectedId?: string): Promise<CadReviewCommentsState> {
    const { rows } = await db.query<CadReviewCommentsState & { id: string; allow_comments: boolean }>(`
      SELECT r.id, r.allow_comments, r.comments_version AS version,
             (SELECT ${commentList} FROM cad_review_comments c WHERE c.review_id=r.id) AS comments
      FROM cad_reviews r WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash]);
    const current = currentReview(rows[0], expectedId);
    requireComments(current.allow_comments);
    return { version: current.version, comments: formatComments(current.comments) };
  }

  private async findPart(client: PoolClient, projectId: string, revisionId: string, partId: string) {
    const { rows } = await client.query<{
      name: string | null;
      replaceable: boolean;
      material: Scene['materials'][number] | null;
    }>(`
      SELECT p.value->>'name' AS name, p.replaceable, m.value AS material
      FROM cad_revisions r
      CROSS JOIN LATERAL (
        SELECT value, true AS replaceable FROM jsonb_array_elements(r.scene->'panels')
        UNION ALL
        SELECT value, false AS replaceable FROM jsonb_array_elements(r.scene->'solids')
        UNION ALL
        SELECT value, value->'appearanceEditable' = 'true'::jsonb AS replaceable
        FROM jsonb_array_elements(r.scene->'previewParts')
      ) p
      LEFT JOIN LATERAL jsonb_array_elements(r.scene->'materials') m ON m.value->>'id'=p.value->>'materialId'
      WHERE r.project_id=$1 AND r.id=$2 AND p.value->>'id'=$3
    `, [projectId, revisionId, partId]);
    return rows[0];
  }

  private async lockReview(client: PoolClient, hash: Buffer, expectedId?: string): Promise<ActiveReviewRow> {
    const { rows } = await client.query<ActiveReviewRow>(`
      SELECT id, project_id, revision_id, allow_appearance, allow_comments FROM cad_reviews
      WHERE token_hash=$1 AND revoked_at IS NULL FOR UPDATE
    `, [hash]);
    if (rows[0]) return currentReview(rows[0], expectedId);
    // После ожидания блокировки новая строка с тем же токеном видна только следующему запросу.
    if (await this.readWatchState(client, hash)) throw reviewChanged();
    throw unavailable();
  }

  private async publishableRevision(client: PoolClient, projectId: string, revisionId: string, kind: ReviewProjectKind) {
    const { rows } = await client.query<{ number: number }>(`
      SELECT r.number FROM cad_revisions r
      WHERE r.project_id=$1 AND r.id=$2 AND r.kind=$3
        AND ((r.kind='import' AND EXISTS (
            SELECT 1 FROM cad_import_jobs j WHERE j.project_id=r.project_id AND j.id=r.import_job_id AND j.status='ready'
          )) OR
          (jsonb_typeof(r.planner_snapshot->'blocks')='array' AND r.planner_snapshot->'blocks' <> '[]'::jsonb) OR
          (jsonb_typeof(r.planner_snapshot->'catalogItems')='array' AND r.planner_snapshot->'catalogItems' <> '[]'::jsonb))
    `, [projectId, revisionId, kind]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return rows[0].number;
  }

  private async insertReview(client: PoolClient, input: ReviewPublication): Promise<CadReview> {
    const { projectId, revisionId, number, projectKind, tokenHash, allowAppearance, allowComments } = input;
    const { rows } = await client.query<Omit<ReviewRow, 'number'>>(`
      INSERT INTO cad_reviews (project_id, revision_id, project_kind, token_hash, allow_appearance, allow_comments)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (project_id) WHERE revoked_at IS NULL DO NOTHING
      RETURNING id, revision_id, published_at, allow_appearance, allow_comments
    `, [projectId, revisionId, projectKind, tokenHash, allowAppearance, allowComments]);
    if (!rows[0]) throw new WebError(409, 'Обзор уже опубликован. Обновите список публикаций.');
    return reviewView({ ...rows[0], number });
  }

  private async lockProject(client: PoolClient, owner: ReviewOwnerAccess, projectId: string) {
    const project = await client.query<{ kind: ReviewProjectKind }>(
      "SELECT kind FROM cad_projects WHERE owner_key=$1 AND id=$2 AND (kind='import' OR $3::boolean) FOR UPDATE",
      [owner.ownerKey, projectId, owner.canUsePlanner],
    );
    if (!project.rows[0]) throw new WebError(404, 'Проект не найден.');
    return project.rows[0];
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
