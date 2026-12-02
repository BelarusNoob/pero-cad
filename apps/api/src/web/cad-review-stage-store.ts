import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { currentReview, lookupHash, publicationChanged, requireReviewProject } from './cad-review-store.js';
import type { ReviewOwnerAccess } from './cad-review-store.js';
import type { ImageMime } from './types.js';
import { WebError } from './types.js';

export interface CadReviewStage {
  id: string;
  sequence: number;
  revisionId: string;
  revisionNumber: number;
  label: string;
  comment: string | null;
  priceByn: string | null;
  photo: { mimeType: ImageMime; sha256: string } | null;
  createdAt: string;
}

export interface CadReviewStageState {
  stages: CadReviewStage[];
  version: number;
}

type StagePhoto = { bytes: Buffer; mimeType: ImageMime };

export interface CadReviewStageDraft {
  label: string;
  comment: string | null;
  priceByn: string | null;
  photo: StagePhoto | null;
  requestKey: string;
}

type StagePublication = { id: string; project_id: string; revision_id: string; token_hash: Buffer };
type StageRow = Omit<CadReviewStage, 'photo' | 'createdAt'> & {
  mimeType: ImageMime | null;
  sha256: string | null;
  createdAt: Date;
};

export class CadReviewStageStore {
  constructor(private readonly pool: Pool) {}

  async requireOwnerPublication(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<void> {
    await this.transaction(false, async client => { await this.ownerPublication(client, owner, projectId, reviewId); });
  }

  async ownerStages(owner: ReviewOwnerAccess, projectId: string, reviewId: string): Promise<CadReviewStageState> {
    return this.transaction(false, async client => {
      const publication = await this.ownerPublication(client, owner, projectId, reviewId);
      return this.list(client, publication);
    });
  }

  async guestStages(token: string, expectedId: string): Promise<CadReviewStageState> {
    return this.transaction(false, async client => {
      const publication = await this.guestPublication(client, token, expectedId);
      return this.list(client, publication);
    });
  }

  async ownerPhoto(owner: ReviewOwnerAccess, projectId: string, reviewId: string, stageId: string): Promise<StagePhoto> {
    return this.transaction(false, async client => {
      const publication = await this.ownerPublication(client, owner, projectId, reviewId);
      return this.photo(client, publication, stageId);
    });
  }

  async guestPhoto(token: string, expectedId: string, stageId: string): Promise<StagePhoto> {
    return this.transaction(false, async client => {
      const publication = await this.guestPublication(client, token, expectedId);
      return this.photo(client, publication, stageId);
    });
  }

  async add(owner: ReviewOwnerAccess, projectId: string, reviewId: string, draft: CadReviewStageDraft):
    Promise<{ state: CadReviewStageState; created: boolean }> {
    const { label, comment, priceByn, photo, requestKey } = draft;
    const photoSha256 = photo ? createHash('sha256').update(photo.bytes).digest('hex') : null;
    const photoMime = photo?.mimeType ?? null;
    const fingerprint = createHash('sha256').update(JSON.stringify([reviewId, label, comment, priceByn, photoMime, photoSha256])).digest();
    return this.transaction(true, async client => {
      // Тот же порядок блокировок, что при перепубликации и отзыве ссылки.
      const publication = await this.ownerPublication(client, owner, projectId, reviewId, true);
      const { token_hash: tokenHash, revision_id: revisionId } = publication;
      const previous = await client.query<{ request_fingerprint: Buffer }>(`
        SELECT request_fingerprint FROM cad_review_stages
        WHERE project_id=$1 AND review_token_hash=$2 AND request_key=$3
      `, [projectId, tokenHash, requestKey]);
      if (previous.rows[0]) {
        if (!fingerprint.equals(previous.rows[0].request_fingerprint))
          throw new WebError(409, 'Запрос с таким ключом уже использован для другого этапа.');
        return { state: await this.list(client, publication), created: false };
      }
      await client.query(`
        INSERT INTO cad_review_stages (project_id, review_id, revision_id, review_token_hash,
          sequence, label, comment, price_byn, photo, photo_mime_type, photo_sha256, request_key, request_fingerprint)
        SELECT $1,$2,$3,$4,COALESCE(max(sequence),0)+1,$5,$6,$7,$8,$9,$10,$11,$12
        FROM cad_review_stages WHERE project_id=$1 AND review_token_hash=$4
      `, [projectId, reviewId, revisionId, tokenHash, label, comment, priceByn, photo?.bytes ?? null,
        photoMime, photoSha256, requestKey, fingerprint]);
      return { state: await this.list(client, publication), created: true };
    });
  }

  private async ownerPublication(client: PoolClient, owner: ReviewOwnerAccess, projectId: string, reviewId: string,
    lock = false): Promise<StagePublication> {
    await requireReviewProject(client, owner, projectId, lock);
    const { rows } = await client.query<StagePublication>(`
      SELECT id, project_id, revision_id, token_hash FROM cad_reviews
      WHERE project_id=$1 AND id=$2 AND revoked_at IS NULL ${lock ? 'FOR UPDATE' : ''}
    `, [projectId, reviewId]);
    if (rows[0]) return rows[0];
    const historical = await client.query('SELECT 1 FROM cad_reviews WHERE project_id=$1 AND id=$2', [projectId, reviewId]);
    if (historical.rowCount) throw publicationChanged();
    throw new WebError(404, 'Обзор не найден.');
  }

  private async guestPublication(client: PoolClient, token: string, expectedId: string): Promise<StagePublication> {
    const { rows } = await client.query<StagePublication>(`
      SELECT id, project_id, revision_id, token_hash FROM cad_reviews WHERE token_hash=$1 AND revoked_at IS NULL
    `, [lookupHash(token) ?? null]);
    return currentReview(rows[0], expectedId);
  }

  private async list(client: PoolClient, publication: StagePublication): Promise<CadReviewStageState> {
    const { rows } = await client.query<StageRow>(`
      SELECT s.id, s.sequence, s.revision_id AS "revisionId", v.number AS "revisionNumber", s.label,
        s.comment, s.price_byn::text AS "priceByn", s.photo_mime_type AS "mimeType", s.photo_sha256 AS sha256,
        s.created_at AS "createdAt"
      FROM cad_review_stages s
      JOIN cad_revisions v ON v.project_id=s.project_id AND v.id=s.revision_id
      WHERE s.project_id=$1 AND s.review_token_hash=$2 ORDER BY s.sequence
    `, [publication.project_id, publication.token_hash]);
    const stages = rows.map(({ mimeType, sha256, createdAt, ...stage }) => ({
      ...stage, createdAt: createdAt.toISOString(), photo: mimeType && sha256 ? { mimeType, sha256 } : null,
    }));
    return { stages, version: stages.at(-1)?.sequence ?? 0 };
  }

  private async photo(client: PoolClient, publication: StagePublication, stageId: string): Promise<StagePhoto> {
    const { rows } = await client.query<StagePhoto>(`
      SELECT photo AS bytes, photo_mime_type AS "mimeType" FROM cad_review_stages
      WHERE project_id=$1 AND review_token_hash=$2 AND id=$3 AND photo IS NOT NULL
    `, [publication.project_id, publication.token_hash, stageId]);
    if (!rows[0]) throw new WebError(404, 'Фото этапа недоступно.');
    return rows[0];
  }

  private async transaction<T>(write: boolean, action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      // Доступ к публикации и чтение этапа используют один снимок при параллельном отзыве.
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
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
