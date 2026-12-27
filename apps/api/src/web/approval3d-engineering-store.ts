import type { Pool, PoolClient } from 'pg';
import { canonicalHash } from '@bazis/contracts';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { prepareDecision, type EngineeringDecision, type EngineeringInput } from './approval3d-engineering-input.js';
import { WebError } from './types.js';

type Selection = { owner: string; projectId: string; revisionId: string };
type Row = { id: string; number: number; createdAt: Date; decision: EngineeringDecision };
const ownerRevision = 'p.owner_key=$1 AND p.id=$2 AND r.id=$3';
const missing = () => new WebError(404, 'Редакция не найдена.');
const keyConflict = () => new WebError(409, 'Ключ повтора уже использован для другого решения.');

export class Approval3dEngineeringStore {
  constructor(private readonly pool: Pool) {}

  async state({ owner, projectId, revisionId }: Selection, db: Pool | PoolClient = this.pool) {
    const { rows } = await db.query<Row>(`
      SELECT d.id, d.number, d.created_at AS "createdAt", d.decision
      FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
      LEFT JOIN cad_approval3d_engineering d ON d.revision_id=r.id AND d.owner_key=p.owner_key
      WHERE ${ownerRevision} ORDER BY d.number DESC
    `, [owner, projectId, revisionId]);
    if (!rows.length) throw missing();
    const history = rows.filter(row => row.id).map(({ decision, id, number, createdAt }) =>
      ({ ...decision, id, number, createdAt, revisionId }));
    return { current: history[0] ?? null, history, releaseAllowed: false };
  }

  async job(selection: Selection, decisionId: string) {
    const { current } = await this.state(selection);
    if (!current || current.id !== decisionId || !current.confirmed || current.mode !== 'reference' ||
        !current.referenceSha256 || !current.measurements)
      throw new WebError(409, 'Для этого задания нужен действующий подтверждённый эталон.');
    const { revisionId, referenceSha256, material } = current;
    const { width, height, depth } = current.measurements;
    return {
      version: 1, confirmed: true, revisionId, decisionId, referenceSha256,
      dimensions: { width, height, depth }, ...(material && { material }),
    };
  }

  async save(selection: Selection, key: string, input: EngineeringInput) {
    const { owner, projectId, revisionId } = selection;
    const hash = canonicalHash({ projectId, revisionId, input });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [gate] } = await client.query<{ paused: boolean }>(
        'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
      );
      if (!gate || gate.paused) throw new WebError(503, 'Сайт обновляется. Повторите сохранение через минуту.');
      // Блокируем редакцию до проверки последнего решения, в том числе при первом сохранении.
      const revision = await client.query<{ scene: ApprovalScene }>(`
        SELECT r.scene FROM cad_approval3d_projects p JOIN cad_approval3d_revisions r ON r.project_id=p.id
        WHERE ${ownerRevision} FOR UPDATE OF r
      `, [owner, projectId, revisionId]);
      if (!revision.rowCount) throw missing();
      const { rows: [prior] } = await client.query<{ request_hash: string }>(
        'SELECT request_hash FROM cad_approval3d_engineering WHERE owner_key=$1 AND request_key=$2', [owner, key],
      );
      if (prior) {
        if (prior.request_hash !== hash) throw keyConflict();
      } else {
        const { rows: [last] } = await client.query<{ id: string; number: number }>(`
          SELECT id, number FROM cad_approval3d_engineering WHERE revision_id=$1 ORDER BY number DESC LIMIT 1
        `, [revisionId]);
        if (input.expectedDecisionId !== (last?.id ?? null))
          throw new WebError(409, 'Решение изменилось в другом окне. Обновите историю.');
        const decision = prepareDecision(input, revision.rows[0].scene);
        const inserted = await client.query(`
          INSERT INTO cad_approval3d_engineering (revision_id,number,owner_key,request_key,request_hash,decision)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_key,request_key) DO NOTHING
        `, [revisionId, (last?.number ?? 0) + 1, owner, key, hash, decision]);
        if (!inserted.rowCount) throw keyConflict();
      }
      const result = await this.state(selection, client);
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
