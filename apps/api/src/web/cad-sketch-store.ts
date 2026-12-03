import type { Pool } from 'pg';
import type {
  ApprovalSketch, SketchDraft, SketchProjection, SketchSource, SketchSummary,
} from '../../../../packages/web-model/src/approval-sketch-types.js';
import { WebError } from './types.js';

type SummaryRow = Omit<SketchSummary, 'updatedAt'> & { updated_at: Date };
type SketchRow = SummaryRow & { projection: SketchProjection; draft: SketchDraft };

const summaryFields = "id, draft->>'title' AS title, source, version, updated_at";
const sketchFields = summaryFields + ', projection, draft';

function summary(row: SummaryRow): SketchSummary {
  const { id, title, source, version, updated_at } = row;
  return { id, title, source, version, updatedAt: updated_at.toISOString() };
}

function sketch(row: SketchRow | undefined): ApprovalSketch {
  if (!row) throw new WebError(404, 'Эскиз не найден.');
  return { ...summary(row), projection: row.projection, draft: row.draft };
}

export class CadSketchStore {
  constructor(private readonly pool: Pool) {}

  async list(owner: string): Promise<SketchSummary[]> {
    const { rows } = await this.pool.query<SummaryRow>(`
      SELECT ${summaryFields} FROM cad_approval_sketches WHERE owner_key=$1
      ORDER BY updated_at DESC, id
    `, [owner]);
    return rows.map(summary);
  }

  async read(owner: string, id: string): Promise<ApprovalSketch> {
    const { rows } = await this.pool.query<SketchRow>(`
      SELECT ${sketchFields} FROM cad_approval_sketches WHERE owner_key=$1 AND id=$2
    `, [owner, id]);
    return sketch(rows[0]);
  }

  async create(owner: string, source: SketchSource, projection: SketchProjection, draft: SketchDraft): Promise<ApprovalSketch> {
    const model = source.kind === 'model' ? source : null;
    const { rows } = await this.pool.query<SketchRow>(`
      INSERT INTO cad_approval_sketches (owner_key, source, projection, draft)
      SELECT $1, $2::jsonb, $3::jsonb, $4::jsonb
      WHERE $5::uuid IS NULL OR EXISTS (
        SELECT 1 FROM cad_projects p
        JOIN cad_revisions r ON r.project_id=p.id AND r.kind='import'
        JOIN cad_import_jobs j ON j.project_id=p.id AND j.id=r.import_job_id AND j.status='ready'
        WHERE p.owner_key=$1 AND p.id=$5 AND r.id=$6 AND p.kind='import'
      )
      RETURNING ${sketchFields}
    `, [owner, JSON.stringify(source), JSON.stringify(projection), JSON.stringify(draft), model?.projectId ?? null, model?.revisionId ?? null]);
    if (!rows[0]) throw new WebError(404, 'Редакция для эскиза не найдена.');
    return sketch(rows[0]);
  }

  async save(owner: string, id: string, expectedVersion: number, draft: SketchDraft): Promise<ApprovalSketch> {
    const { rows } = await this.pool.query<SketchRow | { version: null }>(`
      WITH changed AS (
        UPDATE cad_approval_sketches
        SET draft=$4::jsonb, version=version+1, updated_at=clock_timestamp()
        WHERE owner_key=$1 AND id=$2 AND version=$3
        RETURNING ${sketchFields}
      )
      SELECT changed.* FROM cad_approval_sketches current
      LEFT JOIN changed ON changed.id=current.id
      WHERE current.owner_key=$1 AND current.id=$2
    `, [owner, id, expectedVersion, JSON.stringify(draft)]);
    const row = rows[0];
    if (row?.version === null) throw new WebError(409, 'Эскиз изменён в другом окне. Откройте сохранённую версию.');
    return sketch(row);
  }
}
