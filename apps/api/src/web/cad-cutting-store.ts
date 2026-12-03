import type { Pool } from 'pg';
import type { CuttingDraft, CuttingPlan, CuttingSettings } from '../../../../packages/web-model/src/cutting-types.js';
import { WebError } from './types.js';

type CuttingRevision = { ownerKey: string; projectId: string; revisionId: string };
type DraftRow = CuttingDraft | { version: null; settings: null; plan: null };

const ownedRevision = `
  SELECT p.id AS project_id, r.id AS revision_id
  FROM cad_projects p
  JOIN cad_revisions r ON r.project_id=p.id AND r.kind='import'
  JOIN cad_import_jobs j ON j.project_id=p.id AND j.id=r.import_job_id AND j.status='ready'
  WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3 AND p.kind='import'
`;

function draftFromRow(row: DraftRow | undefined): CuttingDraft | null {
  if (!row) throw new WebError(404, 'Редакция для раскроя не найдена.');
  return row.version === null ? null : row;
}

export class CadCuttingStore {
  constructor(private readonly pool: Pool) {}

  async read(revision: CuttingRevision): Promise<CuttingDraft | null> {
    const { rows } = await this.pool.query<DraftRow>(`
      SELECT draft.version, draft.settings, draft.plan
      FROM (${ownedRevision}) target
      LEFT JOIN cad_cut_drafts draft USING (project_id, revision_id)
    `, [revision.ownerKey, revision.projectId, revision.revisionId]);
    return draftFromRow(rows[0]);
  }

  async save(revision: CuttingRevision, expectedVersion: number, settings: CuttingSettings, plan: CuttingPlan): Promise<CuttingDraft> {
    const { rows } = await this.pool.query<DraftRow>(`
      WITH target AS (${ownedRevision} FOR SHARE OF p,r,j), saved AS (
        INSERT INTO cad_cut_drafts AS draft (project_id, revision_id, version, settings, plan)
        SELECT target.project_id, target.revision_id, 1, $5::jsonb, $6::jsonb FROM target
        WHERE $4::integer=0 OR EXISTS (
          SELECT 1 FROM cad_cut_drafts previous
          WHERE previous.project_id=target.project_id AND previous.revision_id=target.revision_id AND previous.version=$4
        )
        ON CONFLICT (project_id, revision_id) DO UPDATE
          SET version=draft.version+1, settings=EXCLUDED.settings, plan=EXCLUDED.plan
          WHERE draft.version=$4
        RETURNING version, settings, plan
      )
      SELECT saved.version, saved.settings, saved.plan
      FROM target LEFT JOIN saved ON true
    `, [revision.ownerKey, revision.projectId, revision.revisionId, expectedVersion, JSON.stringify(settings), JSON.stringify(plan)]);
    const saved = draftFromRow(rows[0]);
    if (!saved) throw new WebError(409, 'Раскрой изменён в другом окне. Откройте сохранённую версию.');
    return saved;
  }
}
