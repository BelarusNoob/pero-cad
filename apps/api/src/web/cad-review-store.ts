import { createHash, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Pool, PoolClient } from 'pg';
import { loadCadBytes, loadCadScene, openCadBytes, type CadObjects } from './cad-objects.js';
import { WebError } from './types.js';
import { isReviewDecorMaterial } from '../../../../packages/web-model/src/review-decor-material.js';
import type { Scene } from './types.js';

const maxCommentsPerRevision = 250;

type ReviewDocumentPermissions = { allowOriginal: boolean; allowDrawings: boolean };

export interface CadReview extends ReviewDocumentPermissions {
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

export interface CadReviewEmbed {
  id: string;
  createdAt: string;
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
  projection?: 'perspective';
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
  allowOriginal?: boolean;
  allowDrawings?: boolean;
  stageVersion?: number;
}

type ReviewRow = {
  id: string;
  revision_id: string;
  number: number;
  published_at: Date;
  allow_appearance: boolean;
  allow_comments: boolean;
  allow_original: boolean;
  allow_drawings: boolean;
};
type EmptyReviewRow = { [Key in keyof ReviewRow]: null };
type PublicationRow = Omit<ReviewRow, 'number'> & { token_hash: Buffer };
type EmbedRow = { id: string; created_at: Date };
type ReviewAsset = { scene: Scene; glb: Buffer };

type ActiveReviewRow = {
  id: string;
  project_id: string;
  revision_id: string;
  allow_appearance: boolean;
  allow_comments: boolean;
};

type ReviewProjectKind = 'import' | 'planner';
type ReviewPublication = ReviewDocumentPermissions & {
  projectId: string;
  revisionId: string;
  number: number;
  projectKind: ReviewProjectKind;
  tokenHash: Buffer;
  allowAppearance: boolean;
  allowComments: boolean;
};

const reviewColumns = `publication.id, publication.revision_id, v.number, publication.published_at,
  publication.allow_appearance, publication.allow_comments, publication.allow_original, publication.allow_drawings`;

export const activeEmbedPublicationJoin = `
  JOIN cad_review_embeds embed ON embed.project_id=publication.project_id
    AND embed.review_token_hash=publication.token_hash AND embed.revoked_at IS NULL
`;

const reviewTokenScopes = {
  guest: { join: '', hash: 'publication.token_hash', embedId: 'NULL::uuid' },
  embed: { join: activeEmbedPublicationJoin, hash: 'embed.token_hash', embedId: 'embed.id' },
} as const;
export type ReviewAudience = keyof typeof reviewTokenScopes;

const commentList = `COALESCE(jsonb_agg(jsonb_build_object(
  'id', c.id, 'partId', c.part_id, 'partName', c.part_name, 'text', c.text,
  'view', c.view, 'createdAt', c.created_at
) ORDER BY c.position), '[]'::jsonb)`;

function reviewView(row: ReviewRow): CadReview {
  return {
    id: row.id, revisionId: row.revision_id, number: row.number,
    publishedAt: row.published_at.toISOString(), allowAppearance: row.allow_appearance, allowComments: row.allow_comments,
    allowOriginal: row.allow_original, allowDrawings: row.allow_drawings,
  };
}

function embedView(row: EmbedRow): CadReviewEmbed {
  return { id: row.id, createdAt: row.created_at.toISOString() };
}

function formatComments(comments: CadReviewComment[]): CadReviewComment[] {
  return comments.map(comment => ({ ...comment, createdAt: new Date(comment.createdAt).toISOString() }));
}

function digest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest();
}

export function lookupHash(token: string, audience: ReviewAudience = 'guest'): Buffer | undefined {
  if (!/^[a-zA-Z0-9_-]{43}$/u.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token)
    return undefined;
  return digest(audience === 'embed' ? `embed:${token}` : token);
}

function unavailable() {
  return new WebError(404, 'Ссылка на обзор недоступна.');
}

