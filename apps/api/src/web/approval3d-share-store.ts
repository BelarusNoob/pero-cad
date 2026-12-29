import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { checkDrawerBoxes } from './approval3d-drawer-box.js';
import { sketchFields, type SketchRow } from './approval3d-store.js';
import { digest } from './storage.js';
import { WebError } from './types.js';

type Selection = { owner: string; projectId: string; revisionId: string };
type Message = { author: string; text: string };
type Discussion = { comments: (Message & { id: string; createdAt: string })[] };
const ownerRevision = 'p.owner_key=$1 AND p.id=$2 AND r.id=$3';
const unavailable = () => new WebError(404, 'Ссылка на модель недоступна.');
const commentList = `
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id, 'author', c.author, 'text', c.text, 'createdAt', c.created_at
  ) ORDER BY c.created_at, c.id), '[]'::jsonb) FROM cad_approval3d_comments c
`;
const guestDiscussion = `(${commentList} WHERE c.share_id=s.id) AS comments`;

export class Approval3dShareStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async state({ owner, projectId, revisionId }: Selection, db: Pick<Pool, 'query'> = this.pool) {
    const { rows } = await db.query<Discussion & { id: string | null }>(`
      SELECT s.id, (${commentList} JOIN cad_approval3d_shares h ON h.id=c.share_id WHERE h.revision_id=r.id) AS comments
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      LEFT JOIN cad_approval3d_shares s ON s.revision_id=r.id AND s.token_hash IS NOT NULL
      WHERE ${ownerRevision}
    `, [owner, projectId, revisionId]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    const shareId = rows[0].id;
    return { active: !!shareId, revisionId, shareId, comments: rows[0].comments };
  }

  change(selection: Selection, action: 'publish' | 'revoke', expected?: string | null) {
    const { owner, projectId, revisionId } = selection;
    return this.transaction(async client => {
      // Блокируем и первую выдачу, когда строки ссылки ещё нет.
      const revision = await client.query(`
        SELECT r.id FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
        WHERE ${ownerRevision} FOR UPDATE OF r
      `, [owner, projectId, revisionId]);
      if (!revision.rowCount) throw new WebError(404, 'Редакция не найдена.');
      const prior = await client.query<{ id: string }>(`
        UPDATE cad_approval3d_shares SET token_hash=NULL
        WHERE revision_id=$1 AND token_hash IS NOT NULL RETURNING id
      `, [revisionId]);
      if (expected !== undefined && expected !== (prior.rows[0]?.id ?? null))
        throw new WebError(409, 'Ссылка изменилась в другом окне. Обновите состояние ссылки.');
      if (action === 'revoke') return this.state(selection, client);
      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query<{ id: string }>(`
        INSERT INTO cad_approval3d_shares (revision_id, token_hash) VALUES ($1,$2) RETURNING id
      `, [revisionId, digest(token)]);
      return { revisionId, token, shareId: rows[0].id };
    });
  }

  async guest(hash: string) {
    const { rows } = await this.pool.query<Discussion & SketchRow>(`
      SELECT ${sketchFields},${guestDiscussion}
      FROM cad_approval3d_shares s JOIN cad_approval3d_revisions r ON r.id=s.revision_id
      WHERE s.token_hash=$1
    `, [hash]);
    if (!rows[0]) throw unavailable();
    checkDrawerBoxes(rows[0], rows[0].requirements);
    const { number, scene } = rows[0];
    const { name, size, dimensionSources, materials, parts, motions, view } = scene;
    return {
      name, number, comments: rows[0].comments,
      scene: { name, size, dimensionSources, materials, parts, motions, view, questions: [], assumptions: [] },
    };
  }

  async comments(hash: string, db: Pick<Pool, 'query'> = this.pool) {
    const { rows } = await db.query<Discussion>(`
      SELECT ${guestDiscussion} FROM cad_approval3d_shares s WHERE s.token_hash=$1
    `, [hash]);
    if (!rows[0]) throw unavailable();
    return rows[0];
  }

  add(hash: string, key: string, message: Message, beforeInsert: () => void) {
    return this.transaction(async client => {
      // Отзыв и запись комментария одной выдачи должны выполняться последовательно.
      const { rows: [share] } = await client.query<{ id: string }>(
        'SELECT id FROM cad_approval3d_shares WHERE token_hash=$1 FOR UPDATE', [hash],
      );
      if (!share) throw unavailable();
      const { rows: [prior] } = await client.query<Message>(
        'SELECT author,text FROM cad_approval3d_comments WHERE share_id=$1 AND request_key=$2', [share.id, key],
      );
      if (prior) {
        if (prior.author !== message.author || prior.text !== message.text)
          throw new WebError(409, 'Ключ повтора уже использован для другого комментария.');
      } else {
        beforeInsert();
        await client.query(`
          INSERT INTO cad_approval3d_comments (share_id,request_key,author,text) VALUES ($1,$2,$3,$4)
        `, [share.id, key, message.author, message.text]);
      }
      return this.comments(hash, client);
    });
  }
}