function reviewChanged() {
  return new WebError(412, 'Опубликована другая редакция модели. Обновите обзор.');
}

export function publicationChanged() {
  return new WebError(409, 'Публикация изменилась. Обновите список публикаций.');
}

export function currentReview<T extends { id: string }>(row: T | undefined, expectedId?: string): T {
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

function sceneEntry<T extends { id: string }>(entries: T[] | undefined, id: string): T | undefined {
  return Array.isArray(entries)
    ? entries.find((entry: T) => entry !== null && typeof entry === 'object' && entry.id === id)
    : undefined;
}

function findPart(scene: Scene, partId: string) {
  const panel = sceneEntry(scene.panels, partId);
  const solid = panel ? undefined : sceneEntry(scene.solids, partId);
  const preview = panel || solid ? undefined : sceneEntry(scene.previewParts, partId);
  const part = panel ?? solid ?? preview;
  if (!part) return undefined;
  const material = typeof part.materialId === 'string' ? sceneEntry(scene.materials, part.materialId) : undefined;
  return {
    name: typeof part.name === 'string' ? part.name : null,
    replaceable: panel !== undefined || preview?.appearanceEditable === true,
    material,
  };
}

function isReplaceableMaterial(material: Scene['materials'][number] | undefined) {
  return material !== undefined && typeof material.name === 'string' &&
    (material.baseMaterialId == null || typeof material.baseMaterialId === 'string') &&
    (material.sourceMaterialId == null || typeof material.sourceMaterialId === 'string') && isReviewDecorMaterial(material);
}

export type ReviewOwnerAccess = { ownerKey: string; canUsePlanner: boolean };

export async function requireReviewProject(db: Pick<Pool, 'query'>, owner: ReviewOwnerAccess, projectId: string, lock = false) {
  const project = await db.query<{ kind: ReviewProjectKind }>(`
    SELECT kind FROM cad_projects WHERE owner_key=$1 AND id=$2 AND (kind='import' OR $3::boolean)
    ${lock ? 'FOR UPDATE' : ''}
  `, [owner.ownerKey, projectId, owner.canUsePlanner]);
  if (!project.rows[0]) throw new WebError(404, 'Проект не найден.');
  return project.rows[0];
}

export class CadReviewStore {
  constructor(private readonly pool: Pool, private readonly objects?: CadObjects) {}

  async active(owner: ReviewOwnerAccess, projectId: string): Promise<CadReview | null> {
    const { rows } = await this.pool.query<ReviewRow | EmptyReviewRow>(`
      SELECT ${reviewColumns}
      FROM cad_projects p
      LEFT JOIN cad_reviews publication ON publication.project_id=p.id AND publication.revoked_at IS NULL
      LEFT JOIN cad_revisions v ON v.project_id=publication.project_id AND v.id=publication.revision_id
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
        allowOriginal: false, allowDrawings: false,
      });
      return { review, token };
    });
  }

  async republish(owner: ReviewOwnerAccess, projectId: string, reviewId: string, revisionId: string):
    Promise<{ review: CadReview; replaced: boolean }> {
    return this.transaction(async client => {
      const { kind } = await this.lockProject(client, owner, projectId);
      const active = await this.lockPublication(client, projectId, reviewId);
      const number = await this.publishableRevision(client, projectId, revisionId, kind);
      if (active.revision_id === revisionId) return { review: reviewView({ ...active, number }), replaced: false };

      // Прежняя публикация остаётся в истории с собственными комментариями и отделкой.
      await client.query('UPDATE cad_reviews SET revoked_at=clock_timestamp(), token_hash=$2 WHERE id=$1',
        [active.id, randomBytes(32)]);
      const review = await this.insertReview(client, {
        projectId, revisionId, number, projectKind: kind, tokenHash: active.token_hash,
        allowAppearance: active.allow_appearance, allowComments: active.allow_comments,
        allowOriginal: active.allow_original, allowDrawings: active.allow_drawings,
      });
      return { review, replaced: true };
    });
  }

  async revoke(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<boolean> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const { rows } = await client.query<{ token_hash: Buffer }>(`
        UPDATE cad_reviews SET revoked_at=clock_timestamp()
        WHERE project_id=$1 AND id=$2 AND revoked_at IS NULL
        RETURNING token_hash
      `, [projectId, reviewId]);
      if (rows[0]) {
        await client.query(`
          UPDATE cad_review_embeds SET revoked_at=clock_timestamp()
          WHERE project_id=$1 AND review_token_hash=$2 AND revoked_at IS NULL
        `, [projectId, rows[0].token_hash]);
        return true;
      }
      const historical = await client.query('SELECT 1 FROM cad_reviews WHERE project_id=$1 AND id=$2', [projectId, reviewId]);
      if (!historical.rowCount) throw new WebError(404, 'Обзор не найден.');
      return false;
    });
  }

  async setDocumentPermissions(owner: ReviewOwnerAccess, projectId: string, reviewId: string,
    permissions: ReviewDocumentPermissions): Promise<CadReview> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const { rows } = await client.query<ReviewRow>(`
        UPDATE cad_reviews publication SET allow_original=$3, allow_drawings=$4
        FROM cad_revisions v
        WHERE publication.project_id=$1 AND publication.id=$2 AND publication.revoked_at IS NULL
          AND v.project_id=publication.project_id AND v.id=publication.revision_id
        RETURNING ${reviewColumns}
      `, [projectId, reviewId, permissions.allowOriginal, permissions.allowDrawings]);
      if (!rows[0]) throw publicationChanged();
      return reviewView(rows[0]);
    });
  }

  async activeEmbed(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<CadReviewEmbed | null> {
    const { rows } = await this.pool.query<(EmbedRow | { id: null; created_at: null }) & { review_id: string | null }>(`
      SELECT publication.id AS review_id, embed.id, embed.created_at
      FROM cad_projects p
      LEFT JOIN cad_reviews publication ON publication.project_id=p.id AND publication.revoked_at IS NULL
      LEFT JOIN cad_review_embeds embed ON embed.project_id=p.id AND embed.review_token_hash=publication.token_hash
        AND embed.revoked_at IS NULL
      WHERE p.owner_key=$1 AND p.id=$2 AND (p.kind='import' OR $3::boolean)
    `, [owner.ownerKey, projectId, owner.canUsePlanner]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    if (row.review_id !== reviewId) throw publicationChanged();
    return row.id === null ? null : embedView(row);
  }

  async issueEmbed(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<{ embed: CadReviewEmbed; token: string }> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const publication = await this.lockPublication(client, projectId, reviewId);
      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query<EmbedRow>(`
        INSERT INTO cad_review_embeds (project_id, review_token_hash, token_hash) VALUES ($1,$2,$3)
        ON CONFLICT (project_id, review_token_hash) WHERE revoked_at IS NULL DO NOTHING
        RETURNING id, created_at
      `, [projectId, publication.token_hash, digest(`embed:${token}`)]);
      if (!rows[0]) throw new WebError(409, 'У проекта уже есть действующий ключ встраивания.');
      return { embed: embedView(rows[0]), token };
    });
  }

  async revokeEmbed(owner: ReviewOwnerAccess, projectId: string, reviewId: string, embedId: string): Promise<boolean> {
    return this.transaction(async client => {
      await this.lockProject(client, owner, projectId);
      const publication = await this.lockPublication(client, projectId, reviewId);
      const scope = [projectId, publication.token_hash, embedId];
      const revoked = await client.query(`
        UPDATE cad_review_embeds SET revoked_at=clock_timestamp()
        WHERE project_id=$1 AND review_token_hash=$2 AND id=$3 AND revoked_at IS NULL
      `, scope);
      if (revoked.rowCount) return true;
      const existing = await client.query(`
        SELECT 1 FROM cad_review_embeds WHERE project_id=$1 AND review_token_hash=$2 AND id=$3
      `, scope);
      if (!existing.rowCount) throw new WebError(404, 'Ключ встраивания не найден.');
      return false;
    });
  }

  async guest(token: string, expectedId?: string): Promise<CadGuestReview> {
    const row = await this.readReview(token, expectedId, 'guest');
    return { ...reviewView(row), name: row.name, allowOriginal: row.allow_original && row.project_kind === 'import' };
  }

  async drawingScene(token: string, expectedId: string): Promise<{ revisionId: string; number: number; scene: Scene }> {
    const row = await this.readDrawingAsset(token, expectedId, 'scene');
    return { revisionId: row.revision_id, number: row.number, scene: await loadCadScene(this.objects, row.data, row.digest) };
  }

  async drawingGlb(token: string, expectedId: string): Promise<{ revisionId: string; data: Buffer }> {
    const row = await this.readDrawingAsset(token, expectedId, 'glb');
    return { revisionId: row.revision_id, data: await loadCadBytes(this.objects, row.data, row.digest) };
  }

  private async readDrawingAsset<Kind extends keyof ReviewAsset>(token: string, expectedId: string, kind: Kind) {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    const column = kind === 'scene' ? 'v.scene' : 'v.glb';
    const { rows } = await this.pool.query<{
      id: string; revision_id: string; number: number; allow_drawings: boolean; data: ReviewAsset[Kind] | null; digest: string | null;
    }>(`
      SELECT r.id, v.id AS revision_id, v.number, r.allow_drawings,
             CASE WHEN r.allow_drawings AND r.id::text=$2 THEN ${column} END AS data,
             CASE WHEN r.allow_drawings AND r.id::text=$2 THEN ${column}_object_sha256 END AS digest
      FROM cad_reviews r
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash, expectedId]);
    const row = currentReview(rows[0], expectedId);
    if (!row.allow_drawings) throw new WebError(403, 'В этом обзоре доступ к чертежам отключён.');
    return row;
  }

  async embedded(token: string, expectedId?: string): Promise<{ review: CadGuestReview; embedId: string }> {
    const row = await this.readReview(token, expectedId, 'embed');
    if (!row.embed_id) throw unavailable();
    return {
      embedId: row.embed_id,
      review: {
        ...reviewView(row), name: row.name, allowAppearance: false, allowComments: false,
        allowOriginal: false, allowDrawings: false,
      },
    };
  }

  async check(token: string): Promise<boolean> {
    return await this.watchState(token) !== null;
  }

  async appearanceVersion(token: string): Promise<number | null> {
    return (await this.watchState(token))?.appearanceVersion ?? null;
  }

  async watchState(token: string, expectedId?: string, audience: ReviewAudience = 'guest'): Promise<CadReviewWatchState | null> {
    const hash = lookupHash(token, audience);
    if (!hash) return null;
    const state = await this.readWatchState(this.pool, hash, audience);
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
      const scene = await this.reviewScene(client, active);
      const part = findPart(scene, partId);
      if (!part) throw new WebError(422, 'Деталь не найдена в опубликованной редакции.');
      if (!part.replaceable || !isReplaceableMaterial(part.material)) {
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

      const scene = await this.reviewScene(client, active);
      const part = findPart(scene, request.partId);
      if (!part?.name) throw new WebError(422, 'Деталь не найдена в опубликованной редакции.');
      const motionIds = request.view.openMotionIds;
      if (motionIds?.length && (new Set(motionIds).size !== motionIds.length ||
        motionIds.some(id => !sceneEntry(scene.motions, id)))) {
        throw new WebError(422, 'Движение не найдено в опубликованной редакции.');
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

  async asset(token: string, kind: 'scene' | 'glb', expectedId?: string, audience: ReviewAudience = 'guest'): Promise<Scene | Buffer> {
    const hash = lookupHash(token, audience);
    if (!hash) throw unavailable();
    if (kind === 'scene') {
      const { data, digest } = await this.readAsset(hash, kind, expectedId, audience);
      return loadCadScene(this.objects, data, digest);
    }
    if (kind === 'glb') {
      const { data, digest } = await this.readAsset(hash, kind, expectedId, audience);
      return loadCadBytes(this.objects, data, digest);
    }
    throw unavailable();
  }

  async source(token: string, expectedId: string): Promise<{ data: Buffer; sourceName: string; number: number }> {
    const row = await this.authorizedOriginal(token, expectedId);
    const data = await loadCadBytes(this.objects, row.data, row.digest);
    return { data, sourceName: row.sourceName, number: row.number };
  }

  async openOriginal(token: string, expectedId: string): Promise<{
    data: Buffer | Readable; size: number; sourceName: string; number: number;
  }> {
    const row = await this.authorizedOriginal(token, expectedId);
    const file = await openCadBytes(this.objects, row.data, row.digest);
    return { ...file, sourceName: row.sourceName, number: row.number };
  }

  private async authorizedOriginal(token: string, expectedId: string) {
    const hash = lookupHash(token);
    if (!hash) throw unavailable();
    const { rows } = await this.pool.query<{
      id: string; allow_original: boolean; data: Buffer | null; digest: string | null; source_name: string | null; number: number;
    }>(`
      SELECT r.id, r.allow_original, v.number, j.source_name,
             CASE WHEN r.allow_original AND r.id::text=$2 THEN j.source END AS data,
             CASE WHEN r.allow_original AND r.id::text=$2 THEN j.source_object_sha256 END AS digest
      FROM cad_reviews r
      JOIN cad_revisions v ON v.project_id=r.project_id AND v.id=r.revision_id
      LEFT JOIN cad_import_jobs j ON j.project_id=v.project_id AND j.id=v.import_job_id
        AND v.kind='import' AND j.status='ready'
      WHERE r.token_hash=$1 AND r.revoked_at IS NULL
    `, [hash, expectedId]);
    const row = currentReview(rows[0], expectedId);
    if (!row.allow_original) throw new WebError(403, 'В этом обзоре скачивание исходника отключено.');
    if ((!row.data && !row.digest) || !row.source_name) throw new WebError(404, 'Исходник опубликованной редакции недоступен.');
    return { data: row.data, digest: row.digest, sourceName: row.source_name, number: row.number };
  }

  private async readAsset<Kind extends keyof ReviewAsset>(hash: Buffer, kind: Kind, expectedId: string | undefined, audience: ReviewAudience) {
    const column = kind === 'scene' ? 'v.scene' : 'v.glb';
    const scope = reviewTokenScopes[audience];
    const { rows } = await this.pool.query<{ id: string; data: ReviewAsset[Kind] | null; digest: string | null }>(`
      SELECT publication.id, CASE WHEN $2::text IS NULL OR publication.id::text=$2 THEN ${column} END AS data,
             CASE WHEN $2::text IS NULL OR publication.id::text=$2 THEN ${column}_object_sha256 END AS digest
      FROM cad_reviews publication ${scope.join}
      JOIN cad_revisions v ON v.project_id=publication.project_id AND v.id=publication.revision_id
      WHERE ${scope.hash}=$1 AND publication.revoked_at IS NULL
    `, [hash, expectedId ?? null]);
    const row = currentReview(rows[0], expectedId);
    if (!row.data && !row.digest) throw unavailable();
    return row;
  }

  private async readReview(token: string, expectedId: string | undefined, audience: ReviewAudience) {
    const hash = lookupHash(token, audience);
    if (!hash) throw unavailable();
    const scope = reviewTokenScopes[audience];
    const { rows } = await this.pool.query<ReviewRow & { name: string; project_kind: ReviewProjectKind; embed_id: string | null }>(`
      SELECT ${reviewColumns}, p.name, publication.project_kind, ${scope.embedId} AS embed_id
      FROM cad_reviews publication ${scope.join}
      JOIN cad_projects p ON p.id=publication.project_id
      JOIN cad_revisions v ON v.project_id=publication.project_id AND v.id=publication.revision_id
      WHERE ${scope.hash}=$1 AND publication.revoked_at IS NULL
    `, [hash]);
    return currentReview(rows[0], expectedId);
  }

  private async readWatchState(db: Pick<Pool, 'query'>, hash: Buffer, audience: ReviewAudience = 'guest'):
    Promise<CadReviewWatchState | null> {
    const scope = reviewTokenScopes[audience];
    const { rows } = await db.query<Omit<CadReviewWatchState, 'stageVersion'> & { stageVersion: number | null }>(`
      SELECT publication.id AS "reviewId",
             CASE WHEN $2::boolean THEN 0 ELSE publication.appearance_version END AS "appearanceVersion",
             CASE WHEN $2 THEN 0 ELSE publication.comments_version END AS "commentsVersion",
             (NOT $2 AND publication.allow_original AND publication.project_kind='import') AS "allowOriginal",
             (NOT $2 AND publication.allow_drawings) AS "allowDrawings",
             CASE WHEN NOT $2 THEN (
               SELECT max(s.sequence) FROM cad_review_stages s
               WHERE s.project_id=publication.project_id AND s.review_token_hash=publication.token_hash
             ) END AS "stageVersion"
      FROM cad_reviews publication ${scope.join}
      WHERE ${scope.hash}=$1 AND publication.revoked_at IS NULL
    `, [hash, audience === 'embed']);
    if (!rows[0]) return null;
    const { stageVersion, ...state } = rows[0];
    return stageVersion === null ? state : { ...state, stageVersion };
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

  private async reviewScene(client: PoolClient, review: ActiveReviewRow): Promise<Scene> {
    const { rows } = await client.query<{ data: Scene | null; digest: string | null }>(`
      SELECT scene AS data, scene_object_sha256 AS digest FROM cad_revisions WHERE project_id=$1 AND id=$2
    `, [review.project_id, review.revision_id]);
    const row = rows[0];
    if (!row) throw unavailable();
    return loadCadScene(this.objects, row.data, row.digest);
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

  private async lockPublication(client: PoolClient, projectId: string, reviewId: string): Promise<PublicationRow> {
    const { rows } = await client.query<PublicationRow>(`
      SELECT id, revision_id, published_at, allow_appearance, allow_comments, allow_original, allow_drawings, token_hash
      FROM cad_reviews WHERE project_id=$1 AND id=$2 AND revoked_at IS NULL FOR UPDATE
    `, [projectId, reviewId]);
    if (!rows[0]) throw publicationChanged();
    return rows[0];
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
    const { projectId, revisionId, number, projectKind, tokenHash, allowAppearance, allowComments, allowOriginal, allowDrawings } = input;
    const { rows } = await client.query<Omit<ReviewRow, 'number'>>(`
      INSERT INTO cad_reviews (project_id, revision_id, project_kind, token_hash, allow_appearance, allow_comments,
        allow_original, allow_drawings)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (project_id) WHERE revoked_at IS NULL DO NOTHING
      RETURNING id, revision_id, published_at, allow_appearance, allow_comments, allow_original, allow_drawings
    `, [projectId, revisionId, projectKind, tokenHash, allowAppearance, allowComments, allowOriginal, allowDrawings]);
    if (!rows[0]) throw new WebError(409, 'Обзор уже опубликован. Обновите список публикаций.');
    return reviewView({ ...rows[0], number });
  }

  private async lockProject(client: PoolClient, owner: ReviewOwnerAccess, projectId: string) {
    return requireReviewProject(client, owner, projectId, true);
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
